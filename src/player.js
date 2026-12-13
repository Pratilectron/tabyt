/*
 * TabYT native player adapter.
 *
 * This module drives the player already on youtube.com. It does NOT create a
 * second, embedded player: the IFrame API libraries (yt-player, youtube-player,
 * react-player, ...) can only control a player on your own page, not the real
 * YouTube tab. Everything here works from an isolated-world content script:
 *
 *   - playback uses the <video> element's native DOM API
 *   - fullscreen / theater use YouTube's own control buttons
 *   - quality / captions / audio track use YouTube's settings menu (clicked
 *     through the open and closed shadow roots the player builds)
 *
 * The result is exposed as window.TabYTPlayer for layout.js and content.js.
 */
(() => {
  const MODULE = "player";
  if (window.TabYTPlayer) return;

  const bootApi = window.TabYTBoot;
  const C = window.TabYTCore;
  if (!C || typeof C.SETTINGS_KEY !== "string") {
    const reason = "TabYTCore not ready — load lib/core.js before player.js";
    if (bootApi) bootApi.message(MODULE, "FAIL", reason);
    else console.error("[TabYT boot] player FAIL:", reason);
    return;
  }
  const api = C.extensionApi ? C.extensionApi() : globalThis.browser || globalThis.chrome;
  const SETTINGS_KEY = C.SETTINGS_KEY;

  try {
  const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75, 0.5];
  const BAR_IDLE_MS = 3000;

  const events = new Map();
  let boundVideo = null;
  let bar = null;
  let barRefs = null;
  let customControls = true;
  let uiTimer = 0;
  let rebindTimer = 0;
  let barIdleTimer = 0;
  let injectionTimer = 0;
  let extensionRetired = false;

  function retireIfExtensionGone() {
    if (extensionRetired) return true;
    if (C.extensionAlive(api)) return false;
    extensionRetired = true;
    clearInterval(rebindTimer);
    clearInterval(uiTimer);
    clearTimeout(barIdleTimer);
    clearTimeout(injectionTimer);
    rebindTimer = 0;
    uiTimer = 0;
    barIdleTimer = 0;
    injectionTimer = 0;
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* Shadow DOM helpers                                               */
  /* ---------------------------------------------------------------- */

  function shadowOf(node) {
    if (!node || node.nodeType !== 1) return null;
    if (node.shadowRoot) return node.shadowRoot;
    try {
      const dom = (globalThis.chrome && globalThis.chrome.dom) ||
        (globalThis.browser && globalThis.browser.dom);
      return dom && dom.openOrClosedShadowRoot ? dom.openOrClosedShadowRoot(node) : null;
    } catch (_error) {
      return null;
    }
  }

  /*
   * The player lives either in the light DOM or inside ytd-player's shadow.
   * Discover those roots once and cache them: walking every element's closed
   * shadow root on each 250 ms state poll would be far too expensive.
   */
  let scopeCache = null;
  let scopeStamp = 0;

  /*
   * Only the player hosts. Walking the document (or ytd-app / ytd-watch-flexy)
   * calls into every comment and recommendation node and stalls the tab.
   */
  function collectScopes() {
    const scopes = [document];
    const queue = Array.from(document.querySelectorAll("ytd-player, #movie_player"));
    const seenHosts = new Set();
    let budget = 24;
    while (queue.length && budget > 0) {
      const host = queue.shift();
      if (!host || seenHosts.has(host)) continue;
      seenHosts.add(host);
      budget -= 1;
      const root = shadowOf(host);
      if (!root || scopes.indexOf(root) !== -1) continue;
      scopes.push(root);
      let inner = [];
      try {
        inner = root.querySelectorAll("ytd-player, #movie_player, .html5-video-player");
      } catch (_error) { /* detached root */ }
      for (const node of inner) queue.push(node);
    }
    return scopes;
  }

  function playerScopes() {
    const now = Date.now();
    /* At document_start no player roots exist yet; keep probing until they do. */
    if (!scopeCache || scopeCache.length <= 1 || now - scopeStamp > 12000) {
      scopeCache = collectScopes();
      scopeStamp = now;
    }
    return scopeCache;
  }

  function invalidateScopes() {
    scopeCache = null;
    scopeStamp = 0;
  }

  function queryAll(selector) {
    const found = [];
    const seen = new Set();
    for (const scope of playerScopes()) {
      if (seen.has(scope)) continue;
      seen.add(scope);
      try {
        scope.querySelectorAll(selector).forEach((node) => found.push(node));
      } catch (_error) {
        /* stale or detached root */
      }
    }
    return found;
  }

  function query(selector) {
    const list = queryAll(selector);
    return list.length ? list[0] : null;
  }

  function click(selector) {
    const node = query(selector);
    if (!node) return false;
    try {
      node.click();
      return true;
    } catch (_error) {
      return false;
    }
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /* ---------------------------------------------------------------- */
  /* Element resolution                                               */
  /* ---------------------------------------------------------------- */

  function getVideo() {
    if (boundVideo && boundVideo.isConnected) return boundVideo;
    return document.querySelector("video.html5-main-video") ||
      document.querySelector("video.video-stream") ||
      document.querySelector("#movie_player video") ||
      query("video.html5-main-video");
  }

  function getPlayerBox() {
    return document.querySelector("#movie_player") ||
      document.querySelector("ytd-player") ||
      document.querySelector("#player");
  }

  function isFullscreen() {
    const dom = window.TabYTDom;
    return dom && dom.isWatchFullscreen ? dom.isWatchFullscreen() : false;
  }

  function isTheater() {
    const flexy = document.querySelector("ytd-watch-flexy");
    return Boolean(flexy && flexy.hasAttribute("theater"));
  }

  /* ---------------------------------------------------------------- */
  /* Tiny event bus                                                   */
  /* ---------------------------------------------------------------- */

  function on(name, handler) {
    if (typeof handler !== "function") return () => {};
    let set = events.get(name);
    if (!set) {
      set = new Set();
      events.set(name, set);
    }
    set.add(handler);
    return () => off(name, handler);
  }

  function off(name, handler) {
    const set = events.get(name);
    if (set) set.delete(handler);
  }

  function emit(name, detail) {
    const set = events.get(name);
    if (!set) return;
    set.forEach((handler) => {
      try {
        handler(detail);
      } catch (_error) {
        /* a listener must never break the player */
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* State                                                            */
  /* ---------------------------------------------------------------- */

  let chromeFlags = { at: 0, quality: "", captions: false };

  function readChromeFlags() {
    const now = Date.now();
    if (now - chromeFlags.at < 4000) return chromeFlags;
    chromeFlags = {
      at: now,
      quality: currentQuality(),
      captions: Boolean(query(".ytp-subtitles-button[aria-pressed='true']"))
    };
    return chromeFlags;
  }

  function getState() {
    const video = getVideo();
    const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const duration = video && Number.isFinite(video.duration) ? video.duration : 0;
    let buffered = 0;
    if (video && video.buffered && video.buffered.length) {
      try {
        buffered = video.buffered.end(video.buffered.length - 1);
      } catch (_error) {
        buffered = 0;
      }
    }
    return {
      available: !!video,
      playing: Boolean(video && !video.paused && !video.ended && video.readyState > 2),
      paused: !video || video.paused,
      currentTime,
      duration,
      buffered,
      volume: video ? Number(video.volume) : 1,
      muted: Boolean(video && video.muted),
      playbackRate: video ? Number(video.playbackRate) || 1 : 1,
      quality: readChromeFlags().quality,
      captions: readChromeFlags().captions,
      fullscreen: isFullscreen(),
      theater: isTheater(),
      live: Boolean(video && video.duration === Infinity),
      width: video ? Number(video.videoWidth) || 0 : 0,
      height: video ? Number(video.videoHeight) || 0 : 0
    };
  }

  /* ---------------------------------------------------------------- */
  /* Playback control (native video API)                              */
  /* ---------------------------------------------------------------- */

  function play() {
    const video = getVideo();
    if (!video) return Promise.resolve(false);
    try {
      return Promise.resolve(video.play()).then(() => true).catch(() => false);
    } catch (_error) {
      return Promise.resolve(false);
    }
  }

  function pause() {
    const video = getVideo();
    if (!video) return;
    try { video.pause(); } catch (_error) { /* ignore */ }
  }

  function togglePlay() {
    const video = getVideo();
    if (!video) return;
    if (video.paused || video.ended) play();
    else pause();
  }

  function seekTo(seconds) {
    const video = getVideo();
    if (!video) return;
    let target = Math.max(0, Number(seconds) || 0);
    if (Number.isFinite(video.duration) && video.duration > 2) {
      target = Math.min(target, video.duration - 0.5);
    }
    try { video.currentTime = target; } catch (_error) { /* ignore */ }
  }

  function seekBy(delta) {
    const video = getVideo();
    if (!video) return;
    seekTo(video.currentTime + (Number(delta) || 0));
  }

  function setVolume(value) {
    const video = getVideo();
    if (!video) return;
    const level = Math.min(1, Math.max(0, Number(value) || 0));
    try {
      video.volume = level;
      if (level > 0 && video.muted) video.muted = false;
    } catch (_error) {
      /* ignore */
    }
  }

  function changeVolume(delta) {
    const video = getVideo();
    if (!video) return;
    const amount = Number(delta) || 0;
    setVolume((video.muted ? 0 : video.volume) + amount);
  }

  function toggleMute() {
    const video = getVideo();
    if (!video) return;
    try { video.muted = !video.muted; } catch (_error) { /* ignore */ }
  }

  function setPlaybackRate(rate) {
    const video = getVideo();
    if (!video) return;
    const value = Math.min(2, Math.max(0.25, Number(rate) || 1));
    try { video.playbackRate = value; } catch (_error) { /* ignore */ }
  }

  function cyclePlaybackRate() {
    const video = getVideo();
    if (!video) return 1;
    const current = Number(video.playbackRate) || 1;
    const index = SPEEDS.indexOf(current);
    const next = SPEEDS[(index + 1) % SPEEDS.length];
    setPlaybackRate(next);
    return next;
  }

  function getPlaybackRates() {
    return SPEEDS.slice();
  }

  /* ---------------------------------------------------------------- */
  /* Fullscreen / theater (YouTube's own buttons keep its state in sync) */
  /* ---------------------------------------------------------------- */

  function toggleFullscreen() {
    if (click(".ytp-fullscreen-button")) return true;
    const box = getPlayerBox();
    if (box && box.requestFullscreen) {
      if (document.fullscreenElement) {
        if (document.exitFullscreen) document.exitFullscreen();
      } else {
        try { box.requestFullscreen(); } catch (_error) { return false; }
      }
      return true;
    }
    return false;
  }

  function requestFullscreen() {
    if (!isFullscreen()) toggleFullscreen();
  }

  function exitFullscreen() {
    if (isFullscreen()) toggleFullscreen();
  }

  function toggleTheater() {
    return click(".ytp-theater-button") || click("[data-tooltip*='Theater']");
  }

  /* ---------------------------------------------------------------- */
  /* YouTube's settings menu: quality / captions / audio track        */
  /* ---------------------------------------------------------------- */

  function menuItems() {
    return queryAll(".ytp-menuitem");
  }

  function itemLabel(item) {
    const label = item && item.querySelector(".ytp-menuitem-label");
    return String((label || item || {}).textContent || "").replace(/\s+/g, " ").trim();
  }

  function currentQuality() {
    const items = menuItems();
    for (const item of items) {
      if (item.classList.contains("ytp-menuitem-selected")) {
        const label = itemLabel(item);
        if (label) return label;
      }
    }
    return "";
  }

  function openSettings() {
    return click(".ytp-settings-button") || click(".ytp-settings-button *");
  }

  function clickMenuItem(words) {
    const items = menuItems();
    for (const item of items) {
      const label = itemLabel(item).toLowerCase();
      if (!label) continue;
      if (words.some((word) => label.indexOf(word) !== -1)) {
        try { item.click(); return itemLabel(item); } catch (_error) { /* next */ }
      }
    }
    return "";
  }

  /*
   * Opens the settings menu to a category (e.g. "Quality") so YouTube renders
   * its own, up-to-date list of options. The caller decides what to do with it;
   * selectMenuOption() clicks one of those options by label.
   */
  async function openMenu(categoryWords) {
    if (!openSettings()) return false;
    await wait(90);
    return Boolean(clickMenuItem(categoryWords));
  }

  async function selectMenuOption(categoryWords, option) {
    if (!await openMenu(categoryWords)) return false;
    await wait(90);
    const wanted = String(option || "").toLowerCase();
    for (const item of menuItems()) {
      const label = itemLabel(item);
      if (!label) continue;
      if (label.toLowerCase() === wanted || label.toLowerCase().indexOf(wanted) !== -1) {
        try { item.click(); return true; } catch (_error) { /* next */ }
      }
    }
    return false;
  }

  function setQuality(label) {
    return selectMenuOption(["quality", "resolution"], label);
  }

  function openQualityMenu() {
    return openMenu(["quality", "resolution"]);
  }

  function openAudioMenu() {
    return openMenu(["audio track"]);
  }

  function toggleCaptions() {
    return click(".ytp-subtitles-button") ||
      click("[data-tooltip*='Subtitles']") ||
      click("[data-tooltip*='Captions']");
  }

  function listMenuOptions() {
    return menuItems().map(itemLabel).filter(Boolean);
  }

  /* ---------------------------------------------------------------- */
  /* Advanced playback (keyboard, loop, auto-skip, prefs)             */
  /* ---------------------------------------------------------------- */

  const PLAYBACK_PREFS_KEY = "tabyt:playback";
  const FRAME_STEP = 1 / 30;
  let playerAutoSkip = false;
  let playerRememberPlayback = true;
  let playerKeyboard = true;
  let playbackPrefsCache = null;
  let loopA = null;
  let loopB = null;
  let lastSkipKey = "";
  let helpNode = null;

  function playerVideoId() {
    try {
      const url = new URL(location.href);
      const id = url.searchParams.get("v") || "";
      if (/^[A-Za-z0-9_-]{6,20}$/.test(id)) return id;
    } catch (_error) { /* fall through */ }
    const flexy = document.querySelector("ytd-watch-flexy[video-id]");
    const id = (flexy && flexy.getAttribute("video-id")) || "";
    return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : "";
  }

  function readSkipSegments() {
    const raw = document.documentElement && document.documentElement.getAttribute("data-tabyt-skips");
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      const id = playerVideoId();
      if (id && parsed.videoId && parsed.videoId !== id) return [];
      if (!Array.isArray(parsed.segments)) return [];
      return parsed.segments.filter((segment) => {
        const start = Number(segment && segment.start);
        const end = Number(segment && segment.end);
        return Number.isFinite(start) && Number.isFinite(end) && end > start;
      });
    } catch (_error) {
      return [];
    }
  }

  function applyPlayerFeatures(raw) {
    const settings = enabledSettings(raw);
    playerAutoSkip = Boolean(settings && settings.playerAutoSkip);
    playerRememberPlayback = !settings || settings.playerRememberPlayback !== false;
    playerKeyboard = !settings || settings.playerKeyboard !== false;
  }

  function normalizePlaybackPrefs(raw) {
    if (!raw || typeof raw !== "object") return null;
    const volume = Number(raw.volume);
    const playbackRate = Number(raw.playbackRate);
    const prefs = {};
    if (Number.isFinite(volume)) prefs.volume = Math.min(1, Math.max(0, volume));
    if (Number.isFinite(playbackRate)) {
      prefs.playbackRate = Math.min(2, Math.max(0.25, playbackRate));
    }
    if (typeof raw.muted === "boolean") prefs.muted = raw.muted;
    return Object.keys(prefs).length ? prefs : null;
  }

  function readPlaybackPrefsSession() {
    try {
      if (typeof sessionStorage === "undefined") return null;
      const raw = sessionStorage.getItem(PLAYBACK_PREFS_KEY);
      if (!raw) return null;
      return normalizePlaybackPrefs(JSON.parse(raw));
    } catch (_error) {
      return null;
    }
  }

  function writePlaybackPrefsSession(payload) {
    const normalized = normalizePlaybackPrefs(payload);
    if (!normalized) return;
    playbackPrefsCache = normalized;
    try {
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.setItem(PLAYBACK_PREFS_KEY, JSON.stringify(normalized));
      }
    } catch (_error) {
      /* quota / private mode — in-memory cache still applies this navigation. */
    }
  }

  function primePlaybackPrefs() {
    if (!playerRememberPlayback) return;
    if (!playbackPrefsCache) {
      const session = readPlaybackPrefsSession();
      if (session) playbackPrefsCache = session;
    }
    if (retireIfExtensionGone() || !api.storage || !api.storage.local) return;
    try {
      api.storage.local.get(PLAYBACK_PREFS_KEY).then((result) => {
        if (retireIfExtensionGone()) return;
        const prefs = result && result[PLAYBACK_PREFS_KEY];
        const normalized = normalizePlaybackPrefs(prefs);
        if (!normalized) return;
        writePlaybackPrefsSession(normalized);
        const video = getVideo();
        if (video) applyPlaybackPrefs(video);
      }).catch(() => {});
    } catch (_error) {
      /* Extension reloaded while this tab kept the old content script. */
    }
  }

  /*
   * Apply without setVolume() so we never unmute while restoring a muted level.
   * Runs synchronously on bind and on loadstart before autoplay can blast 100%.
   */
  function applyPlaybackPrefs(video) {
    if (!video || !playerRememberPlayback) return;
    const prefs = playbackPrefsCache || readPlaybackPrefsSession();
    if (!prefs) return;
    if (!playbackPrefsCache) playbackPrefsCache = prefs;
    try {
      if (Number.isFinite(prefs.volume)) video.volume = prefs.volume;
      if (Number.isFinite(prefs.playbackRate)) video.playbackRate = prefs.playbackRate;
      if (typeof prefs.muted === "boolean") video.muted = prefs.muted;
    } catch (_error) {
      /* ignore */
    }
  }

  function loadPlaybackPrefs() {
    if (!playerRememberPlayback) return;
    const video = getVideo();
    if (video) applyPlaybackPrefs(video);
    primePlaybackPrefs();
  }

  function savePlaybackPrefs() {
    if (!playerRememberPlayback) return;
    const video = getVideo();
    if (!video) return;
    const payload = {
      volume: Number(video.volume) || 0,
      playbackRate: Number(video.playbackRate) || 1,
      muted: Boolean(video.muted)
    };
    writePlaybackPrefsSession(payload);
    if (retireIfExtensionGone() || !api.storage || !api.storage.local) return;
    try {
      api.storage.local.set({ [PLAYBACK_PREFS_KEY]: payload }).catch(() => {});
    } catch (_error) {
      /* Extension context invalidated. */
    }
  }

  function onPlaybackTick() {
    const video = getVideo();
    if (!video || video.paused || !Number.isFinite(video.currentTime)) return;
    const time = video.currentTime;
    if (playerAutoSkip) {
      const segments = readSkipSegments();
      for (let i = 0; i < segments.length; i += 1) {
        const start = Number(segments[i].start);
        const end = Number(segments[i].end);
        if (time >= start + 0.05 && time < end - 0.15) {
          const key = start + ":" + end;
          if (lastSkipKey === key) continue;
          lastSkipKey = key;
          seekTo(end);
          return;
        }
      }
      lastSkipKey = "";
    }
    if (loopA !== null && loopB !== null && loopB > loopA + 0.2 && time >= loopB - 0.05) {
      seekTo(loopA);
    }
  }

  function clearLoop() {
    loopA = null;
    loopB = null;
    updateBar();
  }

  function setLoopPoint(which) {
    const video = getVideo();
    if (!video) return;
    const time = video.currentTime;
    if (which === "a") loopA = time;
    else if (which === "b") loopB = time;
    if (loopA !== null && loopB !== null && loopB <= loopA) {
      const swap = loopA;
      loopA = loopB;
      loopB = swap;
    }
    updateBar();
  }

  async function togglePictureInPicture() {
    const video = getVideo();
    if (!video || !document.pictureInPictureEnabled) return false;
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  function frameStep(delta) {
    const video = getVideo();
    if (!video) return;
    seekTo(video.currentTime + (Number(delta) || 0) * FRAME_STEP);
  }

  function typingInPage() {
    const node = document.activeElement;
    if (!node) return false;
    const tag = node.tagName || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (node.isContentEditable) return true;
    return Boolean(node.closest && node.closest("#comment-dialog, ytd-commentbox"));
  }

  function toggleHelp() {
    const box = getPlayerBox();
    if (!box) return;
    if (helpNode && helpNode.isConnected) {
      helpNode.remove();
      helpNode = null;
      helpVisible = false;
      return;
    }
    helpNode = document.createElement("div");
    helpNode.className = "tabyt-pc-help";
    helpNode.setAttribute("role", "dialog");
    helpNode.innerHTML =
      "<p><strong>TabYT player</strong></p>" +
      "<p>K play/pause · J −10s · L +10s · ←/→ ±5s</p>" +
      "<p>M mute · F fullscreen · T theater · C captions · I PiP</p>" +
      "<p>&lt; &gt; speed · , . frame step · ? close this panel</p>" +
      "<p>A / B loop markers on the bar · × clears the loop</p>";
    box.appendChild(helpNode);
    helpVisible = true;
  }

  function onPlayerKeydown(event) {
    if (!customControls || !playerKeyboard || typingInPage()) return;
    if (!getVideo()) return;
    const key = event.key;
    let handled = false;
    if (key === " " || key === "k" || key === "K") {
      event.preventDefault();
      togglePlay();
      handled = true;
    } else if (key === "j" || key === "J") {
      event.preventDefault();
      seekBy(-10);
      handled = true;
    } else if (key === "l" || key === "L") {
      event.preventDefault();
      seekBy(10);
      handled = true;
    } else if (key === "ArrowLeft") {
      event.preventDefault();
      seekBy(-5);
      handled = true;
    } else if (key === "ArrowRight") {
      event.preventDefault();
      seekBy(5);
      handled = true;
    } else if (key === "m" || key === "M") {
      toggleMute();
      handled = true;
    } else if (key === "f" || key === "F") {
      toggleFullscreen();
      handled = true;
    } else if (key === "t" || key === "T") {
      toggleTheater();
      handled = true;
    } else if (key === "c" || key === "C") {
      toggleCaptions();
      handled = true;
    } else if (key === "i" || key === "I") {
      event.preventDefault();
      togglePictureInPicture();
      handled = true;
    } else if (key === "," || key === "<") {
      event.preventDefault();
      frameStep(-1);
      handled = true;
    } else if (key === "." || key === ">") {
      event.preventDefault();
      frameStep(1);
      handled = true;
    } else if (key === "?") {
      toggleHelp();
      handled = true;
    }
    if (handled) {
      updateBar();
      wakeBar();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Custom control bar (opt-in)                                      */
  /* ---------------------------------------------------------------- */

  function fmtTime(seconds) {
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    const secs = value % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
  }

  function button(action, label, title) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "tabyt-pc-btn";
    el.dataset.action = action;
    el.textContent = label;
    el.title = title;
    el.setAttribute("aria-label", title);
    return el;
  }

  /* Auto-hide the bar after inactivity, like YouTube's own control overlay. */
  function armBarIdle() {
    clearTimeout(barIdleTimer);
    if (!customControls || !bar) return;
    barIdleTimer = setTimeout(() => {
      if (!bar || !barRefs) return;
      // Never hide while the pointer, keyboard focus, or a drag is on the bar.
      if (bar.matches(":hover") || bar.contains(document.activeElement) ||
          bar.querySelector(".tabyt-pc-progress:active")) {
        armBarIdle();
        return;
      }
      bar.classList.add("tabyt-bar-hidden");
    }, BAR_IDLE_MS);
  }

  function wakeBar() {
    if (!bar) return;
    bar.classList.remove("tabyt-bar-hidden");
    armBarIdle();
  }

  let pointerRaf = 0;

  function pointerOnPlayer(event) {
    if (!customControls || !bar || pointerRaf) return;
    const x = event.clientX;
    const y = event.clientY;
    pointerRaf = requestAnimationFrame(() => {
      pointerRaf = 0;
      const box = getPlayerBox();
      if (!box || !box.isConnected) return;
      const rect = box.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return;
      wakeBar();
    });
  }

  /* A stale bar is one left behind by a replaced player after a video reload. */
  function barIsHealthy() {
    return Boolean(bar && barRefs && bar.isConnected && document.documentElement.contains(bar));
  }

  function removeDuplicateBars() {
    for (const node of document.querySelectorAll("#tabyt-player-controls")) {
      if (node !== bar) node.remove();
    }
  }

  function buildBar() {
    if (!customControls || barIsHealthy()) return;
    if (bar) {
      try { bar.remove(); } catch (_error) { /* already detached */ }
    }
    bar = null;
    barRefs = null;
    removeDuplicateBars();

    const video = getVideo();
    if (!video) return;

    const host = document.querySelector("#movie_player") ||
      document.querySelector("ytd-player") || video.parentElement;
    if (!host) return;

    const root = document.createElement("div");
    root.id = "tabyt-player-controls";
    root.className = "tabyt-player-controls";
    root.setAttribute("role", "toolbar");
    root.setAttribute("aria-label", "TabYT player controls");

    const progress = document.createElement("div");
    progress.className = "tabyt-pc-progress";
    progress.innerHTML =
      '<div class="tabyt-pc-loop"></div>' +
      '<div class="tabyt-pc-buffered"></div>' +
      '<div class="tabyt-pc-played"></div>' +
      '<div class="tabyt-pc-hint" hidden></div>' +
      '<div class="tabyt-pc-knob"></div>';
    progress.title = "Seek";
    const showSeekHint = (event) => {
      const state = getState();
      if (!state.duration || !barRefs || !barRefs.hint) return;
      const rect = progress.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const target = ratio * state.duration;
      barRefs.hint.hidden = false;
      barRefs.hint.textContent = fmtTime(target);
      barRefs.hint.style.left = (ratio * 100) + "%";
    };
    progress.addEventListener("pointermove", showSeekHint);
    progress.addEventListener("pointerleave", () => {
      if (barRefs && barRefs.hint) barRefs.hint.hidden = true;
    });
    progress.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const state = getState();
      if (!state.duration) return;
      const rect = progress.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      seekTo(ratio * state.duration);
    });

    const row = document.createElement("div");
    row.className = "tabyt-pc-row";
    const playBtn = button("play", "▶", "Play / pause");
    const backBtn = button("back", "−10", "Back 10 seconds");
    const fwdBtn = button("forward", "+10", "Forward 10 seconds");
    const loopABtn = button("loop-a", "A", "Set loop start");
    const loopBBtn = button("loop-b", "B", "Set loop end");
    const loopClearBtn = button("loop-clear", "×", "Clear A–B loop");
    const time = document.createElement("span");
    time.className = "tabyt-pc-time";
    const spacer = document.createElement("span");
    spacer.className = "tabyt-pc-space";
    const muteBtn = button("mute", "🔊", "Mute / unmute");
    const volume = document.createElement("input");
    volume.type = "range";
    volume.className = "tabyt-pc-volume";
    volume.min = "0";
    volume.max = "100";
    volume.step = "1";
    volume.title = "Volume";
    volume.setAttribute("aria-label", "Volume");
    volume.addEventListener("input", () => setVolume(Number(volume.value) / 100));
    const speedBtn = button("speed", "1×", "Playback speed");
    const qualityBtn = button("quality", "HQ", "Quality");
    const ccBtn = button("captions", "CC", "Captions");
    const audioBtn = button("audio", "AU", "Audio track");
    const theaterBtn = button("theater", "▭", "Theater mode");
    const fullBtn = button("fullscreen", "⛶", "Fullscreen");

    row.append(playBtn, backBtn, fwdBtn, loopABtn, loopBBtn, loopClearBtn, time, spacer, muteBtn, volume,
      speedBtn, qualityBtn, ccBtn, audioBtn, theaterBtn, fullBtn);
    root.append(progress, row);

    row.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-action]");
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();
      switch (btn.dataset.action) {
        case "play": togglePlay(); break;
        case "back": seekBy(-10); break;
        case "forward": seekBy(10); break;
        case "loop-a": setLoopPoint("a"); break;
        case "loop-b": setLoopPoint("b"); break;
        case "loop-clear": clearLoop(); break;
        case "mute": toggleMute(); break;
        case "speed": btn.textContent = cyclePlaybackRate() + "×"; break;
        case "quality": openQualityMenu(); break;
        case "captions": toggleCaptions(); break;
        case "audio": openAudioMenu(); break;
        case "theater": toggleTheater(); break;
        case "fullscreen": toggleFullscreen(); break;
        default: break;
      }
      updateBar();
    });

    host.appendChild(root);
    bar = root;
    barRefs = {
      play: playBtn,
      mute: muteBtn,
      volume,
      time,
      played: progress.querySelector(".tabyt-pc-played"),
      buffered: progress.querySelector(".tabyt-pc-buffered"),
      loop: progress.querySelector(".tabyt-pc-loop"),
      hint: progress.querySelector(".tabyt-pc-hint"),
      knob: progress.querySelector(".tabyt-pc-knob"),
      loopA: loopABtn,
      loopB: loopBBtn,
      speed: speedBtn,
      quality: qualityBtn,
      cc: ccBtn
    };
    document.documentElement.classList.add("tabyt-custom-controls");
    updateBar();
    armBarIdle();
  }

  function updateBar() {
    if (!customControls) return;
    if (!barIsHealthy()) {
      ensureInjection();
      return;
    }
    const state = getState();
    const pct = state.duration > 0 ? (state.currentTime / state.duration) * 100 : 0;
    const buf = state.duration > 0 ? (state.buffered / state.duration) * 100 : 0;
    barRefs.played.style.width = pct + "%";
    barRefs.buffered.style.width = Math.min(100, buf) + "%";
    barRefs.knob.style.left = pct + "%";
    if (barRefs.loop && state.duration > 0 && loopA !== null && loopB !== null && loopB > loopA) {
      const left = (loopA / state.duration) * 100;
      const width = ((loopB - loopA) / state.duration) * 100;
      barRefs.loop.style.left = left + "%";
      barRefs.loop.style.width = width + "%";
      barRefs.loop.hidden = false;
    } else if (barRefs.loop) {
      barRefs.loop.hidden = true;
    }
    if (barRefs.loopA) barRefs.loopA.classList.toggle("tabyt-pc-active", loopA !== null);
    if (barRefs.loopB) barRefs.loopB.classList.toggle("tabyt-pc-active", loopB !== null);
    barRefs.time.textContent = state.live
      ? `LIVE · ${fmtTime(state.currentTime)}`
      : `${fmtTime(state.currentTime)} / ${fmtTime(state.duration)}`;
    barRefs.play.textContent = state.playing ? "❚❚" : "▶";
    barRefs.mute.textContent = state.muted || state.volume === 0 ? "🔇" : "🔊";
    barRefs.speed.textContent = state.playbackRate + "×";
    if (document.activeElement !== barRefs.volume) {
      barRefs.volume.value = String(Math.round((state.muted ? 0 : state.volume) * 100));
    }
    barRefs.quality.textContent = state.quality || "HQ";
    barRefs.cc.style.opacity = state.captions ? "1" : "0.6";
  }

  /*
   * Content-script CSS cannot reach inside YouTube's shadow roots, so the
   * native chrome is hidden with inline styles on the actual nodes as well.
   */
  function hideNativeControls(hidden) {
    for (const selector of [".ytp-chrome-bottom", ".ytp-gradient-bottom", ".ytp-chrome-top"]) {
      for (const node of queryAll(selector)) {
        try {
          if (hidden) {
            if (node.style.getPropertyValue("display") === "none" &&
                node.style.getPropertyPriority("display") === "important") continue;
            node.style.setProperty("display", "none", "important");
          } else {
            node.style.removeProperty("display");
          }
        } catch (_error) {
          /* ignore detached nodes */
        }
      }
    }
  }

  function syncNativeChrome() {
    if (customControls) hideNativeControls(true);
    else hideNativeControls(false);
  }

  function removeBar() {
    clearTimeout(barIdleTimer);
    if (bar) bar.remove();
    bar = null;
    barRefs = null;
    removeDuplicateBars();
    document.documentElement.classList.remove("tabyt-custom-controls");
    syncNativeChrome();
  }

  /*
   * Re-inject after the player or <video> is replaced. This is deliberately
   * idempotent: a healthy bar is left alone, stale/detached bars are dropped,
   * and duplicates are removed so reloads can never stack multiple injections.
   */
  function ensureInjection() {
    if (!customControls) return;
    if (barIsHealthy()) {
      removeDuplicateBars();
      return;
    }
    invalidateScopes();
    if (!getVideo()) return;
    if (bar) {
      try { bar.remove(); } catch (_error) { /* already detached */ }
    }
    bar = null;
    barRefs = null;
    removeDuplicateBars();
    buildBar();
  }

  function syncBarTimer() {
    clearInterval(uiTimer);
    uiTimer = 0;
    if (retireIfExtensionGone() || !customControls) return;
    uiTimer = setInterval(() => {
      if (retireIfExtensionGone() || !customControls) {
        syncBarTimer();
        return;
      }
      updateBar();
    }, 1000);
  }

  function setCustomControls(enabled) {
    const next = Boolean(enabled);
    if (next === customControls) {
      syncBarTimer();
      return;
    }
    customControls = next;
    if (!next) {
      removeBar();
      syncNativeChrome();
      syncBarTimer();
      return;
    }
    ensureInjection();
    syncNativeChrome();
    syncBarTimer();
  }

  /*
   * Settings saved by older versions have no customControls key. Normalize
   * through core so those installs pick up the new default instead of staying
   * on YouTube's native controls forever.
   */
  function enabledFrom(raw) {
    const core = window.TabYTCore;
    const settings = core && core.normalizeSettings ? core.normalizeSettings(raw) : raw;
    return Boolean(settings && settings.customControls);
  }

  function enabledSettings(raw) {
    const core = window.TabYTCore;
    return core && core.normalizeSettings ? core.normalizeSettings(raw) : raw;
  }

  function saveEarly(raw) {
    const core = window.TabYTCore;
    if (core && core.writeEarlySettings) core.writeEarlySettings(enabledSettings(raw));
  }

  function loadSetting() {
    if (retireIfExtensionGone() || !api.storage || !api.storage.local) {
      setCustomControls(true);
      return;
    }
    try {
      api.storage.local.get(SETTINGS_KEY).then((result) => {
        if (retireIfExtensionGone()) return;
        const settings = result && result[SETTINGS_KEY];
        saveEarly(settings);
        applyPlayerFeatures(settings);
        primePlaybackPrefs();
        setCustomControls(enabledFrom(settings));
        rebind();
      }).catch(() => setCustomControls(true));
    } catch (_error) {
      setCustomControls(true);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Binding to the current video                                     */
  /* ---------------------------------------------------------------- */

  function bindVideo(video) {
    if (!video || boundVideo === video) return;
    if (boundVideo) {
      for (const name of ["timeupdate", "play", "pause", "ended", "volumechange",
        "ratechange", "loadedmetadata", "durationchange", "loadstart", "emptied"]) {
        const handler = boundVideo.__tabytPlayerHandler && boundVideo.__tabytPlayerHandler[name];
        if (handler) boundVideo.removeEventListener(name, handler);
      }
    }
    boundVideo = video;
    applyPlaybackPrefs(video);
    const handlers = {
      timeupdate: () => {
        onPlaybackTick();
      },
      play: () => emit("statechange", getState()),
      pause: () => emit("statechange", getState()),
      ended: () => emit("ended", getState()),
      volumechange: () => {
        savePlaybackPrefs();
        emit("volumechange", getState());
      },
      ratechange: () => {
        savePlaybackPrefs();
        emit("ratechange", getState());
      },
      loadstart: () => applyPlaybackPrefs(video),
      emptied: () => applyPlaybackPrefs(video),
      loadedmetadata: () => {
        applyPlaybackPrefs(video);
        emit("ready", getState());
        loadPlaybackPrefs();
        updateBar();
      },
      durationchange: () => emit("statechange", getState())
    };
    video.__tabytPlayerHandler = handlers;
    Object.keys(handlers).forEach((name) => {
      video.addEventListener(name, handlers[name], { passive: true });
    });
    if (customControls) buildBar();
    emit("ready", getState());
  }

  function rebind() {
    const video = getVideo();
    if (video) bindVideo(video);
    if (!customControls) {
      syncNativeChrome();
      return;
    }
    if (!barIsHealthy()) ensureInjection();
    syncNativeChrome();
  }

  function start() {
    // Synchronous snapshot: hide YouTube's chrome before its first paint.
    const core = window.TabYTCore;
    const early = core && core.readEarlySettings ? core.readEarlySettings() : null;
    if (core && core.applyEarlyClasses) core.applyEarlyClasses(early || core.DEFAULT_SETTINGS);
    if (early) {
      applyPlayerFeatures(early);
      setCustomControls(enabledFrom(early));
    }
    primePlaybackPrefs();
    syncNativeChrome();
    loadSetting();
    rebind();

    rebindTimer = setInterval(() => {
      if (retireIfExtensionGone()) return;
      rebind();
    }, 4000);
    syncBarTimer();

    // Capture phase reaches YouTube's player even through its shadow roots.
    document.addEventListener("mousemove", pointerOnPlayer, true);
    document.addEventListener("pointerdown", pointerOnPlayer, true);
    document.addEventListener("keydown", onPlayerKeydown, true);

    /*
     * A direct video reload can replace the <video> or the whole player without
     * firing yt-navigate-finish. Capture-phase media events cover that path;
     * the work is debounced and ensureInjection() is idempotent, so no duplicate
     * bars or listeners are created.
     */
    const scheduleInjection = () => {
      if (retireIfExtensionGone()) return;
      clearTimeout(injectionTimer);
      injectionTimer = setTimeout(() => {
        if (retireIfExtensionGone()) return;
        invalidateScopes();
        rebind();
        syncNativeChrome();
      }, 80);
    };
    for (const type of ["loadstart", "emptied", "loadedmetadata", "canplay"]) {
      document.addEventListener(type, scheduleInjection, true);
    }

    if (C.onRouteChanged) {
      C.onRouteChanged(() => {
        invalidateScopes();
        const navVideo = getVideo();
        if (navVideo) applyPlaybackPrefs(navVideo);
        if (customControls) removeBar();
        boundVideo = null;
        clearLoop();
        lastSkipKey = "";
        if (helpNode) {
          try { helpNode.remove(); } catch (_error) { /* gone */ }
          helpNode = null;
        }
        rebind();
        syncNativeChrome();
      });
    }

    document.addEventListener("fullscreenchange", () => emit("fullscreenchange", getState()));
    document.addEventListener("webkitfullscreenchange", () => emit("fullscreenchange", getState()));

    if (api.storage && api.storage.onChanged) {
      try {
        api.storage.onChanged.addListener((changes, area) => {
          if (retireIfExtensionGone()) return;
          if (area === "local" && changes[SETTINGS_KEY]) {
            const settings = changes[SETTINGS_KEY].newValue;
            saveEarly(settings);
            applyPlayerFeatures(settings);
            primePlaybackPrefs();
            if (core && core.applyEarlyClasses) core.applyEarlyClasses(enabledSettings(settings));
            setCustomControls(enabledFrom(settings));
            rebind();
          }
        });
      } catch (_error) {
        /* Extension context invalidated. */
      }
    }

    if (api.runtime && api.runtime.onMessage) {
      api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (retireIfExtensionGone()) return false;
        if (!message || typeof message.type !== "string") return false;
        const control = {
          PLAYER_PLAY: play,
          PLAYER_PAUSE: pause,
          PLAYER_TOGGLE: togglePlay,
          PLAYER_SEEK: () => seekTo(message.position),
          PLAYER_SEEK_BY: () => seekBy(message.delta),
          PLAYER_VOLUME: () => setVolume(message.value),
          PLAYER_MUTE: toggleMute,
          PLAYER_RATE: () => setPlaybackRate(message.value),
          PLAYER_FULLSCREEN: toggleFullscreen,
          PLAYER_THEATER: toggleTheater,
          PLAYER_CAPTIONS: toggleCaptions,
          PLAYER_QUALITY: () => setQuality(message.value),
          PLAYER_STATE: getState
        };
        const action = control[message.type];
        if (!action) return false;
        let result;
        try { result = action(); } catch (error) { result = null; }
        sendResponse({ ok: true, value: result === undefined ? null : result });
        return false;
      });
    }
  }

  window.TabYTPlayer = {
    on,
    off,
    getState,
    isReady: () => Boolean(getVideo()),
    play,
    pause,
    togglePlay,
    seekTo,
    seekBy,
    setVolume,
    changeVolume,
    toggleMute,
    setPlaybackRate,
    cyclePlaybackRate,
    getPlaybackRates,
    toggleFullscreen,
    requestFullscreen,
    exitFullscreen,
    isFullscreen,
    toggleTheater,
    setQuality,
    openQualityMenu,
    openAudioMenu,
    toggleCaptions,
    listMenuOptions,
    getVideo,
    getPlayerBox,
    setCustomControls,
    togglePictureInPicture,
    clearLoop,
    setLoopPoint
  };

  start();
  if (bootApi) bootApi.message(MODULE, "OK");
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    if (bootApi) bootApi.message(MODULE, "FAIL", text);
    else console.error("[TabYT boot] player FAIL:", text);
  }
})();
