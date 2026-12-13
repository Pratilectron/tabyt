/*
 * Comment author names, subscriber pills and video counts.
 * The comment row only has an @handle. Channel pages are fetched in the
 * background worker so scrolling stays on the main thread.
 */
(() => {
  const MODULE = "authors";
  if (window.__tabytAuthorsLoaded) return;

  const bootApi = window.TabYTBoot;
  const C = window.TabYTCore;
  if (!C || typeof C.extensionApi !== "function") {
    const reason = "TabYTCore not ready — load lib/core.js before authors.js";
    if (bootApi) bootApi.message(MODULE, "FAIL", reason);
    else console.error("[TabYT boot] authors FAIL:", reason);
    return;
  }
  const api = C.extensionApi();

  try {
  window.__tabytAuthorsLoaded = true;
  const cache = new Map();
  const queue = [];
  let inflight = 0;
  let interactionPaused = false;
  const deferredPaint = [];
  let lastScanRoot = null;
  let rescanTimer = 0;
  const SCAN_THREAD_BUDGET = 96;
  const MAX_PATHS_PER_SCAN = 24;
  const MAX_INFLIGHT = 3;
  const FETCH_RETRY_MS = 12000;

  function channelPath(href) {
    if (!href) return "";
    let path = "";
    try {
      const url = new URL(href, "https://www.youtube.com/");
      if (url.hostname !== "www.youtube.com" && url.hostname !== "youtube.com") return "";
      const parts = url.pathname.split("/").filter(Boolean);
      if (!parts.length) return "";
      if (parts[0].charAt(0) === "@" && parts[0].length > 1) path = parts[0];
      else if ((parts[0] === "channel" || parts[0] === "c" || parts[0] === "user") && parts[1]) {
        path = parts[0] + "/" + parts[1];
      }
    } catch (_error) {
      return "";
    }
    if (!path || path.indexOf("..") !== -1) return "";
    return path.split("/").map((part) => encodeURIComponent(part)).join("/");
  }

  function authorHeader(thread) {
    return thread.querySelector("#header-author") || thread.querySelector("#header");
  }

  function authorLink(header) {
    if (!header) return null;
    return (
      header.querySelector("#author-text a[href]") ||
      header.querySelector("a[href*='/@']") ||
      header.querySelector("a[href*='/channel/']") ||
      header.querySelector("a[href*='/c/']") ||
      header.querySelector("a[href*='/user/']") ||
      header.querySelector("#author-text, a[href*='/@'], a[href*='/channel/'], a[href*='/c/'], a[href*='/user/']")
    );
  }

  function linkHref(link) {
    if (!link) return "";
    if (link.getAttribute && link.getAttribute("href")) return link.getAttribute("href");
    return link.href || "";
  }

  function markDone(thread) {
    thread.dataset.tabytAuthorDone = "1";
    const view = thread.matches("ytd-comment-view-model")
      ? thread
      : thread.querySelector("ytd-comment-view-model");
    if (view) view.dataset.tabytAuthorDone = "1";
  }

  function stat(value, label) {
    const el = document.createElement("span");
    el.className = "tabyt-author-stat";
    const num = document.createElement("strong");
    num.textContent = value;
    const word = document.createElement("span");
    word.textContent = label;
    el.appendChild(num);
    el.appendChild(word);
    return el;
  }

  function countForPill(value) {
    if (value === null || value === undefined) return "0";
    const text = String(value).trim();
    return text === "" ? "0" : text;
  }

  function appendPillStats(meta, subs, videos) {
    const subsText = countForPill(subs);
    const videosText = countForPill(videos);
    meta.appendChild(stat(subsText, "subs"));
    const sep = document.createElement("span");
    sep.className = "tabyt-author-sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "|";
    meta.appendChild(sep);
    meta.appendChild(stat(videosText, "videos"));
    meta.setAttribute(
      "aria-label",
      subsText + " subscribers, " + videosText + " videos"
    );
  }

  function ensureMetaRow(header, thread) {
    const row = header.id === "header-author"
      ? header
      : (header.querySelector("#header-author") || header);
    let meta = row.querySelector(":scope > .tabyt-author-meta");
    if (!meta) {
      meta = document.createElement("div");
      meta.className = "tabyt-author-meta";
      row.appendChild(meta);
    }
    return meta;
  }

  function paint(thread, stats, final) {
    if (interactionPaused) {
      deferredPaint.push({ thread, stats, final });
      return;
    }
    const header = authorHeader(thread);
    if (!header) return;
    const link = authorLink(header);
    if (link && link.parentElement) link.parentElement.classList.remove("tabyt-author-swapped");
    header.classList.remove("tabyt-author-swapped");
    thread.querySelectorAll(".tabyt-author-pill").forEach((node) => node.remove());

    const meta = ensureMetaRow(header, thread);
    meta.classList.remove("tabyt-author-ready", "tabyt-author-pending", "tabyt-author-unavailable");
    meta.textContent = "";

    if (stats) {
      appendPillStats(meta, stats.subs, stats.videos);
      meta.classList.add(final ? "tabyt-author-ready" : "tabyt-author-pending");
      if (final) markDone(thread);
      return;
    }

    if (!final) {
      meta.classList.add("tabyt-author-pending");
      meta.setAttribute("aria-label", "Loading channel stats");
      const pending = document.createElement("span");
      pending.className = "tabyt-author-stat";
      pending.textContent = "…";
      meta.appendChild(pending);
      return;
    }

    appendPillStats(meta, "0", "0");
    meta.classList.add("tabyt-author-ready");
    markDone(thread);
  }

  function requestChannelStats(path) {
    if (!C.extensionAlive(api)) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const done = (response) => {
          if (api.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response && response.ok && response.stats != null ? response.stats : null);
        };
        const pending = api.runtime.sendMessage({ type: "CHANNEL_STATS", path }, done);
        if (pending && typeof pending.then === "function") {
          pending.then(done).catch(() => resolve(null));
        }
      } catch (_error) {
        resolve(null);
      }
    });
  }

  function scheduleRescan() {
    if (!lastScanRoot || interactionPaused || queue.length || inflight) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      if (!lastScanRoot || !lastScanRoot.isConnected) return;
      const pending = lastScanRoot.querySelector(
        "ytd-comment-thread-renderer:not([data-tabyt-author-done]), " +
        "ytd-comment-view-model:not([data-tabyt-author-done])"
      );
      if (pending) scan(lastScanRoot);
    }, 420);
  }

  function runJob(job) {
    inflight += 1;
    const retryAt = Date.now() + FETCH_RETRY_MS;
    requestChannelStats(job.path)
      .then((stats) => {
        if (stats === null) {
          job.failedAt = Date.now();
          job.threads.forEach((thread) => {
            if (thread.isConnected) paint(thread, null, false);
          });
          if (!job.retryAfter || Date.now() >= job.retryAfter) {
            job.retryAfter = retryAt;
            queue.push(job);
          }
          return;
        }
        const row = {
          name: String(stats.name || ""),
          subs: String(stats.subs || ""),
          videos: String(stats.videos || "")
        };
        cache.set(job.path, row);
        job.threads.forEach((thread) => {
          if (thread.isConnected) paint(thread, row, true);
        });
      })
      .finally(() => {
        inflight -= 1;
        pump();
        scheduleRescan();
      });
  }

  function pump() {
    if (interactionPaused || !C.extensionAlive(api)) return;
    let guard = 0;
    while (inflight < MAX_INFLIGHT && queue.length && guard <= queue.length) {
      guard += 1;
      const job = queue.shift();
      if (job.retryAfter && Date.now() < job.retryAfter) {
        queue.push(job);
        continue;
      }
      runJob(job);
    }
  }

  function flushDeferred() {
    if (interactionPaused || !deferredPaint.length) return;
    const jobs = deferredPaint.splice(0);
    jobs.forEach((job) => {
      if (job.thread && job.thread.isConnected) paint(job.thread, job.stats, job.final);
    });
  }

  function setInteractionPaused(paused) {
    interactionPaused = Boolean(paused);
    if (!interactionPaused) {
      if (deferredPaint.length) flushDeferred();
      else pump();
      scheduleRescan();
    }
  }

  function scan(root) {
    if (interactionPaused) return;
    const scope = root && root.querySelectorAll ? root : document.getElementById("tabyt-rail");
    if (!scope) return;
    lastScanRoot = scope;
    const threads = scope.querySelectorAll(
      "#contents > ytd-comment-thread-renderer, ytd-comment-replies-renderer > ytd-comment-view-model"
    );
    const groups = new Map();
    let seen = 0;
    for (let i = 0; i < threads.length; i += 1) {
      const thread = threads[i];
      if (thread.dataset.tabytAuthorDone === "1") continue;
      if (seen >= SCAN_THREAD_BUDGET) break;
      seen += 1;
      const link = authorLink(authorHeader(thread));
      const path = channelPath(linkHref(link));
      if (!path) {
        paint(thread, null, true);
        continue;
      }
      const cached = cache.get(path);
      if (cached) {
        paint(thread, cached, true);
        continue;
      }
      const list = groups.get(path) || [];
      list.push(thread);
      groups.set(path, list);
      paint(thread, null, false);
    }
    let added = 0;
    groups.forEach((list, path) => {
      const pending = queue.find((job) => job.path === path);
      if (pending) {
        list.forEach((thread) => {
          if (pending.threads.indexOf(thread) === -1) pending.threads.push(thread);
        });
        return;
      }
      if (added >= MAX_PATHS_PER_SCAN) return;
      added += 1;
      queue.push({ path, threads: list, failedAt: 0, retryAfter: 0 });
    });
    pump();
    scheduleRescan();
  }

  window.TabYTAuthors = { scan, setInteractionPaused };
  if (bootApi) bootApi.message(MODULE, "OK");
  } catch (error) {
    window.__tabytAuthorsLoaded = false;
    const text = error && error.message ? error.message : String(error);
    if (bootApi) bootApi.message(MODULE, "FAIL", text);
    else console.error("[TabYT boot] authors FAIL:", text);
  }
})();