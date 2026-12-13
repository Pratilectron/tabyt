/*
 * TabYT background service worker – routes messages, manages storage, handles alarms.
 *
 * This runs as a MV3 service worker: no DOM, no window, no content-script APIs.
 * All heavy logic (tab state collection, seek, activity) lives in content.js.
 *
 * The popup and dashboard talk to this worker through handlePageMessage().
 * Every message type those pages send must be routed here; a missing branch
 * used to answer { ok: false } and made the popup say
 * "Could not read your YouTube tabs."
 */
"use strict";

if (typeof globalThis.TabYTCore === "undefined") {
  importScripts("lib/core.js");
}

const C = globalThis.TabYTCore;
const api = C.extensionApi();
const channelStatsCache = new Map();
const CHANNEL_STATS_CACHE_MAX = 240;
const {
  SETTINGS_KEY,
  ROUTE_CHANGED,
  HISTORY_MAX_SAMPLES,
  RESUME_MAX_AGE_MS,
  DEFAULT_SETTINGS,
  SETTING_SPECS,
  clamp,
  isYouTubeUrl,
  parseVideoId,
  thumbnailUrl,
  cleanTitle,
  estimateMemory,
  applySettings,
  normalizeSettings,
  makeHistorySample,
  pruneHistory,
  upsertSaved,
  videoStillWorthResuming,
  isWatchUrl
} = C;

const HISTORY_KEY = "tabyt:history";
const RESUME_KEY = "tabyt:resume";
const SAVED_KEY = "tabyt:saved";
const STATS_KEY = "tabyt:stats";
const AUTO_CLOSE_ALARM = "tabyt-autoclose";

const VERSION = C.VERSION;

const YT_URLS = [
  "*://www.youtube.com/*",
  "*://m.youtube.com/*",
  "*://music.youtube.com/*",
  "*://youtube.com/*"
];

/* ------------------------------------------------------------------ */
/* Small utilities                                                      */
/* ------------------------------------------------------------------ */

function logError(scope, error) {
  console.warn(`[TabYT] ${scope}:`, error && error.message ? error.message : error);
}

/*
 * Count the browser's actual open tabs. query({}) has no URL filter, so pinned,
 * inactive, duplicate-URL and multiple-window tabs are all included. Keying by
 * tab id means a tab can never be counted twice, even if events overlap.
 */
function countOpenTabs(tabs) {
  const ids = new Set();
  (Array.isArray(tabs) ? tabs : []).forEach((tab) => {
    if (tab && Number.isInteger(tab.id) && tab.id >= 0) ids.add(tab.id);
  });
  return ids.size;
}

async function queryOpenTabs() {
  try {
    const tabs = await api.tabs.query({});
    return Array.isArray(tabs) ? tabs : [];
  } catch (error) {
    logError("tabs.query({})", error);
    return [];
  }
}

function detectBrowser() {
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  if (/Brave\//i.test(ua)) return "brave";
  if (/Firefox\//i.test(ua)) return "firefox";
  if (/Edg\//i.test(ua)) return "edge";
  if (/OPR\//i.test(ua)) return "opera";
  if (/Vivaldi\//i.test(ua)) return "vivaldi";
  if (/Chrome\//i.test(ua)) return "chrome";
  return "unknown";
}

/* ------------------------------------------------------------------ */
/* Storage helpers                                                      */
/* ------------------------------------------------------------------ */

async function getLocal(key, fallback) {
  try {
    const result = await api.storage.local.get(key);
    return Object.prototype.hasOwnProperty.call(result, key) ? result[key] : fallback;
  } catch (error) {
    logError(`storage.get ${key}`, error);
    return fallback;
  }
}

async function setLocal(key, value) {
  try {
    await api.storage.local.set({ [key]: value });
  } catch (error) {
    logError(`storage.set ${key}`, error);
  }
}

async function removeLocal(keys) {
  try {
    await api.storage.local.remove(keys);
  } catch (error) {
    logError("storage.remove", error);
  }
}

/* ------------------------------------------------------------------ */
/* Tab state handling                                                   */
/* ------------------------------------------------------------------ */

const tabStates = new Map();
let tabCountGeneration = 0;

function updateTabState(tabId, state) {
  if (!tabId || !state) return;
  tabStates.set(tabId, { ...state, tabId, updatedAt: Date.now() });
}

function getTabState(tabId) {
  return tabStates.get(tabId) || null;
}

function getAllTabStates() {
  return Array.from(tabStates.values());
}

/*
 * Broadcast an event-driven refresh. Every broadcast starts from a fresh
 * query({}), and the generation guard prevents a slower earlier query from
 * overwriting a newer one. No count is cached in storage.
 */
async function notifyTabCountChanged() {
  const generation = ++tabCountGeneration;
  const tabs = await queryOpenTabs();
  if (generation !== tabCountGeneration) return;
  try {
    await Promise.resolve(api.runtime.sendMessage({
      type: "STATE_CHANGED",
      reason: "tabs",
      count: countOpenTabs(tabs),
      browser: detectBrowser()
    }));
  } catch (_error) {
    /* No popup/dashboard is open; its next load will query tabs itself. */
  }
}

function scheduleTabCountRefresh() {
  notifyTabCountChanged().catch((error) => logError("notifyTabCountChanged", error));
}

/* ------------------------------------------------------------------ */
/* History                                                              */
/* ------------------------------------------------------------------ */

async function recordHistorySample(force) {
  const settings = normalizeSettings(await getLocal(SETTINGS_KEY, {}));
  const now = Date.now();
  const samples = await getLocal(HISTORY_KEY, []);
  const last = samples.length ? samples[samples.length - 1] : null;
  const interval = (Number(settings.historySampleMinutes) || 10) * 60000;
  if (!force && last && now - (Number(last.t) || 0) < interval) return;
  const items = await collectYouTubeTabs();
  const sample = makeHistorySample(items.map((item) => item.info), now);
  const pruned = pruneHistory(samples.concat(sample), now,
    settings.historyRetentionDays, HISTORY_MAX_SAMPLES);
  await setLocal(HISTORY_KEY, pruned);
}

/* ------------------------------------------------------------------ */
/* Resume position                                                      */
/* ------------------------------------------------------------------ */

async function saveResume(videoId, position) {
  if (!videoId || !Number.isFinite(position) || position < 5) return;
  const resumes = await getLocal(RESUME_KEY, {});
  resumes[videoId] = { position, savedAt: Date.now() };
  await setLocal(RESUME_KEY, resumes);
}

async function getResume(videoId) {
  if (!videoId) return null;
  const resumes = await getLocal(RESUME_KEY, {});
  const entry = resumes[videoId];
  if (!entry) return null;
  if (Date.now() - (Number(entry.savedAt) || 0) > RESUME_MAX_AGE_MS) return null;
  return entry;
}

async function clearResume(videoId) {
  if (!videoId) return;
  const resumes = await getLocal(RESUME_KEY, {});
  delete resumes[videoId];
  await setLocal(RESUME_KEY, resumes);
}

/* ------------------------------------------------------------------ */
/* Tab collection / overview                                             */
/* ------------------------------------------------------------------ */

async function collectYouTubeTabs() {
  let tabs = [];
  try {
    tabs = await api.tabs.query({ url: YT_URLS });
  } catch (error) {
    logError("tabs.query", error);
  }
  return tabs.filter((tab) => isYouTubeUrl(tab.url)).map((tab) => {
    const raw = getTabState(tab.id) || {};
    const state = Object.assign({}, raw);
    state.tabId = tab.id;
    state.url = tab.url || state.url || "";
    state.title = state.title || tab.title || "YouTube tab";
    state.active = Boolean(tab.active);
    state.pinned = Boolean(tab.pinned);
    state.audible = Boolean(tab.audible);
    state.discarded = Boolean(tab.discarded);
    state.incognito = Boolean(tab.incognito);
    state.lastActive = Number(raw.at || raw.updatedAt) || Date.now();
    if (!state.videoId) state.videoId = parseVideoId(state.url);
    const memoryMB = estimateMemory(state);
    const info = {
      tabId: tab.id,
      index: tab.index,
      windowId: tab.windowId,
      videoId: state.videoId || null,
      title: cleanTitle(state.title),
      url: state.url,
      channel: state.channel || "",
      thumbnail: state.thumbnail || thumbnailUrl(state.videoId),
      position: Number(state.position) || 0,
      duration: Number(state.duration) || 0,
      playing: Boolean(state.playing),
      active: Boolean(tab.active),
      pinned: Boolean(tab.pinned),
      audible: Boolean(tab.audible),
      discarded: Boolean(tab.discarded),
      incognito: Boolean(tab.incognito),
      memoryMB,
      memorySource: "estimate",
      lastActive: state.lastActive,
      videoHeight: Number(state.videoHeight) || 0,
      isLive: Boolean(state.isLive),
      isShort: Boolean(state.isShort)
    };
    return { tab, state, info };
  });
}

async function getCapabilities() {
  let canUsePrecise = false;
  try {
    if (api.permissions && api.permissions.contains) {
      canUsePrecise = await api.permissions.contains({ permissions: ["processes"] });
    }
  } catch (_error) {
    canUsePrecise = false;
  }
  const preciseApi = Boolean(api.processes && api.processes.getProcessInfo);
  return {
    version: VERSION,
    preciseApi,
    canUsePrecise: Boolean(preciseApi && canUsePrecise),
    browser: detectBrowser()
  };
}

async function buildOverview(force) {
  const settings = normalizeSettings(await getLocal(SETTINGS_KEY, {}));
  const items = await collectYouTubeTabs();
  const tabs = items.map((item) => item.info);
  const saved = await getLocal(SAVED_KEY, []);
  const stats = await getLocal(STATS_KEY, {});
  const capabilities = await getCapabilities();
  const browserTabCount = countOpenTabs(await queryOpenTabs());

  const memoryMB = tabs.reduce((sum, tab) => sum + (Number(tab.memoryMB) || 0), 0);
  const limitMB = Number(settings.memoryLimitMB) || 0;
  const preciseCount = tabs.filter((tab) => tab.memorySource === "process").length;
  const totals = {
    memoryMB,
    limitMB,
    percent: limitMB > 0 ? (memoryMB / limitMB) * 100 : 0,
    overLimit: limitMB > 0 && memoryMB > limitMB,
    source: preciseCount > 0 ? (preciseCount === tabs.length ? "process" : "mixed") : "estimate",
    preciseCount,
    browserTabCount,
    count: tabs.length
  };

  if (force) {
    recordHistorySample(true).catch((error) => logError("recordHistorySample", error));
  }

  return {
    ok: true,
    state: {
      tabs,
      totals,
      settings,
      saved: Array.isArray(saved) ? saved : [],
      capabilities,
      stats: stats && typeof stats === "object" ? stats : {}
    }
  };
}

/* ------------------------------------------------------------------ */
/* Saved videos / tab actions                                           */
/* ------------------------------------------------------------------ */

async function incrementClosed(count) {
  const stats = await getLocal(STATS_KEY, {});
  const next = Object.assign({}, stats);
  next.closedTotal = (Number(next.closedTotal) || 0) + (Number(count) || 0);
  next.lastClosedAt = Date.now();
  await setLocal(STATS_KEY, next);
}

async function saveTabForLater(tabId, forceSave, reason) {
  const state = getTabState(tabId);
  if (!state || !state.videoId) return false;
  const settings = normalizeSettings(await getLocal(SETTINGS_KEY, {}));
  if (!forceSave && !settings.saveOnClose) return false;
  if (!videoStillWorthResuming(state.position, state.duration)) return false;
  const saved = await getLocal(SAVED_KEY, []);
  const entry = {
    videoId: state.videoId,
    title: cleanTitle(state.title || "YouTube video"),
    position: Math.max(0, Math.round(Number(state.position) || 0)),
    duration: Math.max(0, Math.round(Number(state.duration) || 0)),
    channel: state.channel || "",
    thumbnail: state.thumbnail || thumbnailUrl(state.videoId),
    reason: reason || "closed",
    savedAt: Date.now()
  };
  await setLocal(SAVED_KEY, upsertSaved(saved, entry, settings.maxSavedVideos));
  await saveResume(state.videoId, entry.position);
  return true;
}

async function closeTab(tabId, forceSave, reason) {
  const saved = await saveTabForLater(tabId, forceSave, reason);
  try {
    await api.tabs.remove(tabId);
  } catch (error) {
    logError("tabs.remove", error);
  }
  tabStates.delete(tabId);
  await incrementClosed(1);
  return { ok: true, saved };
}

async function closeAllTabs(forceSave, reason) {
  const items = await collectYouTubeTabs();
  let savedCount = 0;
  let closed = 0;
  for (const item of items) {
    if (await saveTabForLater(item.tab.id, forceSave, reason)) savedCount += 1;
    try {
      await api.tabs.remove(item.tab.id);
      closed += 1;
    } catch (_error) {
      /* tab may already be gone */
    }
    tabStates.delete(item.tab.id);
  }
  if (closed) await incrementClosed(closed);
  return { ok: true, closed, saved: savedCount };
}

/* ------------------------------------------------------------------ */
/* Auto-close logic                                                     */
/* ------------------------------------------------------------------ */

async function maybeAutoClose() {
  const settings = await getLocal(SETTINGS_KEY, {});
  if (!settings || !settings.autoClose) return;
  const inactivityMs = (Number(settings.inactivityMinutes) || 30) * 60 * 1000;
  const now = Date.now();
  const items = await collectYouTubeTabs();
  let closed = 0;
  const max = clamp(Number(settings.maxAutoClosePerRun) || 3, 1, 10);
  for (const item of items) {
    if (closed >= max) break;
    const state = item.state;
    if (!state || !state.updatedAt) continue;
    if ((settings.skipPinned && item.tab.pinned) ||
        (settings.skipAudible && item.tab.audible) ||
        (settings.skipPlaying && state.playing)) continue;
    if (now - state.updatedAt <= inactivityMs) continue;
    await saveTabForLater(item.tab.id, true, "inactive");
    try {
      await api.tabs.remove(item.tab.id);
      closed += 1;
    } catch (_error) {
      /* ignore */
    }
    tabStates.delete(item.tab.id);
  }
  if (closed) await incrementClosed(closed);
}

/* ------------------------------------------------------------------ */
/* Sender guards                                                        */
/* ------------------------------------------------------------------ */

/*
 * Actions that may only be requested by an extension page, never by a
 * YouTube content script. Keeps the message surface explicit.
 */
const PAGE_ACTIONS = new Set([
  "GET_OVERVIEW", "GET_HISTORY", "CLEAR_HISTORY", "GET_SETTINGS", "SET_SETTINGS",
  "UPDATE_SETTINGS", "GET_CAPABILITIES", "GET_SAVED", "CLEAR_SAVED", "DELETE_SAVED",
  "RESTORE_VIDEO", "CLOSE_TAB", "CLOSE_ALL", "FOCUS_TAB", "OPEN_DASHBOARD",
  "RESET_DATA", "EXPORT_DATA", "CLEAR_YOUTUBE_CACHE"
]);

function isExtensionPage(sender) {
  if (!sender) return false;
  try {
    const prefix = api.runtime.getURL("");
    return typeof sender.url === "string" && sender.url.startsWith(prefix);
  } catch (_error) {
    return false;
  }
}

function isYouTubeContentSender(sender) {
  if (!sender || !sender.tab) return false;
  return isYouTubeUrl(sender.tab.url || sender.url || "");
}

const WATCH_BUNDLE_JS = [
  "lib/core.js",
  "lib/dom.js",
  "player.js",
  "authors.js",
  "layout.js",
  "sponsor.js"
];
const injectedWatchTabs = new Set();
const lastNavigationUrl = new Map();

async function resetWatchBundleFlags(tabId) {
  if (!tabId || !api.scripting) return;
  try {
    await api.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (window.TabYTLayout && window.TabYTLayout.teardown) window.TabYTLayout.teardown();
        window.__tabytLayoutLoaded = false;
        window.__tabytAuthorsLoaded = false;
        window.__tabytSponsorLoaded = false;
        try {
          delete window.TabYTPlayer;
        } catch (_error) {
          window.TabYTPlayer = undefined;
        }
      }
    });
  } catch (_error) {
    /* Watch bundle was never injected in this tab. */
  }
}

async function teardownWatchBundle(tabId) {
  if (!tabId) return { ok: false };
  await resetWatchBundleFlags(tabId);
  injectedWatchTabs.delete(tabId);
  return { ok: true };
}

async function readWatchBundleState(tabId) {
  if (!tabId || !api.scripting) return null;
  try {
    const [injection] = await api.scripting.executeScript({
      target: { tabId },
      func: () => {
        const missing = [];
        if (!window.TabYTCore || !window.TabYTCore.VERSION) missing.push("core");
        if (!window.TabYTDom || typeof window.TabYTDom.queryDeep !== "function") missing.push("dom");
        if (!window.TabYTLayout || typeof window.TabYTLayout.boot !== "function") missing.push("layout");
        return {
          missing: missing,
          layoutLoaded: Boolean(window.__tabytLayoutLoaded)
        };
      }
    });
    return injection && injection.result ? injection.result : null;
  } catch (_error) {
    return null;
  }
}

async function nudgeWatchBoot(tabId) {
  if (!tabId || !api.scripting) return;
  try {
    await api.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (window.TabYTWatchLoader && window.TabYTWatchLoader.runBootGuard) {
          window.TabYTWatchLoader.runBootGuard();
        } else if (window.TabYTLayout && window.TabYTLayout.boot) {
          window.TabYTLayout.boot();
        }
      }
    });
  } catch (_error) {
    /* Tab closed or scripts not ready. */
  }
}

async function injectWatchBundle(tabId, options) {
  if (!tabId || !api.scripting) return { ok: false, error: "Scripting unavailable." };
  const force = Boolean(options && options.force);
  if (!force) {
    const state = await readWatchBundleState(tabId);
    if (state && state.missing.length === 0) {
      if (!state.layoutLoaded) await nudgeWatchBoot(tabId);
      return { ok: true, skipped: true };
    }
  }
  await resetWatchBundleFlags(tabId);
  try {
    await api.scripting.insertCSS({ target: { tabId }, files: ["layout.css"] });
    await api.scripting.executeScript({ target: { tabId }, files: WATCH_BUNDLE_JS });
    try {
      await api.scripting.executeScript({
        target: { tabId },
        func: () => {
          if (window.TabYTWatchLoader && window.TabYTWatchLoader.runBootGuard) {
            window.TabYTWatchLoader.runBootGuard();
          } else if (window.TabYTLayout && window.TabYTLayout.boot) {
            window.TabYTLayout.boot();
          }
        }
      });
    } catch (_error) {
      /* watch-loader may not be present on this tab yet. */
    }
    injectedWatchTabs.add(tabId);
    return { ok: true };
  } catch (error) {
    injectedWatchTabs.delete(tabId);
    return { ok: false, error: String((error && error.message) || error) };
  }
}

function notifyRouteChanged(tabId, url) {
  if (!tabId || !api.tabs) return;
  try {
    api.tabs.sendMessage(tabId, { type: ROUTE_CHANGED, url: url || "" }).catch(() => {});
  } catch (_error) {
    /* Tab or content script unavailable. */
  }
}

function handleYouTubeNavigation(tabId, url) {
  if (!tabId || !isYouTubeUrl(url)) return;
  const previous = lastNavigationUrl.get(tabId) || "";
  lastNavigationUrl.set(tabId, url);
  const nowWatch = isWatchUrl(url);
  const wasWatch = isWatchUrl(previous);
  if (nowWatch && (!wasWatch || url !== previous)) {
    injectWatchBundle(tabId, { force: true }).then(() => notifyRouteChanged(tabId, url));
    return;
  }
  if (wasWatch && !nowWatch) {
    teardownWatchBundle(tabId).then(() => notifyRouteChanged(tabId, url));
    return;
  }
  if (url !== previous) notifyRouteChanged(tabId, url);
}

/* ------------------------------------------------------------------ */
/* Message routing                                                      */
/* ------------------------------------------------------------------ */

/*
 * handlePageMessage is called by the test harness directly to verify routing.
 * It must return a Promise<object> in every branch.
 */
async function handlePageMessage(message) {
  if (!message || typeof message.type !== "string") return { ok: false };
  const type = message.type;

  switch (type) {
    case "PING":
      return { ok: true };

    case "GET_TAB_STATE":
    case "GET_ALL_STATES":
      return { ok: true, states: getAllTabStates() };

    case "GET_CAPABILITIES":
      return { ok: true, capabilities: await getCapabilities() };

    case "GET_SETTINGS":
      return { ok: true, settings: normalizeSettings(await getLocal(SETTINGS_KEY, {})) };

    case "SET_SETTINGS":
    case "UPDATE_SETTINGS": {
      const current = normalizeSettings(await getLocal(SETTINGS_KEY, {}));
      const patch = type === "UPDATE_SETTINGS" ? (message.patch || {}) : (message.settings || {});
      const applied = applySettings(current, patch);
      await setLocal(SETTINGS_KEY, applied.settings);
      if (applied.errors.length) return { ok: false, error: applied.errors.join("; ") };
      return { ok: true, settings: applied.settings };
    }

    case "GET_OVERVIEW":
      return buildOverview(message.force !== false);

    case "GET_HISTORY": {
      const settings = normalizeSettings(await getLocal(SETTINGS_KEY, {}));
      const raw = await getLocal(HISTORY_KEY, []);
      const samples = pruneHistory(raw, Date.now(), settings.historyRetentionDays, HISTORY_MAX_SAMPLES);
      return {
        ok: true,
        samples,
        retentionDays: settings.historyRetentionDays,
        sampleMinutes: settings.historySampleMinutes
      };
    }

    case "CLEAR_HISTORY":
      await setLocal(HISTORY_KEY, []);
      return { ok: true };

    case "GET_SAVED": {
      const saved = await getLocal(SAVED_KEY, []);
      return { ok: true, saved: Array.isArray(saved) ? saved : [] };
    }

    case "CLEAR_SAVED":
      await setLocal(SAVED_KEY, []);
      return { ok: true };

    case "DELETE_SAVED": {
      const saved = await getLocal(SAVED_KEY, []);
      const next = (Array.isArray(saved) ? saved : []).filter((item) => item && item.videoId !== message.videoId);
      await setLocal(SAVED_KEY, next);
      await clearResume(message.videoId);
      return { ok: true };
    }

    case "RESTORE_VIDEO": {
      const saved = await getLocal(SAVED_KEY, []);
      const entry = (Array.isArray(saved) ? saved : []).find((item) => item && item.videoId === message.videoId);
      const settings = normalizeSettings(await getLocal(SETTINGS_KEY, {}));
      const position = entry ? Number(entry.position) || 0 : 0;
      if (position > 0) await saveResume(message.videoId, position);
      let url = `https://www.youtube.com/watch?v=${encodeURIComponent(message.videoId)}`;
      try {
        url = `${url}&t=${Math.floor(position)}s`;
      } catch (_error) {
        /* keep the plain watch URL */
      }
      if (settings.resumeExistingTab === false) {
        await api.tabs.create({ url });
      } else {
        const existing = await api.tabs.query({ url: YT_URLS });
        const match = existing.find((tab) => {
          const id = parseVideoId(tab.url || "");
          return id === message.videoId;
        });
        if (match) {
          await api.tabs.update(match.id, { active: true });
          try {
            await Promise.resolve(api.tabs.sendMessage(match.id, { type: "SEEK", position, announce: true }));
          } catch (_error) {
            /* the content script will resume from GET_RESUME instead */
          }
        } else {
          await api.tabs.create({ url });
        }
      }
      return { ok: true };
    }

    case "CLOSE_TAB":
      return closeTab(Number(message.tabId), Boolean(message.forceSave), message.reason || "manual");

    case "CLOSE_ALL":
      return closeAllTabs(Boolean(message.forceSave), message.reason || "close-all");

    case "FOCUS_TAB": {
      const tabId = Number(message.tabId);
      let tab = null;
      try {
        tab = await api.tabs.get(tabId);
      } catch (_error) {
        return { ok: false, error: "That tab is no longer open." };
      }
      if (tab && tab.windowId !== undefined && api.windows) {
        try {
          await api.windows.update(tab.windowId, { focused: true });
        } catch (_error) {
          /* window focus is best-effort */
        }
      }
      await api.tabs.update(tabId, { active: true });
      return { ok: true };
    }

    case "OPEN_DASHBOARD":
      if (api.runtime.openOptionsPage) await api.runtime.openOptionsPage();
      else await api.tabs.create({ url: api.runtime.getURL("ui/dashboard.html") });
      return { ok: true };

    case "CLEAR_YOUTUBE_CACHE": {
      if (api.browsingData && api.browsingData.removeCache) {
        await api.browsingData.removeCache({ since: 0 });
      }
      return { ok: true };
    }

    case "RESET_DATA": {
      const scope = message.scope || "all";
      if (scope === "settings") {
        await setLocal(SETTINGS_KEY, normalizeSettings({}));
      } else {
        await removeLocal([SETTINGS_KEY, HISTORY_KEY, RESUME_KEY, SAVED_KEY, STATS_KEY]);
        tabStates.clear();
      }
      return { ok: true };
    }

    case "EXPORT_DATA": {
      const data = {
        version: VERSION,
        exportedAt: Date.now(),
        settings: normalizeSettings(await getLocal(SETTINGS_KEY, {})),
        history: await getLocal(HISTORY_KEY, []),
        saved: await getLocal(SAVED_KEY, []),
        stats: await getLocal(STATS_KEY, {})
      };
      return { ok: true, data };
    }

    case "GET_RESUME": {
      const entry = await getResume(message.videoId);
      return entry ? { ok: true, position: entry.position } : { ok: false };
    }

    case "CLEAR_RESUME":
      await clearResume(message.videoId);
      return { ok: true };

    case "ACTIVITY":
    case "CHECKPOINT":
      return { ok: true };

    case "CHANNEL_STATS": {
      const path = typeof message.path === "string" ? message.path : "";
      if (!path || path.indexOf("..") !== -1 || !/^[A-Za-z0-9@._%-]+(\/[A-Za-z0-9._%-]+)?$/.test(path)) {
        return { ok: false, error: "Bad channel path." };
      }
      if (channelStatsCache.has(path)) {
        return { ok: true, stats: channelStatsCache.get(path) };
      }
      try {
        const response = await fetch("https://www.youtube.com/" + path + "?hl=en", { credentials: "omit" });
        if (!response.ok) {
          return { ok: false, error: "HTTP " + response.status };
        }
        const html = await response.text();
        const stats = globalThis.TabYTCore && globalThis.TabYTCore.parseChannelStats
          ? globalThis.TabYTCore.parseChannelStats(html)
          : { name: "", subs: "", videos: "" };
        if (stats) {
          if (channelStatsCache.size >= CHANNEL_STATS_CACHE_MAX) {
            channelStatsCache.delete(channelStatsCache.keys().next().value);
          }
          channelStatsCache.set(path, stats);
        }
        return { ok: true, stats: stats || { name: "", subs: "", videos: "" } };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    }

    case "INJECT_WATCH_BUNDLE": {
      const tabId = typeof message.tabId === "number" ? message.tabId : null;
      if (!tabId) return { ok: false, error: "Missing tab id." };
      return injectWatchBundle(tabId);
    }

    case "SPONSOR_SKIP_SEGMENTS": {
      const prefix = typeof message.prefix === "string" ? message.prefix : "";
      if (!/^[a-f0-9]{4}$/i.test(prefix)) return { ok: false, error: "Bad hash prefix." };
      try {
        const response = await fetch("https://sponsor.ajay.app/api/skipSegments/" + prefix);
        if (!response.ok) return { ok: true, rows: [] };
        const rows = await response.json();
        return { ok: true, rows: Array.isArray(rows) ? rows : [] };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    }

    case "CAPTION_VTT": {
      const captionUrl = typeof message.url === "string" ? message.url : "";
      if (!captionUrl.startsWith("https://www.youtube.com/")) {
        return { ok: false, error: "Bad caption URL." };
      }
      const target = captionUrl.indexOf("fmt=") === -1 ? captionUrl + "&fmt=vtt" : captionUrl;
      try {
        const response = await fetch(target);
        if (!response.ok) return { ok: false, error: "HTTP " + response.status };
        return { ok: true, body: await response.text() };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    }

    default:
      return { ok: false, error: `Unsupported message type: ${type}` };
  }
}

api.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || typeof message.type !== "string") {
    sendResponse({ ok: false });
    return false;
  }

  if (PAGE_ACTIONS.has(message.type) && !isExtensionPage(sender)) {
    sendResponse({ ok: false, error: "This action is only available to TabYT pages." });
    return false;
  }
  if (!isExtensionPage(sender) && !isYouTubeContentSender(sender)) {
    sendResponse({ ok: false, error: "Unsupported sender." });
    return false;
  }

  if (message.type === "INJECT_WATCH_BUNDLE") {
    if (!isYouTubeContentSender(sender)) {
      sendResponse({ ok: false, error: "Unsupported sender." });
      return false;
    }
    injectWatchBundle(sender.tab.id)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === "ACTIVITY" || message.type === "CHECKPOINT") {
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId && message.state) {
      updateTabState(tabId, message.state);
      if (message.type === "CHECKPOINT") {
        if (message.state.videoId && Number(message.state.position) > 5) {
          saveResume(message.state.videoId, message.state.position).catch((error) =>
            logError("saveResume", error));
        }
        recordHistorySample(false).catch((error) => logError("recordHistorySample", error));
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  handlePageMessage(message).then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
  return true;
});

/* ------------------------------------------------------------------ */
/* Tab cleanup and live count                                           */
/* ------------------------------------------------------------------ */

if (api.tabs && api.tabs.onCreated) {
  api.tabs.onCreated.addListener(scheduleTabCountRefresh);
}
if (api.tabs && api.tabs.onRemoved) {
  api.tabs.onRemoved.addListener((tabId) => {
    tabStates.delete(tabId);
    injectedWatchTabs.delete(tabId);
    lastNavigationUrl.delete(tabId);
    scheduleTabCountRefresh();
  });
}

if (api.webNavigation && api.webNavigation.onHistoryStateUpdated) {
  api.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.frameId !== 0) return;
    handleYouTubeNavigation(details.tabId, details.url);
  });
}
if (api.tabs && api.tabs.onAttached) {
  api.tabs.onAttached.addListener(scheduleTabCountRefresh);
}
if (api.tabs && api.tabs.onDetached) {
  api.tabs.onDetached.addListener(scheduleTabCountRefresh);
}

/* ------------------------------------------------------------------ */
/* Alarms                                                               */
/* ------------------------------------------------------------------ */

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_CLOSE_ALARM) {
    maybeAutoClose().catch((error) => logError("maybeAutoClose", error));
  }
});

/* ------------------------------------------------------------------ */
/* Startup                                                              */
/* ------------------------------------------------------------------ */

function createAlarm() {
  api.alarms.create(AUTO_CLOSE_ALARM, { periodInMinutes: 2 });
  scheduleTabCountRefresh();
}

api.runtime.onInstalled.addListener(createAlarm);
api.runtime.onStartup.addListener(createAlarm);
createAlarm();
