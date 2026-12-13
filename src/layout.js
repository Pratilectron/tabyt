/*
 * TabYT watch layout.
 *
 * Runs on every YouTube page the extension matches. The player column is on
 * the left and keeps the title, channel, views and likes under the video.
 * The right rail holds Info (the full description), one discussion tab,
 * other videos and related videos. That tab lists comments or live chat,
 * whichever the user picked in settings.
 * The watch page is a fixed shell: the two columns scroll independently, the
 * document itself does not scroll. A divider resizes the rail. Related links
 * delegate to YouTube's own anchors so navigation stays an SPA.
 * Ambient glow is off for a performance test. syncGlow() only removes any
 * leftover canvas. It does not copy frames or apply a blur.
 */
(() => {
  const MODULE = "layout";
  if (window.__tabytLayoutLoaded) return;

  const bootApi = window.TabYTBoot;
  const core = window.TabYTCore;
  if (!core || typeof core.SETTINGS_KEY !== "string") {
    const reason = "TabYTCore not ready — load lib/core.js before layout.js";
    if (bootApi) bootApi.message(MODULE, "FAIL", reason);
    else console.error("[TabYT boot] layout FAIL:", reason);
    return;
  }
  const SETTINGS_KEY = core.SETTINGS_KEY;
  const DEFAULTS = {
    layoutEnabled: true,
    layoutInfo: true,
    layoutComments: true,
    layoutOther: true,
    layoutRelated: true,
    layoutChat: true,
    layoutLive: true,
    layoutDiscussion: "comments",
    layoutAmbient: true,
    layoutSkips: true,
    // Player resizing is opt-in; off by default so the YouTube player keeps its
    // native dimensions until the user enables it in Settings.
    playerResize: false,
    rememberLayoutSize: true,
    layoutSide: 420,
    layoutRadius: 16,
    layoutMotion: true,
    layoutStartTab: "info",
    // TabYT's own control bar replaces YouTube's native chrome by default.
    customControls: true
  };

  const api = core && core.extensionApi ? core.extensionApi() : globalThis.browser || globalThis.chrome;
  const earlySettings = core && core.readEarlySettings ? core.readEarlySettings() : null;
  let settings = readStored(earlySettings);
  let activeTab = "info";
  let quiet = false;
  let pendingSync = false;
  let timer = 0;
  let injectionTimer = 0;
  let enterTimer = 0;
  let relatedKey = "";
  let booted = false;
  let fastUntil = 0;
  let earlyRetryTimer = 0;
  let earlyObserver = null;
  let watchShellRetryRaf = 0;
  let posterVideoId = "";
  let posterBoundVideo = null;
  let posterVideoListener = null;
  const panelsRendered = new Set();
  let fitTimer = 0;

  /*
   * Apply the gating classes as early as the page loads. Chrome's
   * document_start can run before the parser inserts <html>, and some
   * browsers do not guarantee it at all, so retry until the element exists.
   * Combined with the document_start CSS injection this puts TabYT's layout
   * gate in place before YouTube's first paint instead of letting the native
   * layout flash in.
   */
  function applyEarlyClassesSafe() {
    if (!core || !core.applyEarlyClasses) return;
    if (!document.documentElement) {
      if (!earlyRetryTimer) {
        earlyRetryTimer = setTimeout(applyEarlyClassesSafe, 10);
      }
      if (!earlyObserver) {
        earlyObserver = new MutationObserver(applyEarlyClassesSafe);
        earlyObserver.observe(document, { childList: true });
      }
      return;
    }
    core.applyEarlyClasses(settings);
    applyGlassTier();
    if (earlyRetryTimer) {
      clearTimeout(earlyRetryTimer);
      earlyRetryTimer = 0;
    }
    if (earlyObserver) {
      earlyObserver.disconnect();
      earlyObserver = null;
    }
  }

  /*
   * backdrop-filter on the sticky comment dock is costly when the ambient
   * canvas animates behind it. One light blur on the dock is enough; nested
   * blurs on the composer are avoided in CSS. Lite tier drops blur entirely.
   */
  function applyGlassTier() {
    const root = document.documentElement;
    if (!root) return;
    let lite = false;
    try {
      if (settings.layoutMotion === false) lite = true;
      if (window.matchMedia) {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) lite = true;
        if (window.matchMedia("(prefers-reduced-transparency: reduce)").matches) lite = true;
      }
      const cores = navigator.hardwareConcurrency;
      if (Number.isFinite(cores) && cores <= 4) lite = true;
      const mem = navigator.deviceMemory;
      if (Number.isFinite(mem) && mem <= 4) lite = true;
      const conn = navigator.connection;
      if (conn && (conn.saveData || conn.effectiveType === "2g" || conn.effectiveType === "slow-2g")) {
        lite = true;
      }
    } catch (_error) { /* ignore */ }
    root.classList.toggle("tabyt-glass-lite", lite);
  }

  applyEarlyClassesSafe();

  function saveEarly() {
    if (core && core.writeEarlySettings) core.writeEarlySettings(settings);
  }

  /*
   * Player sizing writes inline !important styles. Keep the original value of
   * every property so disabling the layout (or leaving the watch page) can
   * hand the player back to YouTube untouched.
   */
  const styleBackup = new Map();
  const panelScroll = new Map();
  let mainObserver = null;

  function readStored(raw) {
    const normalized = core && core.normalizeSettings ? core.normalizeSettings(raw || {}) : null;
    const next = Object.assign({}, DEFAULTS);
    const source = normalized || raw;
    if (!source || typeof source !== "object") return next;
    Object.keys(DEFAULTS).forEach((key) => {
      if (source[key] !== undefined) next[key] = source[key];
    });
    return next;
  }

  function preferredTab() {
    const name = settings.layoutStartTab;
    if (name === "live") return "comments";
    if (name === "comments" || name === "other" || name === "related" || name === "info") {
      return name;
    }
    return "info";
  }

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        if (!api || !api.storage || !api.storage.local) {
          resolve(readStored(null));
          return;
        }
        const done = (result) => {
          resolve(readStored(result && result[SETTINGS_KEY]));
        };
        /*
         * Chrome's callback form returns nothing; Firefox's browser.storage
         * ignores the callback and returns a promise. Support both so saved
         * layout settings apply in either browser.
         */
        const pending = api.storage.local.get(SETTINGS_KEY, done);
        if (pending && typeof pending.then === "function") {
          pending.then(done).catch(() => resolve(readStored(null)));
        }
      } catch (_error) {
        resolve(readStored(null));
      }
    });
  }

  function videoId() {
    try {
      const url = new URL(location.href);
      const fromQuery = url.searchParams.get("v");
      if (fromQuery && /^[A-Za-z0-9_-]{6,20}$/.test(fromQuery)) return fromQuery;
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && (parts[0] === "live" || parts[0] === "shorts" || parts[0] === "embed")) {
        return /^[A-Za-z0-9_-]{6,20}$/.test(parts[1]) ? parts[1] : "";
      }
    } catch (_error) {
      /* Keep going with the flexy attribute. */
    }
    const flexy = document.querySelector("ytd-watch-flexy[video-id]");
    return (flexy && flexy.getAttribute("video-id")) || "";
  }

  let pageMeta = {
    videoId: "",
    title: "",
    description: "",
    viewCount: "",
    publishedAt: "",
    captionUrl: "",
    chapters: []
  };

  function emptyMeta() {
    return {
      videoId: "",
      title: "",
      description: "",
      viewCount: "",
      publishedAt: "",
      captionUrl: "",
      chapters: []
    };
  }

  function sanitizeMeta(raw) {
    const chapters = [];
    const seen = new Set();
    if (raw && Array.isArray(raw.chapters)) {
      raw.chapters.forEach((chapter) => {
        const title = chapter && typeof chapter.title === "string"
          ? chapter.title.replace(/\s+/g, " ").trim().slice(0, 180)
          : "";
        const seconds = chapter ? Number(chapter.seconds) : NaN;
        if (!title || !Number.isFinite(seconds) || seconds < 0) return;
        const key = Math.round(seconds) + "\n" + title;
        if (seen.has(key)) return;
        seen.add(key);
        chapters.push({ title, seconds: Math.round(seconds) });
      });
    }
    chapters.sort((a, b) => a.seconds - b.seconds);
    return {
      videoId: raw && typeof raw.videoId === "string" ? raw.videoId : "",
      title: raw && typeof raw.title === "string" ? raw.title.replace(/\s+/g, " ").trim().slice(0, 300) : "",
      description: raw && typeof raw.description === "string" ? raw.description : "",
      viewCount: raw && typeof raw.viewCount === "string" ? raw.viewCount.slice(0, 80) : "",
      publishedAt: raw && typeof raw.publishedAt === "string" ? raw.publishedAt.slice(0, 80) : "",
      captionUrl: raw && typeof raw.captionUrl === "string" ? raw.captionUrl.slice(0, 2048) : "",
      chapters
    };
  }

  function readPageMeta() {
    const raw = document.documentElement && document.documentElement.getAttribute("data-tabyt-meta");
    if (!raw) return emptyMeta();
    try {
      return sanitizeMeta(JSON.parse(raw));
    } catch (_error) {
      return emptyMeta();
    }
  }

  function metaForCurrentVideo() {
    const meta = pageMeta.videoId || pageMeta.description ? pageMeta : readPageMeta();
    const id = videoId();
    if (meta.videoId && id && meta.videoId !== id) return emptyMeta();
    return meta;
  }

  function watchRoot() {
    const root = document.querySelector("ytd-watch-flexy");
    if (!root || root.hidden) return null;
    return root;
  }

  /*
   * ytd-watch-flexy stays in YouTube's SPA DOM on every page, so the layout
   * must follow the route rather than the element's presence.
   */
  function onWatchPage() {
    return core && core.isWatchUrl ? core.isWatchUrl(location.href) : false;
  }

  /*
   * Live streams use chat instead of comments. Detect them from the route and
   * YouTube's own live markers so the Comments tab can be hidden only there.
   */
  function isLiveVideo() {
    try {
      const path = new URL(location.href).pathname;
      if (path === "/live" || path.indexOf("/live/") === 0) return true;
    } catch (_error) {
      /* fall through to the DOM checks */
    }
    const root = watchRoot();
    if (root) {
      if ((root.getAttribute("live-status") || "").toLowerCase() === "live") return true;
      if ((root.getAttribute("player-type") || "").toLowerCase() === "live") return true;
    }
    /*
     * The live badge element is in the player on every video. It only means
     * a livestream when YouTube puts it on the live time display.
     */
    const badge = document.querySelector(".ytp-time-display.ytp-live .ytp-live-badge");
    return !!(badge && !badge.hidden && badge.style.display !== "none");
  }

  function secondary() {
    const root = watchRoot();
    if (!root) return null;
    return root.querySelector("#secondary-inner") || root.querySelector("#secondary");
  }

  function firstMatch(selectors, root) {
    const scope = root || document;
    for (let i = 0; i < selectors.length; i += 1) {
      const found = scope.querySelector(selectors[i]);
      if (found) return found;
    }
    return null;
  }

  function park(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.hasAttribute("data-tabyt-parked") && node.__tabytMarker && node.__tabytMarker.isConnected) return;
    if (!node.parentNode) return;
    const marker = document.createComment("tabyt-home");
    node.parentNode.insertBefore(marker, node);
    node.__tabytMarker = marker;
    node.setAttribute("data-tabyt-parked", "1");
  }

  function restore(node) {
    if (!node || !node.hasAttribute("data-tabyt-parked")) return;
    const marker = node.__tabytMarker;
    node.removeAttribute("data-tabyt-parked");
    node.__tabytMarker = null;
    if (!marker) return;
    if (marker.parentNode) {
      marker.parentNode.insertBefore(node, marker);
      marker.remove();
      return;
    }
    /*
     * YouTube replaced the original subtree during SPA navigation. The parked
     * node has no home any more, so drop it instead of leaving a stale copy
     * inside the panel.
     */
    if (node.isConnected) node.remove();
  }

  function destroyGlow() {
    /* No canvas is created. This only clears leftovers from an older build. */
  }

  function playerInner() {
    const root = watchRoot();
    return root && root.querySelector("#primary-inner");
  }

  /*
   * Performance test: never sample the video and never insert #tabyt-ambient.
   * layoutAmbient is still stored. Turning it on does not start a glow.
   */
  function syncGlow() {
    destroyGlow();
    document.documentElement.classList.remove("tabyt-ambient");
    clearAmbientOrigin();
    const stale = document.getElementById("tabyt-ambient");
    if (stale) stale.remove();
  }

  function reinjectAmbient() {
    syncGlow();
  }

  function setImp(node, property, value) {
    if (!node || !node.isConnected) return;
    const current = node.style.getPropertyValue(property);
    const currentPriority = node.style.getPropertyPriority(property);
    if (current === value && currentPriority === "important") return;
    let props = styleBackup.get(node);
    if (!props) {
      props = new Map();
      styleBackup.set(node, props);
    }
    if (!props.has(property)) {
      props.set(property, {
        value: current,
        priority: currentPriority
      });
    }
    node.style.setProperty(property, value, "important");
  }

  function clearFitStyles() {
    styleBackup.forEach((props, node) => {
      props.forEach((old, property) => {
        if (old.value) node.style.setProperty(property, old.value, old.priority || "");
        else node.style.removeProperty(property);
      });
    });
    styleBackup.clear();
  }

  function pruneFitStyles() {
    Array.from(styleBackup.keys()).forEach((node) => {
      if (!node.isConnected) styleBackup.delete(node);
    });
  }

  let dragRafId = 0;
  let dragCleanup = null;
  let lastTargetW = 0;
  let lastTargetH = 0;

  function isFullscreen() {
    const domApi = window.TabYTDom;
    if (domApi && domApi.isWatchFullscreen) return domApi.isWatchFullscreen();
    const root = watchRoot();
    return Boolean(
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      (root && (root.hasAttribute("fullscreen") || root.classList.contains("fullscreen")))
    );
  }

  /*
   * Fit the player into the left column so the title and actions sit under it
   * with no scrollbar. A full-width 16:9 box is taller than the viewport once
   * the metadata is added, which is what forced #primary to scroll.
   *
   * The drag handle is still opt-in. This fit runs whenever the layout is on.
   * Sizes are CSS variables, not inline sizes on the player internals, so
   * fullscreen can ignore them and the browser owns the real size.
   */
  function posterThumbUrl(id) {
    if (!id || !/^[A-Za-z0-9_-]{6,20}$/.test(id)) return "";
    return "https://i.ytimg.com/vi/" + encodeURIComponent(id) + "/hqdefault.jpg";
  }

  function posterLayer(player) {
    if (!player) return null;
    let layer = player.querySelector("#tabyt-player-poster");
    if (!layer) {
      layer = document.createElement("div");
      layer.id = "tabyt-player-poster";
      layer.setAttribute("aria-hidden", "true");
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      layer.appendChild(img);
      player.appendChild(layer);
    }
    return layer;
  }

  function removePlayerPoster() {
    document.documentElement.classList.remove("tabyt-player-poster", "tabyt-player-ready");
    posterVideoId = "";
    const node = document.getElementById("tabyt-player-poster");
    if (node) node.remove();
    if (posterBoundVideo && posterVideoListener) {
      posterBoundVideo.removeEventListener("canplay", posterVideoListener);
      posterBoundVideo.removeEventListener("playing", posterVideoListener);
      posterBoundVideo.removeEventListener("emptied", posterVideoListener);
      posterBoundVideo.removeEventListener("loadstart", posterVideoListener);
    }
    posterBoundVideo = null;
    posterVideoListener = null;
  }

  function syncPosterVisibility() {
    const root = document.documentElement;
    if (!root) return;
    const video = posterBoundVideo;
    const ready = Boolean(
      video &&
      video.isConnected &&
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
      !video.ended
    );
    root.classList.toggle("tabyt-player-poster", Boolean(posterVideoId) && !ready);
    root.classList.toggle("tabyt-player-ready", ready);
  }

  function armPlayerPoster() {
    document.documentElement.classList.add("tabyt-player-poster");
    document.documentElement.classList.remove("tabyt-player-ready");
    posterVideoId = "";
    syncPosterVisibility();
  }

  function bindPosterVideo(video) {
    if (!video || video === posterBoundVideo) return;
    if (posterBoundVideo && posterVideoListener) {
      posterBoundVideo.removeEventListener("canplay", posterVideoListener);
      posterBoundVideo.removeEventListener("playing", posterVideoListener);
      posterBoundVideo.removeEventListener("emptied", posterVideoListener);
      posterBoundVideo.removeEventListener("loadstart", posterVideoListener);
    }
    posterBoundVideo = video;
    posterVideoListener = () => syncPosterVisibility();
    video.addEventListener("canplay", posterVideoListener);
    video.addEventListener("playing", posterVideoListener);
    video.addEventListener("emptied", () => {
      armPlayerPoster();
      updatePlayerPoster();
    });
    video.addEventListener("loadstart", () => {
      if (onWatchPage()) armPlayerPoster();
    });
    syncPosterVisibility();
  }

  function enforceVideoFill(video) {
    const root = watchRoot();
    const fillTargets = [
      root && root.querySelector("#movie_player"),
      root && root.querySelector(".html5-video-player"),
      root && root.querySelector(".html5-video-container"),
      video
    ].filter(Boolean);
    fillTargets.forEach((node) => {
      if (node.tagName === "VIDEO") {
        setImp(node, "object-fit", "cover");
        setImp(node, "object-position", "center center");
        setImp(node, "width", "100%");
        setImp(node, "height", "100%");
        setImp(node, "max-width", "none");
        setImp(node, "max-height", "none");
        setImp(node, "min-width", "0");
        setImp(node, "min-height", "0");
        setImp(node, "position", "absolute");
        setImp(node, "inset", "0");
        setImp(node, "transform", "none");
        try {
          node.removeAttribute("width");
          node.removeAttribute("height");
        } catch (_error) { /* ignore */ }
        return;
      }
      setImp(node, "width", "100%");
      setImp(node, "height", "100%");
      setImp(node, "max-width", "none");
      setImp(node, "max-height", "none");
      setImp(node, "min-height", "0");
      setImp(node, "padding-top", "0");
      setImp(node, "position", "relative");
    });
    if (!video || !video.isConnected) return;
    setImp(video, "object-fit", "cover");
    setImp(video, "width", "100%");
    setImp(video, "height", "100%");
    setImp(video, "position", "absolute");
    setImp(video, "inset", "0");
  }

  function updatePlayerPoster() {
    if (!settings.layoutEnabled || !onWatchPage() || isFullscreen()) {
      removePlayerPoster();
      return;
    }
    const root = watchRoot();
    const player = root && root.querySelector("#player");
    if (!player) return;
    const id = videoId();
    const url = posterThumbUrl(id);
    if (!url) {
      removePlayerPoster();
      return;
    }
    const layer = posterLayer(player);
    const img = layer && layer.querySelector("img");
    if (img && posterVideoId !== id) {
      posterVideoId = id;
      img.src = url;
      document.documentElement.classList.add("tabyt-player-poster");
      document.documentElement.classList.remove("tabyt-player-ready");
    }
    const video = document.querySelector("video.html5-main-video") ||
      document.querySelector("#movie_player video");
    if (video) {
      bindPosterVideo(video);
      enforceVideoFill(video);
    }
    syncPosterVisibility();
  }

  function clearPlayerBox() {
    clearFitStyles();
    lastTargetW = 0;
    lastTargetH = 0;
    document.documentElement.classList.remove("tabyt-player-fit");
    document.documentElement.style.removeProperty("--tabyt-player-width");
    document.documentElement.style.removeProperty("--tabyt-player-height");
    const root = watchRoot();
    if (root) {
      root.style.removeProperty("--ytd-watch-flexy-player-width");
      root.style.removeProperty("--ytd-watch-flexy-player-height");
    }
  }

  function scheduleFitPlayer() {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => {
      fitTimer = 0;
      fitPlayer();
    }, 100);
  }

  function fitPlayer() {
    document.documentElement.classList.toggle("tabyt-player-resize", !!settings.playerResize);
    if (isFullscreen()) {
      clearPlayerBox();
      document.documentElement.classList.add("tabyt-fullscreen");
      return;
    }
    document.documentElement.classList.remove("tabyt-fullscreen");
    const root = watchRoot();
    const primary = root && root.querySelector("#primary");
    const player = root && root.querySelector("#player");
    if (!root || !primary || !player) return;

    const primaryStyle = getComputedStyle(primary);
    const padX = (parseFloat(primaryStyle.paddingLeft) || 0) + (parseFloat(primaryStyle.paddingRight) || 0);
    const padY = (parseFloat(primaryStyle.paddingTop) || 0) + (parseFloat(primaryStyle.paddingBottom) || 0);
    const below = root.querySelector("#below");
    const belowH = below ? below.offsetHeight : 0;
    const gap = belowH > 0 ? 8 : 0;
    const availW = Math.floor(primary.clientWidth - padX);
    const availH = Math.floor(primary.clientHeight - padY - belowH - gap);
    if (availW < 160 || availH < 120) return;

    /*
     * Fill the rectangle above #below edge-to-edge. object-fit: cover on the
     * video crops inside this box. A 16:9 cap left side gutters when the column
     * is taller than wide.
     */
    let targetW = availW;
    let targetH = availH;

    const videoEl = document.querySelector("video.html5-main-video") ||
      document.querySelector("#movie_player video");
    if (lastTargetW === targetW && lastTargetH === targetH) {
      if (videoEl) enforceVideoFill(videoEl);
      updatePlayerPoster();
      return;
    }

    lastTargetW = targetW;
    lastTargetH = targetH;
    document.documentElement.classList.add("tabyt-player-fit");

    const widthPx = targetW + "px";
    const heightPx = targetH + "px";
    document.documentElement.style.setProperty("--tabyt-player-width", widthPx);
    document.documentElement.style.setProperty("--tabyt-player-height", heightPx);
    root.style.setProperty("--ytd-watch-flexy-player-width", widthPx);
    root.style.setProperty("--ytd-watch-flexy-player-height", heightPx);
    if (videoEl) enforceVideoFill(videoEl);
    updatePlayerPoster();
  }

  function clearAmbientOrigin() {
    const el = document.documentElement;
    el.style.removeProperty("--tabyt-glow-x");
    el.style.removeProperty("--tabyt-glow-y");
    el.style.removeProperty("--tabyt-glow-rx");
    el.style.removeProperty("--tabyt-glow-ry");
  }

  function observePrimary() {
    const root = watchRoot();
    const primary = root && root.querySelector("#primary");
    if (!primary || typeof ResizeObserver !== "function") return;
    const below = root.querySelector("#below");
    if (mainObserver && mainObserver.__target === primary) {
      if (below && !below.__tabytObserved) {
        mainObserver.observe(below);
        below.__tabytObserved = true;
      }
      return;
    }
    if (mainObserver) mainObserver.disconnect();
    mainObserver = new ResizeObserver(() => scheduleFitPlayer());
    mainObserver.__target = primary;
    mainObserver.observe(primary);
    if (below) {
      mainObserver.observe(below);
      below.__tabytObserved = true;
    }

    const video = document.querySelector("video.html5-main-video") || document.querySelector("#movie_player video");
    if (video && !video.__tabytMetaBound) {
      video.__tabytMetaBound = true;
      video.addEventListener("loadedmetadata", () => {
        enforceVideoFill(video);
        fitPlayer();
      });
    }
    if (video) {
      bindPosterVideo(video);
      enforceVideoFill(video);
    }
  }

  function sideWidth() {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--tabyt-side");
    const width = parseFloat(raw);
    return Number.isFinite(width) ? width : 420;
  }

  function setSide(px, persist) {
    const next = Math.round(Math.min(680, Math.max(280, px)));
    document.documentElement.style.setProperty("--tabyt-side", next + "px");
    if (persist !== false && settings.rememberLayoutSize) persistSide(next);
    fitPlayer();
  }

  function persistSide(px) {
    settings.layoutSide = px;
    saveEarly();
    if (!api || !api.storage || !api.storage.local) return;
    const write = (current) => {
      const base = current && current[SETTINGS_KEY] && typeof current[SETTINGS_KEY] === "object"
        ? current[SETTINGS_KEY]
        : {};
      try {
        api.storage.local.set({ [SETTINGS_KEY]: Object.assign({}, base, { layoutSide: px }) });
      } catch (_error) { /* Storage can reject in private contexts. */ }
    };
    try {
      const pending = api.storage.local.get(SETTINGS_KEY, write);
      if (pending && typeof pending.then === "function") pending.then(write).catch(() => {});
    } catch (_error) { /* Ignore storage failures. */ }
  }

  function applySavedSide() {
    if (settings.rememberLayoutSize === false) {
      document.documentElement.style.removeProperty("--tabyt-side");
      return;
    }
    const width = Math.round(Math.min(680, Math.max(280, Number(settings.layoutSide) || 420)));
    document.documentElement.style.setProperty("--tabyt-side", width + "px");
  }

  function cancelDrag() {
    if (!dragCleanup) return;
    const cleanup = dragCleanup;
    dragCleanup = null;
    cleanup();
  }

  function startDrag(event) {
    // The setting gates the interaction itself, not just the handle's looks.
    if (!settings.playerResize || event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const start = sideWidth();
    const detach = () => {
      if (dragRafId) {
        cancelAnimationFrame(dragRafId);
        dragRafId = 0;
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.documentElement.classList.remove("tabyt-dragging");
      if (dragCleanup === detach) dragCleanup = null;
    };
    const move = (moveEvent) => {
      if (!settings.playerResize) return;
      if (dragRafId) cancelAnimationFrame(dragRafId);
      dragRafId = requestAnimationFrame(() => {
        setSide(start - (moveEvent.clientX - startX), false);
      });
    };
    const up = (upEvent) => {
      const persist = settings.playerResize;
      detach();
      if (persist) setSide(start - (upEvent.clientX - startX), true);
    };
    dragCleanup = detach;
    document.documentElement.classList.add("tabyt-dragging");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function ensureDivider(column) {
    if (!column || !column.parentElement) return;
    const existing = document.getElementById("tabyt-divider");
    if (!settings.playerResize) {
      // Remove the handle entirely so no pointer or keyboard interaction
      // remains active while the setting is off.
      cancelDrag();
      if (existing) existing.remove();
      return;
    }
    let handle = existing;
    if (!handle) {
      handle = document.createElement("div");
      handle.id = "tabyt-divider";
      handle.setAttribute("role", "separator");
      handle.setAttribute("aria-orientation", "vertical");
      handle.setAttribute("aria-label", "Resize player and tabs");
      handle.tabIndex = 0;
      handle.addEventListener("pointerdown", startDrag);
      handle.addEventListener("keydown", (event) => {
        if (!settings.playerResize) return;
        if (event.key === "ArrowLeft") setSide(sideWidth() + 24);
        if (event.key === "ArrowRight") setSide(sideWidth() - 24);
      });
    }
    if (handle.parentElement !== column.parentElement || handle.nextElementSibling !== column) {
      column.parentElement.insertBefore(handle, column);
    }
  }

  function markRailReady() {
    const root = document.documentElement;
    if (!root) return;
    root.classList.toggle("tabyt-rail-ready", Boolean(document.getElementById("tabyt-rail")));
  }

  /*
   * During SPA navigation the watch flexy is often hidden for a few frames.
   * Do not tear the layout down in that gap or YouTube's native page flashes in.
   */
  function queueWatchShellRetry() {
    if (watchShellRetryRaf) return;
    const started = Date.now();
    const step = () => {
      watchShellRetryRaf = 0;
      if (!settings.layoutEnabled || !onWatchPage()) return;
      if (watchRoot()) {
        schedule();
        return;
      }
      if (Date.now() - started < 5000) {
        watchShellRetryRaf = requestAnimationFrame(step);
      }
    };
    watchShellRetryRaf = requestAnimationFrame(step);
  }

  function armWatchTransition() {
    if (!settings.layoutEnabled || !onWatchPage()) return;
    if (core && core.applyEarlyClasses) core.applyEarlyClasses(settings);
    document.documentElement.classList.add("tabyt-layout-on", "tabyt-watch-pending");
    document.documentElement.classList.remove("tabyt-rail-ready");
    armPlayerPoster();
    queueWatchShellRetry();
    schedule();
  }

  function restoreAll() {
    cancelDrag();
    const parked = Array.from(document.querySelectorAll("[data-tabyt-parked]"));
    parked.forEach(restore);
    const rail = document.getElementById("tabyt-rail");
    if (rail) rail.remove();
    const handle = document.getElementById("tabyt-divider");
    if (handle) handle.remove();
    const ambient = document.getElementById("tabyt-ambient");
    if (ambient) ambient.remove();
    removePlayerPoster();
    destroyGlow();
    if (mainObserver) { mainObserver.disconnect(); mainObserver = null; }
    clearFitStyles();
    lastTargetW = 0;
    lastTargetH = 0;
    panelScroll.clear();
    document.documentElement.classList.remove(
      "tabyt-layout-on",
      "tabyt-dragging",
      "tabyt-rail-info",
      "tabyt-fullscreen",
      "tabyt-player-resize",
      "tabyt-player-fit",
      "tabyt-live-stream",
      "tabyt-entering",
      "tabyt-ambient",
      "tabyt-watch-pending",
      "tabyt-rail-ready"
    );
    if (enterTimer) {
      clearTimeout(enterTimer);
      enterTimer = 0;
    }
    document.documentElement.style.removeProperty("--tabyt-side");
    document.documentElement.style.removeProperty("--tabyt-player-width");
    document.documentElement.style.removeProperty("--tabyt-player-height");
    clearAmbientOrigin();
    const root = watchRoot();
    if (root) {
      root.style.removeProperty("--ytd-watch-flexy-player-width");
      root.style.removeProperty("--ytd-watch-flexy-player-height");
    }
    relatedKey = "";
  }

  function hardTeardown() {
    restoreAll();
    booted = false;
    layoutBootStarted = false;
    window.__tabytLayoutLoaded = false;
    fastUntil = 0;
    pageMeta = emptyMeta();
    panelsRendered.clear();
    clearTimeout(timer);
    timer = 0;
    clearTimeout(fitTimer);
    fitTimer = 0;
    quiet = false;
    pendingSync = false;
    syncCommentDockTimer();
    if (layoutChildObserver) {
      layoutChildObserver.disconnect();
      layoutChildObserver = null;
      layoutChildRoot = null;
    }
    disconnectInfoDescriptionObserver();
    const infoPanel = document.querySelector('#tabyt-rail [data-panel="info"]');
    if (infoPanel) releaseInfoNativeMounts(infoPanel);
    activeTab = preferredTab();
  }

  function slot(node, container, key) {
    if (!node || !container) return;
    const slots = container.__tabytSlots || (container.__tabytSlots = new Map());
    const previous = slots.get(key);
    if (previous && previous !== node) restore(previous);
    slots.set(key, node);
    if (container.contains(node)) return;
    park(node);
    container.appendChild(node);
  }

  function unslot(container, key) {
    if (!container || !container.__tabytSlots) return;
    const node = container.__tabytSlots.get(key);
    container.__tabytSlots.delete(key);
    if (node) restore(node);
  }

  const dom = window.TabYTDom;

  /* Search a node's light DOM and every open shadow root below it. */
  function deepFind(root, selector) {
    if (dom && dom.queryDeep) return dom.queryDeep(root, selector);
    if (!root) return null;
    return root.querySelector(selector);
  }

  function nodeText(node) {
    return node ? (node.textContent || "").replace(/\s+/g, " ").trim() : "";
  }

  function formatStamp(total) {
    const seconds = Math.max(0, Math.round(Number(total) || 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remain = seconds % 60;
    if (hours > 0) return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(remain).padStart(2, "0");
    return minutes + ":" + String(remain).padStart(2, "0");
  }

  function parseStamp(text) {
    const parts = String(text).split(":").map((part) => Number(part));
    if (parts.some((part) => !Number.isFinite(part))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  function renderChapterRows(parent, chapters) {
    if (!chapters.length) return;
    const list = document.createElement("div");
    list.className = "tabyt-chapter-list";
    chapters.forEach((chapter) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tabyt-chapter";
      button.setAttribute("data-seconds", String(chapter.seconds));
      const imageUrl = typeof chapter.image === "string" && chapter.image.indexOf("https://") === 0
        ? chapter.image
        : "";
      if (imageUrl) {
        const image = document.createElement("img");
        image.className = "tabyt-chapter-thumb";
        image.alt = "";
        image.src = imageUrl;
        image.loading = "lazy";
        button.appendChild(image);
      }
      const copy = document.createElement("span");
      copy.className = "tabyt-chapter-copy";
      const time = document.createElement("span");
      time.className = "tabyt-chapter-time";
      time.textContent = formatStamp(chapter.seconds);
      const label = document.createElement("span");
      label.className = "tabyt-chapter-title";
      label.textContent = chapter.title;
      copy.append(time, label);
      button.appendChild(copy);
      list.appendChild(button);
    });
    parent.appendChild(list);
  }

  /*
   * Chapter rows already list these lines. A description that repeats
   * "0:00 Intro" under the list is the same data twice.
   */
  function proseWithoutChapterDump(text, chapters) {
    if (!chapters.length) return text;
    return String(text || "").split("\n").filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      return !/^(?:\d{1,2}:)?\d{1,2}:\d{2}\b/.test(trimmed);
    }).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  const INFO_DESC_COLLAPSE_CHARS = 280;

  function infoBlock(title) {
    const section = document.createElement("section");
    section.className = "tabyt-info-block tabyt-info-card";
    if (title) {
      const heading = document.createElement("h3");
      heading.className = "tabyt-info-heading";
      heading.textContent = title;
      section.appendChild(heading);
    }
    return section;
  }

  const INFO_DESCRIPTION_SELECTORS = [
    "ytd-watch-metadata #description-inline-expander #expanded yt-attributed-string",
    "ytd-watch-metadata #description-inline-expander #expanded",
    "ytd-watch-metadata ytd-text-inline-expander #expanded yt-attributed-string",
    "ytd-watch-metadata #description #expanded yt-attributed-string",
    "#description-inline-expander #expanded yt-attributed-string",
    "#description-inline-expander #expanded",
    "ytd-text-inline-expander #expanded yt-attributed-string",
    "ytd-text-inline-expander #expanded"
  ];

  function watchMetadataRoot() {
    const seed = watchRoot() || document;
    return firstMatch([
      "ytd-watch-metadata #description",
      "ytd-watch-metadata",
      "#above-the-fold"
    ], seed);
  }

  function descriptionSearchRoot() {
    return watchRoot() || document.documentElement || document;
  }

  function verbatimDescriptionText(node) {
    if (!node) return "";
    return String(node.textContent || "").replace(/\r\n/g, "\n");
  }

  function descriptionNodeHasProse(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.getAttribute("is-empty") === "true") return false;
    const text = verbatimDescriptionText(node).trim();
    if (text.length < 2) return false;
    if (node.closest && node.closest("#info-container, #view-count, #date-text, ytd-video-view-count-renderer")) {
      return false;
    }
    if (/^[\d.,]+\s*views?\b/i.test(text) && text.length < 96 && text.indexOf("\n") === -1) return false;
    return true;
  }

  function longestDescriptionAttributed(seed) {
    let best = null;
    let bestLen = 0;
    const consider = (node) => {
      if (!descriptionNodeHasProse(node)) return;
      const len = verbatimDescriptionText(node).trim().length;
      if (len > bestLen) {
        best = node;
        bestLen = len;
      }
    };
    if (dom && dom.gatherShadowScopes) {
      const scopes = dom.gatherShadowScopes(seed, null, 72);
      for (let i = 0; i < scopes.length; i += 1) {
        let list;
        try {
          list = scopes[i].querySelectorAll("yt-attributed-string");
        } catch (_error) {
          continue;
        }
        for (let j = 0; j < list.length; j += 1) consider(list[j]);
      }
    } else if (seed && seed.querySelectorAll) {
      seed.querySelectorAll("yt-attributed-string").forEach(consider);
    }
    return best;
  }

  function findWatchDescriptionProseNode() {
    const seed = descriptionSearchRoot();
    for (let i = 0; i < INFO_DESCRIPTION_SELECTORS.length; i += 1) {
      const node = deepFind(seed, INFO_DESCRIPTION_SELECTORS[i]);
      if (descriptionNodeHasProse(node)) return node;
    }
    const metadata = watchMetadataRoot();
    if (metadata) {
      const expanded = deepFind(
        metadata,
        "#description-inline-expander #expanded, ytd-text-inline-expander #expanded"
      );
      if (descriptionNodeHasProse(expanded)) return expanded;
      const fromDesc = deepFind(metadata, "#description-inner, #description");
      const attributed = longestDescriptionAttributed(fromDesc || metadata);
      if (attributed) return attributed;
    }
    return longestDescriptionAttributed(seed);
  }

  function infoDescriptionDomText() {
    return verbatimDescriptionText(findWatchDescriptionProseNode()).trim();
  }

  function watchDescriptionSettledEmpty() {
    const metadata = watchMetadataRoot();
    if (!metadata) return false;
    const expander = deepFind(metadata, "#description-inline-expander, ytd-text-inline-expander");
    if (!expander) return false;
    const expanded = deepFind(expander, "#expanded");
    if (!expanded) return false;
    const snippet = deepFind(expander, "#snippet, #snippet-text");
    const expandedText = verbatimDescriptionText(expanded).trim();
    const snippetText = verbatimDescriptionText(snippet).trim();
    return !expandedText && !snippetText;
  }

  function infoDescriptionStatus(videoKey) {
    if (watchDescriptionSettledEmpty()) {
      return "This video has no description from the uploader.";
    }
    return videoKey
      ? "Loading the uploader description from YouTube…"
      : "Description will appear when this video finishes loading.";
  }

  let infoDescriptionObserver = null;
  let infoDescriptionObserveVideo = "";
  let infoDescriptionRetryRaf = 0;

  function disconnectInfoDescriptionObserver() {
    if (infoDescriptionObserver) {
      infoDescriptionObserver.disconnect();
      infoDescriptionObserver = null;
    }
    if (infoDescriptionRetryRaf) {
      cancelAnimationFrame(infoDescriptionRetryRaf);
      infoDescriptionRetryRaf = 0;
    }
    infoDescriptionObserveVideo = "";
  }

  function repaintInfoPanelIfDescriptionReady(videoKey) {
    const text = infoDescriptionDomText();
    const settled = watchDescriptionSettledEmpty();
    if (!text && !settled) return false;
    const rail = document.querySelector("#tabyt-rail");
    if (!rail || activeTab !== "info") return false;
    const currentKey = metaForCurrentVideo().videoId || videoId() || "";
    if (currentKey && videoKey && currentKey !== videoKey) return false;
    const panel = rail.querySelector('[data-panel="info"]');
    if (!panel || !panel.isConnected) return false;
    disconnectInfoDescriptionObserver();
    renderInfoPanel(panel, null, null);
    return true;
  }

  function scheduleInfoDescriptionProbe(videoKey) {
    if (infoDescriptionRetryRaf) return;
    infoDescriptionRetryRaf = requestAnimationFrame(() => {
      infoDescriptionRetryRaf = 0;
      if (infoDescriptionObserveVideo !== videoKey) return;
      repaintInfoPanelIfDescriptionReady(videoKey);
    });
  }

  function ensureInfoDescriptionObserver(videoKey, info) {
    if (!info || !videoKey) return;
    if (repaintInfoPanelIfDescriptionReady(videoKey)) return;
    const observeRoot = descriptionSearchRoot();
    if (infoDescriptionObserveVideo === videoKey && infoDescriptionObserver) {
      scheduleInfoDescriptionProbe(videoKey);
      return;
    }
    disconnectInfoDescriptionObserver();
    infoDescriptionObserveVideo = videoKey;
    infoDescriptionObserver = new MutationObserver(() => {
      scheduleInfoDescriptionProbe(videoKey);
    });
    infoDescriptionObserver.observe(observeRoot, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "is-empty", "is-expanded", "detailed"]
    });
    scheduleInfoDescriptionProbe(videoKey);
  }

  function renderInfoDescriptionPlaceholder(stack, message) {
    const block = infoBlock("Description");
    const note = document.createElement("p");
    note.className = "tabyt-empty";
    note.textContent = message;
    block.appendChild(note);
    stack.appendChild(block);
  }

  function pickMetaText(node) {
    if (!node) return "";
    const simple = deepFind(node, "#simple-formatted-string, .ytd-video-view-count-renderer span");
    const fromSimple = nodeText(simple);
    if (fromSimple && fromSimple.length < 48) return fromSimple;
    const raw = nodeText(node);
    /*
     * YouTube often nests a short count inside the long one; textContent merges
     * them into one string like "1,096,026 views1M views".
     */
    const split = raw.match(/^([\d.,]+\s*views?)(?:\s*[\d.,]+\s*[KMB]?\s*views?)?$/i);
    if (split) return split[1].replace(/\s+/g, " ").trim();
    const viewsOnce = raw.match(/[\d.,]+\s*views?/i);
    return viewsOnce ? viewsOnce[0].replace(/\s+/g, " ").trim() : raw.slice(0, 48);
  }

  function readDomViewCount() {
    const node = firstMatch([
      "ytd-watch-metadata #info ytd-video-view-count-renderer",
      "#info-container ytd-video-view-count-renderer",
      "ytd-watch-metadata ytd-video-view-count-renderer"
    ]);
    return pickMetaText(node);
  }

  function readDomPublishedAt() {
    return nodeText(firstMatch([
      "ytd-watch-metadata #info yt-formatted-string#date",
      "#info-container yt-formatted-string#date",
      "ytd-watch-metadata #date"
    ]));
  }

  function normalizeHubViews(metaViews, domViews) {
    const raw = ((metaViews || "").trim() || (domViews || "").trim());
    if (!raw) return "";
    const once = raw.match(/^([\d.,]+\s*views?)/i);
    return once ? once[1].replace(/\s+/g, " ").trim() : raw.slice(0, 48);
  }

  const INFO_TRANSCRIPT_COLLAPSE_CHARS = 480;
  let transcriptTicket = 0;
  let transcriptCache = { videoId: "", url: "", text: "" };

  function parseCaptionVtt(body) {
    const lines = String(body || "").split(/\r?\n/);
    const chunks = [];
    lines.forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed === "WEBVTT") return;
      if (/^\d+$/.test(trimmed)) return;
      if (trimmed.indexOf("-->") !== -1) return;
      if (/^NOTE\b/i.test(trimmed)) return;
      if (/^STYLE\b/i.test(trimmed)) return;
      chunks.push(trimmed.replace(/<[^>]+>/g, ""));
    });
    return chunks.join(" ").replace(/\s+/g, " ").trim();
  }

  async function fetchTranscriptText(url) {
    if (!url || !core.extensionAlive(api) || !api.runtime.sendMessage) return "";
    try {
      const reply = await api.runtime.sendMessage({ type: "CAPTION_VTT", url: url });
      if (reply && reply.ok && typeof reply.body === "string") return parseCaptionVtt(reply.body);
    } catch (_error) {
      /* Service worker asleep or context invalidated. */
    }
    return "";
  }

  /*
   * v1.0.83 parked nodes under the Info panel — restore them on teardown so the
   * watch page can recover without a full reload.
   */
  function releaseInfoNativeMounts(info) {
    const rows = info && info.__nativeMounts;
    if (!Array.isArray(rows)) return;
    rows.forEach((row) => {
      if (row && row.mount) unslot(row.mount, row.key);
    });
    info.__nativeMounts = [];
  }

  function resolveCaptionUrl(meta) {
    const direct = meta && meta.captionUrl ? meta.captionUrl.trim() : "";
    if (direct) return direct;
    return readPageMeta().captionUrl;
  }

  function renderTranscriptSection(stack, info, meta, videoKey) {
    const captionUrl = resolveCaptionUrl(meta);
    const block = infoBlock("Transcript");
    stack.appendChild(block);
    if (!captionUrl) {
      const note = document.createElement("p");
      note.className = "tabyt-empty";
      note.textContent = "Transcript will appear when captions are available for this video.";
      block.appendChild(note);
      return;
    }
    const body = document.createElement("div");
    body.className = "tabyt-info-body tabyt-info-transcript";
    body.textContent = "Loading transcript…";
    block.appendChild(body);

    const mine = ++transcriptTicket;
    const cached = transcriptCache.videoId === videoKey && transcriptCache.url === captionUrl && transcriptCache.text;
    const paint = (text) => {
      if (mine !== transcriptTicket || !info.isConnected || !body.isConnected) return;
      if (!text) {
        body.textContent = "";
        const note = document.createElement("p");
        note.className = "tabyt-empty";
        note.textContent = "Transcript is not available for this video.";
        body.appendChild(note);
        return;
      }
      body.textContent = "";
      const prose = document.createElement("p");
      prose.className = "tabyt-transcript-prose";
      prose.textContent = text;
      body.appendChild(prose);
      const needsToggle = text.length > INFO_TRANSCRIPT_COLLAPSE_CHARS;
      const expanded = !needsToggle || Boolean(info.__transcriptExpanded);
      body.classList.toggle("is-expanded", expanded);
      body.classList.toggle("is-collapsed", needsToggle && !expanded);
      if (needsToggle) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "tabyt-info-more";
        more.textContent = expanded ? "Show less" : "Show more";
        more.setAttribute("aria-expanded", expanded ? "true" : "false");
        more.addEventListener("click", () => {
          info.__transcriptExpanded = !info.__transcriptExpanded;
          const open = Boolean(info.__transcriptExpanded);
          body.classList.toggle("is-expanded", open);
          body.classList.toggle("is-collapsed", !open);
          more.textContent = open ? "Show less" : "Show more";
          more.setAttribute("aria-expanded", open ? "true" : "false");
        });
        block.appendChild(more);
      }
    };

    if (cached) {
      paint(cached);
      return;
    }
    fetchTranscriptText(captionUrl).then((text) => {
      if (text) {
        transcriptCache = { videoId: videoKey, url: captionUrl, text: text };
      }
      paint(text);
    });
  }

  function renderInfoDescription(stack, meta, chapters, info, videoKey) {
    const block = infoBlock("Description");
    stack.appendChild(block);
    const descText = infoDescriptionDomText();
    if (descText && appendInfoDescriptionBody(block, descText, chapters, info)) {
      disconnectInfoDescriptionObserver();
      return;
    }
    const note = document.createElement("p");
    note.className = "tabyt-empty";
    note.textContent = infoDescriptionStatus(videoKey);
    block.appendChild(note);
    if (!watchDescriptionSettledEmpty()) {
      ensureInfoDescriptionObserver(videoKey, info);
    } else {
      disconnectInfoDescriptionObserver();
    }
  }

  function descriptionNeedsToggle(text) {
    const prose = String(text || "").trim();
    return prose.length > INFO_DESC_COLLAPSE_CHARS || (prose.match(/\n/g) || []).length >= 6;
  }

  function linkChip(href) {
    const link = document.createElement("a");
    link.className = "tabyt-info-link";
    link.href = href;
    link.rel = "noreferrer noopener";
    let label = href;
    try {
      const parsed = new URL(href);
      const host = parsed.hostname.replace(/^www\./i, "");
      const slug = parsed.pathname.split("/").filter(Boolean).pop() || "";
      if (/instagram/i.test(host)) label = "Instagram";
      else if (/tiktok/i.test(host)) label = "TikTok";
      else if (/discord/i.test(host)) label = "Discord";
      else if (/spotify/i.test(host)) label = "Spotify";
      else if (/twitter|x\.com/i.test(host)) label = "X";
      else if (/youtu/i.test(host)) label = "YouTube";
      else label = host;
      if (slug && slug.length <= 24) label = label + " · " + slug.replace(/^@/, "@");
    } catch (_error) { /* keep the raw href */ }
    link.textContent = label;
    return link;
  }

  function appendRichText(parent, text) {
    const block = document.createElement("div");
    block.className = "tabyt-desc-text";
    const pattern = /https?:\/\/[^\s<>"]+|(?:\d{1,2}:)?\d{1,2}:\d{2}/g;
    let last = 0;
    let match = pattern.exec(text);
    while (match) {
      if (match.index > last) {
        block.appendChild(document.createTextNode(text.slice(last, match.index)));
      }
      const token = match[0];
      if (token.charAt(0) === "h") {
        const href = token.replace(/[),.;]+$/, "");
        block.appendChild(linkChip(href));
        if (href.length < token.length) block.appendChild(document.createTextNode(token.slice(href.length)));
      } else {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "tabyt-timestamp";
        button.textContent = token;
        button.setAttribute("data-seconds", String(parseStamp(token)));
        block.appendChild(button);
      }
      last = match.index + token.length;
      match = pattern.exec(text);
    }
    if (last < text.length) block.appendChild(document.createTextNode(text.slice(last)));
    parent.appendChild(block);
  }

  function bindInfoMoreToggle(body, button, info) {
    button.addEventListener("click", () => {
      info.__descExpanded = !info.__descExpanded;
      const expanded = Boolean(info.__descExpanded);
      body.classList.toggle("is-expanded", expanded);
      body.classList.toggle("is-collapsed", !expanded);
      button.textContent = expanded ? "Show less" : "Show more";
      button.setAttribute("aria-expanded", expanded ? "true" : "false");
    });
  }

  function appendInfoDescriptionBody(block, text, chapters, info) {
    const prose = proseWithoutChapterDump(text, chapters);
    if (!prose) return false;
    const body = document.createElement("div");
    body.className = "tabyt-info-body tabyt-info-details-desc";
    appendRichText(body, prose);
    const needsToggle = descriptionNeedsToggle(prose);
    const expanded = !needsToggle || Boolean(info.__descExpanded);
    body.classList.toggle("is-expanded", expanded);
    body.classList.toggle("is-collapsed", needsToggle && !expanded);
    block.appendChild(body);
    if (needsToggle) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "tabyt-info-more";
      more.textContent = expanded ? "Show less" : "Show more";
      more.setAttribute("aria-expanded", expanded ? "true" : "false");
      bindInfoMoreToggle(body, more, info);
      block.appendChild(more);
    }
    return true;
  }

  /*
   * Info tab: stats, SponsorBlock, chapters, transcript (read via captions),
   * description (read from watch-metadata DOM). YouTube nodes stay in #primary.
   */
  function renderInfoStats(parent) {
    const views = normalizeHubViews("", readDomViewCount());
    const date = readDomPublishedAt().trim();
    if (!views && !date) return;
    const stats = document.createElement("div");
    stats.className = "tabyt-info-stats";
    if (views) {
      const line = document.createElement("p");
      line.className = "tabyt-info-views";
      line.textContent = views;
      stats.appendChild(line);
    }
    if (date) {
      const line = document.createElement("p");
      line.className = "tabyt-info-date";
      line.textContent = date;
      stats.appendChild(line);
    }
    parent.appendChild(stats);
  }

  function renderInfoPanel(info, _titleNode, _descNode) {
    if (!info) return;
    const meta = metaForCurrentVideo();
    const videoKey = meta.videoId || videoId() || "";
    const descText = infoDescriptionDomText();
    const domViews = readDomViewCount();
    const domDate = readDomPublishedAt();
    const skipKey = readSkips().segments.map((segment) => segment.category + segment.start).join("|");
    const chapterKey = meta.chapters.map((chapter) => chapter.seconds).join(",");
    const captionUrl = resolveCaptionUrl(meta);
    const key = videoKey + "::" + domViews + "::" + domDate + "::" + skipKey + "::" +
      descText.length + ":" + descText.slice(0, 160) + "::" + chapterKey + "::" + captionUrl;
    if (info.__infoKey === key && info.querySelector(".tabyt-info-hub")) {
      paintSkipMarks();
      return;
    }
    if (info.__infoVideoKey !== videoKey) {
      disconnectInfoDescriptionObserver();
      info.__infoVideoKey = videoKey;
      info.__descExpanded = false;
      info.__transcriptExpanded = false;
      transcriptTicket += 1;
    }
    releaseInfoNativeMounts(info);
    info.__infoKey = key;
    info.textContent = "";

    const view = document.createElement("article");
    view.className = "tabyt-info-hub";
    renderInfoStats(view);

    const stack = document.createElement("div");
    stack.className = "tabyt-info-stack";
    renderSkipList(stack, info);
    if (meta.chapters.length) {
      const chapters = infoBlock("Chapters");
      renderChapterRows(chapters, meta.chapters);
      stack.appendChild(chapters);
    }
    renderTranscriptSection(stack, info, meta, videoKey);
    renderInfoDescription(stack, meta, meta.chapters, info, videoKey);
    view.appendChild(stack);
    info.appendChild(view);
    paintSkipMarks();
  }

  function readSkips() {
    const raw = document.documentElement && document.documentElement.getAttribute("data-tabyt-skips");
    if (!raw) return { videoId: "", segments: [] };
    try {
      const parsed = JSON.parse(raw);
      const segments = [];
      (Array.isArray(parsed.segments) ? parsed.segments : []).forEach((segment) => {
        const start = Number(segment && segment.start);
        const end = Number(segment && segment.end);
        const label = segment && typeof segment.label === "string" ? segment.label.slice(0, 80) : "";
        const category = segment && typeof segment.category === "string" ? segment.category.slice(0, 40) : "sponsor";
        const note = segment && typeof segment.note === "string" ? segment.note.slice(0, 180) : "";
        if (!label || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
        segments.push({ category, label, start, end, note });
      });
      return {
        videoId: parsed && typeof parsed.videoId === "string" ? parsed.videoId : "",
        segments
      };
    } catch (_error) {
      return { videoId: "", segments: [] };
    }
  }

  function skipsForCurrentVideo() {
    const data = readSkips();
    const id = videoId();
    if (!settings.layoutSkips || (data.videoId && id && data.videoId !== id)) {
      return { videoId: "", segments: [] };
    }
    return data;
  }

  function renderSkipList(stack, info) {
    if (!stack) return;
    const data = skipsForCurrentVideo();
    const existing = stack.querySelector(":scope > .tabyt-skips");
    if (!data.segments.length) {
      if (existing) existing.remove();
      return;
    }
    const key = data.segments.map((segment) => segment.category + segment.start + segment.end).join("|");
    if (existing && existing.getAttribute("data-key") === key) return;
    if (existing) existing.remove();

    const block = infoBlock("Skip segments");
    block.classList.add("tabyt-skips");
    block.setAttribute("data-key", key);
    const credit = document.createElement("p");
    credit.className = "tabyt-skips-credit";
    credit.appendChild(document.createTextNode("Ranges from "));
    const link = document.createElement("a");
    link.href = "https://sponsor.ajay.app";
    link.textContent = "SponsorBlock";
    link.rel = "noreferrer noopener";
    credit.appendChild(link);
    block.appendChild(credit);

    const list = document.createElement("div");
    list.className = "tabyt-skip-list";
    data.segments.forEach((segment) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tabyt-skip";
      button.setAttribute("data-category", segment.category);
      button.setAttribute("data-seconds", String(segment.start));
      const time = document.createElement("span");
      time.className = "tabyt-skip-time";
      time.textContent = formatStamp(segment.start) + " – " + formatStamp(segment.end);
      const label = document.createElement("span");
      label.className = "tabyt-skip-label";
      const category = segment.label || segment.category;
      label.textContent = segment.note ? category + " · " + segment.note : category;
      button.append(time, label);
      list.appendChild(button);
    });
    block.appendChild(list);
    stack.insertBefore(block, stack.firstChild);
  }

  function progressBarTargets() {
    const bars = [];
    const seen = new Set();
    const add = (bar) => {
      if (bar && !seen.has(bar)) {
        seen.add(bar);
        bars.push(bar);
      }
    };
    document.querySelectorAll(".tabyt-pc-progress").forEach(add);
    ["#movie_player", "ytd-player", "#player"].forEach((selector) => {
      const root = document.querySelector(selector);
      if (!root) return;
      if (dom && dom.queryDeep) add(dom.queryDeep(root, ".ytp-progress-bar"));
      else add(root.querySelector(".ytp-progress-bar"));
    });
    return bars;
  }

  function paintSkipMarks() {
    if (!settings.layoutSkips) return;
    const data = skipsForCurrentVideo();
    const video = document.querySelector("video.html5-main-video") || document.querySelector("#movie_player video");
    const fromVideo = video && Number.isFinite(video.duration) ? video.duration : 0;
    const fromSegments = data.segments.reduce((max, segment) => Math.max(max, segment.end), 0);
    const duration = fromVideo || fromSegments;
    progressBarTargets().forEach((bar) => {
      let layer = bar.querySelector(":scope > .tabyt-skip-marks");
      if (!data.segments.length || duration <= 0) {
        if (layer) layer.remove();
        return;
      }
      if (!layer) {
        layer = document.createElement("div");
        layer.className = "tabyt-skip-marks";
        bar.appendChild(layer);
      }
      const key = data.segments.map((segment) => segment.start + ":" + segment.end).join("|") + "@" + Math.round(duration);
      if (layer.getAttribute("data-key") === key) return;
      layer.setAttribute("data-key", key);
      layer.textContent = "";
      data.segments.forEach((segment) => {
        const mark = document.createElement("span");
        mark.className = "tabyt-skip-mark";
        mark.setAttribute("data-category", segment.category);
        mark.style.left = Math.min(100, (segment.start / duration) * 100) + "%";
        mark.style.width = Math.max(0.4, ((segment.end - segment.start) / duration) * 100) + "%";
        layer.appendChild(mark);
      });
    });
    paintChapterMarks();
  }

  function paintChapterMarks() {
    const meta = metaForCurrentVideo();
    const chapters = meta.chapters || [];
    const video = document.querySelector("video.html5-main-video") || document.querySelector("#movie_player video");
    const fromVideo = video && Number.isFinite(video.duration) ? video.duration : 0;
    const fromChapters = chapters.reduce((max, chapter) => Math.max(max, Number(chapter.seconds) || 0), 0);
    const duration = fromVideo || fromChapters;
    document.querySelectorAll(".tabyt-pc-progress").forEach((bar) => {
      let layer = bar.querySelector(":scope > .tabyt-chapter-marks");
      if (!chapters.length || duration <= 0) {
        if (layer) layer.remove();
        return;
      }
      if (!layer) {
        layer = document.createElement("div");
        layer.className = "tabyt-chapter-marks";
        bar.appendChild(layer);
      }
      const key = chapters.map((chapter) => chapter.seconds).join(",") + "@" + Math.round(duration);
      if (layer.getAttribute("data-key") === key) return;
      layer.setAttribute("data-key", key);
      layer.textContent = "";
      chapters.forEach((chapter) => {
        const seconds = Number(chapter.seconds);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > duration) return;
        const tick = document.createElement("span");
        tick.className = "tabyt-chapter-mark";
        tick.title = chapter.title || "";
        tick.style.left = Math.min(100, (seconds / duration) * 100) + "%";
        layer.appendChild(tick);
      });
    });
  }

  function seekVideo(seconds) {
    const time = Number(seconds);
    if (!Number.isFinite(time) || time < 0) return;
    const video = document.querySelector("video.html5-main-video") ||
      document.querySelector("#movie_player video");
    if (!video) return;
    try { video.currentTime = time; } catch (_error) { /* The media element may not be ready. */ }
  }

  function makeTab(name, label, selected) {
    const button = document.createElement("button");
    button.className = "tabyt-tab";
    button.type = "button";
    button.setAttribute("role", "tab");
    button.setAttribute("data-tab", name);
    button.setAttribute("aria-selected", selected ? "true" : "false");
    button.textContent = label;
    return button;
  }

  function makePanel(name, active) {
    const panel = document.createElement("div");
    panel.className = active ? "tabyt-panel is-active" : "tabyt-panel";
    panel.setAttribute("data-panel", name);
    return panel;
  }

  function buildRail() {
    const rail = document.createElement("section");
    rail.id = "tabyt-rail";
    rail.setAttribute("aria-label", "Video details");

    const tabbar = document.createElement("div");
    tabbar.className = "tabyt-tabbar";
    tabbar.setAttribute("role", "tablist");
    tabbar.setAttribute("aria-label", "Video details");
    tabbar.appendChild(makeTab("info", "Info", true));
    tabbar.appendChild(makeTab("comments", "Comments", false));
    tabbar.appendChild(makeTab("live", "Live", false));
    tabbar.appendChild(makeTab("other", "Other", false));
    const indicator = document.createElement("span");
    indicator.className = "tabyt-tab-indicator";
    indicator.setAttribute("aria-hidden", "true");
    tabbar.appendChild(indicator);
    tabbar.appendChild(makeTab("related", "Related", false));

    const panels = document.createElement("div");
    panels.className = "tabyt-panels";
    panels.appendChild(makePanel("info", true));
    panels.appendChild(makePanel("comments", false));
    panels.appendChild(makePanel("live", false));
    panels.appendChild(makePanel("other", false));
    panels.appendChild(makePanel("related", false));

    rail.appendChild(tabbar);
    rail.appendChild(panels);
    rail.addEventListener("click", (event) => {
      const chapter = event.target.closest("[data-seconds]");
      if (chapter && rail.contains(chapter)) {
        event.preventDefault();
        seekVideo(chapter.getAttribute("data-seconds"));
        return;
      }
      const related = event.target.closest(".tabyt-related-item");
      if (related) {
        event.preventDefault();
        openRelated(related);
        return;
      }
      const button = event.target.closest(".tabyt-tab");
      if (!button || button.hidden) return;
      showTab(button.getAttribute("data-tab"));
    });
    tabbar.addEventListener("keydown", onTabKey);
    return rail;
  }

  function ensureRail(host) {
    let rail = document.getElementById("tabyt-rail");
    if (!rail) rail = buildRail();
    if (rail.parentElement !== host) host.insertBefore(rail, host.firstChild);
    return rail;
  }

  function activePanel(rail) {
    return rail ? rail.querySelector(".tabyt-panel.is-active") : null;
  }

  function showTab(name, focus) {
    const rail = document.getElementById("tabyt-rail");
    if (!rail) return;
    const buttons = Array.from(rail.querySelectorAll(".tabyt-tab"));
    const visible = buttons.filter((button) => !button.hidden);
    const match = visible.find((button) => button.getAttribute("data-tab") === name) || visible[0];
    if (!match) return;

    activeTab = match.getAttribute("data-tab");
    renderPanel(rail, activeTab, true);

    const before = activePanel(rail);
    if (before) panelScroll.set(before.getAttribute("data-panel"), panelScrollTop(before));

    buttons.forEach((button) => {
      const on = button === match;
      button.setAttribute("aria-selected", on ? "true" : "false");
      button.tabIndex = on ? 0 : -1;
    });
    rail.querySelectorAll(".tabyt-panel").forEach((panel) => {
      const on = panel.getAttribute("data-panel") === activeTab;
      panel.classList.toggle("is-active", on);
      if (on) panel.removeAttribute("aria-hidden");
      else panel.setAttribute("aria-hidden", "true");
    });

    const after = rail.querySelector('.tabyt-panel[data-panel="' + activeTab + '"]');
    if (after) setPanelScrollTop(after, panelScroll.get(activeTab) || 0);
    placeTabIndicator(rail, match);
    if (focus) match.focus();
    tagCreatorComments(rail);
    syncCommentDockTimer();
  }

  function placeTabIndicator(rail, button) {
    const bar = rail.querySelector(".tabyt-tabbar");
    const indicator = bar && bar.querySelector(".tabyt-tab-indicator");
    if (!bar || !indicator || !button) return;
    const barRect = bar.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const inset = Math.min(28, Math.max(14, Math.round(rect.width * 0.22)));
    const width = Math.max(20, rect.width - inset * 2);
    indicator.style.width = width + "px";
    indicator.style.transform = "translateX(" + Math.round(rect.left - barRect.left + inset) + "px)";
  }

  function onTabKey(event) {
    const rail = document.getElementById("tabyt-rail");
    if (!rail) return;
    const buttons = Array.from(rail.querySelectorAll(".tabyt-tab")).filter((button) => !button.hidden);
    if (!buttons.length) return;
    const index = buttons.findIndex((button) => button.getAttribute("data-tab") === activeTab);
    const last = buttons.length - 1;
    let next = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % buttons.length;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = index < 0 ? last : (index - 1 + buttons.length) % buttons.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = last;
    if (next < 0) return;
    event.preventDefault();
    showTab(buttons[next].getAttribute("data-tab"), true);
  }

  function resetScroll() {
    panelScroll.clear();
    const root = watchRoot();
    const primary = root && root.querySelector("#primary");
    if (primary) primary.scrollTop = 0;
    document.querySelectorAll(".tabyt-panel").forEach((panel) => {
      setPanelScrollTop(panel, 0);
    });
  }

  function setTabVisible(rail, name, visible) {
    const button = rail.querySelector('.tabyt-tab[data-tab="' + name + '"]');
    if (button) button.hidden = !visible;
  }

  function emptyNote(container, text) {
    let note = container.querySelector(":scope > .tabyt-empty");
    if (!text) {
      if (note) note.remove();
      return;
    }
    if (!note) {
      note = document.createElement("p");
      note.className = "tabyt-empty";
      container.appendChild(note);
    }
    note.textContent = text;
  }

  function normalizeChannelLabel(name) {
    return String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function channelPathFromHref(href) {
    if (!href) return "";
    try {
      const url = new URL(href, location.origin);
      const path = url.pathname.replace(/\/+$/, "");
      if (/^\/(@|channel\/|c\/|user\/)/.test(path)) return path.toLowerCase();
    } catch (_error) { /* ignore */ }
    return "";
  }

  function currentWatchChannel() {
    const link = firstMatch([
      "ytd-watch-metadata ytd-video-owner-renderer a",
      "ytd-watch-metadata ytd-channel-name a",
      "#owner ytd-channel-name a",
      "ytd-channel-name a"
    ]);
    let name = link ? link.textContent.replace(/\s+/g, " ").trim() : "";
    if (!name) {
      const node = firstMatch(["ytd-watch-metadata ytd-channel-name", "#owner ytd-channel-name"]);
      name = node ? node.textContent.replace(/\s+/g, " ").trim() : "";
    }
    const path = link ? channelPathFromHref(link.getAttribute("href") || link.href) : "";
    return { name: name.slice(0, 120), path, norm: normalizeChannelLabel(name) };
  }

  function relatedSectionTitle(node) {
    if (!node || typeof node.closest !== "function") return "";
    const section = node.closest("ytd-item-section-renderer, ytd-shelf-renderer, ytd-horizontal-card-list-renderer");
    if (!section) return "";
    const titleNode = section.querySelector("#title, #title-text, h2, yt-formatted-string#title");
    return titleNode ? titleNode.textContent.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  }

  function sectionSuggestsSameChannel(sectionTitle, channelName) {
    const title = normalizeChannelLabel(sectionTitle);
    const channel = normalizeChannelLabel(channelName);
    if (!title || !channel) return false;
    if (title.indexOf(channel) !== -1 && (title.indexOf("from") !== -1 || title.indexOf("more") !== -1)) {
      return true;
    }
    return title.indexOf("more from") !== -1 || title.indexOf("from this channel") !== -1;
  }

  function readRelatedCard(anchor, currentId, seen, sectionTag) {
    let id = "";
    let href = "";
    try {
      const url = new URL(anchor.href, location.origin);
      if (url.pathname.indexOf("/shorts/") === 0) {
        id = url.pathname.split("/")[2] || "";
        href = url.origin + url.pathname;
      } else {
        id = url.searchParams.get("v") || "";
        href = url.origin + "/watch?v=" + encodeURIComponent(id);
      }
    } catch (_error) {
      return null;
    }
    if (!id || id === currentId || seen.has(id)) return null;
    const card = anchor.closest(
      "ytd-compact-video-renderer, ytd-video-renderer, ytd-rich-item-renderer, yt-lockup-view-model"
    ) || anchor;
    const titleNode = card.querySelector("#video-title, h3, .yt-lockup-metadata-view-model__title");
    const label = (anchor.getAttribute("title") || anchor.getAttribute("aria-label") ||
      (titleNode && titleNode.textContent) || "").replace(/\s+/g, " ").trim();
    const title = label.split(" by ")[0].trim();
    if (title.length < 2) return null;
    const channelAnchor = card.querySelector(
      'a[href*="/@"], a[href*="/channel/"], a[href*="/c/"], a[href*="/user/"], #channel-name a, ytd-channel-name a'
    );
    const channelNode = channelAnchor || card.querySelector(
      "#channel-name, ytd-channel-name, .yt-content-metadata-view-model__metadata-text"
    );
    const channel = channelNode ? channelNode.textContent.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    const channelPath = channelAnchor ? channelPathFromHref(channelAnchor.getAttribute("href") || channelAnchor.href) : "";
    seen.add(id);
    return {
      id,
      href,
      title: title.slice(0, 140),
      channel,
      channelNorm: normalizeChannelLabel(channel),
      channelPath,
      sectionTag: sectionTag || relatedSectionTitle(anchor),
      thumb: "https://i.ytimg.com/vi/" + encodeURIComponent(id) + "/mqdefault.jpg"
    };
  }

  function collectRelatedCandidates(currentId) {
    const scopes = [];
    const seenScope = new Set();
    const pushScope = (node) => {
      if (!node || seenScope.has(node)) return;
      seenScope.add(node);
      scopes.push(node);
    };
    document.querySelectorAll("#related, ytd-watch-next-secondary-results-renderer, #secondary").forEach(pushScope);
    const fallback = firstMatch(["#related", "ytd-watch-next-secondary-results-renderer", "#secondary"]);
    if (fallback) pushScope(fallback);
    const items = [];
    const seen = new Set();
    scopes.forEach((source) => {
      source.querySelectorAll("ytd-item-section-renderer, ytd-shelf-renderer").forEach((section) => {
        const titleNode = section.querySelector("#title, #title-text, h2, yt-formatted-string#title");
        const sectionTag = titleNode ? titleNode.textContent.replace(/\s+/g, " ").trim() : "";
        section.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]').forEach((anchor) => {
          const item = readRelatedCard(anchor, currentId, seen, sectionTag);
          if (item) items.push(item);
        });
      });
      source.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]').forEach((anchor) => {
        const item = readRelatedCard(anchor, currentId, seen, relatedSectionTitle(anchor));
        if (item) items.push(item);
      });
    });
    return items.slice(0, 80);
  }

  function relatedItemSameChannel(item, current) {
    if (!item || !current) return false;
    if (item.sectionTag && sectionSuggestsSameChannel(item.sectionTag, current.name)) return true;
    if (current.path && item.channelPath && current.path === item.channelPath) return true;
    if (current.norm && item.channelNorm && current.norm === item.channelNorm) return true;
    return false;
  }

  function partitionRelatedItems(items, current) {
    const same = [];
    const similar = [];
    const seenSame = new Set();
    const seenSimilar = new Set();
    items.forEach((item) => {
      if (relatedItemSameChannel(item, current)) {
        if (seenSame.has(item.id)) return;
        seenSame.add(item.id);
        same.push(item);
      } else {
        if (seenSimilar.has(item.id)) return;
        seenSimilar.add(item.id);
        similar.push(item);
      }
    });
    return {
      channel: current,
      same: same.slice(0, 18),
      similar: similar.slice(0, 24)
    };
  }

  function relatedSections(currentId) {
    return partitionRelatedItems(collectRelatedCandidates(currentId), currentWatchChannel());
  }

  /*
   * Our related cards are injected anchors, so a plain click would reload the
   * page. Find the matching anchor YouTube rendered and click that one: its
   * router keeps window and player state, which is what makes this feel like
   * an SPA. Only fall back to a normal navigation when no native anchor exists.
   */
  function nativeRelatedAnchor(id, href) {
    if (!id) return null;
    const shorts = href.indexOf("/shorts/") !== -1;
    const needle = shorts ? "/shorts/" + id : "v=" + id;
    const scopes = ["#related", "ytd-watch-next-secondary-results-renderer", "ytd-watch-flexy", "ytd-app"];
    for (let i = 0; i < scopes.length; i += 1) {
      const scope = document.querySelector(scopes[i]);
      if (!scope) continue;
      const anchors = scope.querySelectorAll('a[href*="' + needle + '"]');
      for (let j = 0; j < anchors.length; j += 1) {
        const anchor = anchors[j];
        if (!anchor.isConnected || anchor.closest(".tabyt-related-list")) continue;
        try {
          const url = new URL(anchor.href, location.origin);
          if (shorts) {
            if (url.pathname.indexOf("/shorts/" + id) !== 0) continue;
          } else if ((url.searchParams.get("v") || "") !== id) {
            continue;
          }
        } catch (_error) {
          continue;
        }
        return anchor;
      }
    }
    return null;
  }

  function openRelated(link) {
    const href = link.getAttribute("href") || "";
    const id = link.getAttribute("data-video-id") || "";
    const anchor = nativeRelatedAnchor(id, href);
    if (anchor) {
      anchor.click();
      return;
    }
    if (href) location.assign(href);
  }

  function appendRelatedCard(list, item) {
    const link = document.createElement("a");
    link.className = "tabyt-related-item";
    link.href = item.href;
    link.setAttribute("data-video-id", item.id);
    const image = document.createElement("img");
    image.className = "tabyt-related-thumb";
    image.alt = "";
    image.src = item.thumb;
    const copy = document.createElement("span");
    copy.className = "tabyt-related-copy";
    const title = document.createElement("strong");
    title.textContent = item.title;
    copy.appendChild(title);
    if (item.channel) {
      const channel = document.createElement("span");
      channel.textContent = item.channel;
      copy.appendChild(channel);
    }
    link.appendChild(image);
    link.appendChild(copy);
    list.appendChild(link);
  }

  function appendRelatedSection(parent, heading, items) {
    if (!items.length) return;
    const section = document.createElement("section");
    section.className = "tabyt-related-section";
    const title = document.createElement("h3");
    title.className = "tabyt-related-heading";
    title.textContent = heading;
    section.appendChild(title);
    const list = document.createElement("div");
    list.className = "tabyt-related-section-list";
    items.forEach((item) => appendRelatedCard(list, item));
    section.appendChild(list);
    parent.appendChild(section);
  }

  function renderRelated(container, currentId) {
    const groups = relatedSections(currentId);
    const key = groups.channel.norm + "::" + groups.channel.path + "::same:" +
      groups.same.map((item) => item.id).join(",") + "::sim:" +
      groups.similar.map((item) => item.id).join(",");
    if (key === relatedKey && container.querySelector(".tabyt-related-list")) return;
    relatedKey = key;
    const list = document.createElement("div");
    list.className = "tabyt-related-list";
    const total = groups.same.length + groups.similar.length;
    if (!total) {
      const note = document.createElement("p");
      note.className = "tabyt-empty";
      note.textContent = "Related videos show up here once YouTube loads suggestions for this video.";
      list.appendChild(note);
    } else {
      const channelName = groups.channel.name || "this channel";
      appendRelatedSection(
        list,
        groups.channel.name ? "More from " + groups.channel.name : "From this channel",
        groups.same
      );
      appendRelatedSection(list, "Similar to " + channelName, groups.similar);
    }
    const previous = container.querySelector(":scope > .tabyt-related-list");
    if (previous) previous.replaceWith(list);
    else container.appendChild(list);
  }

  /*
   * YouTube pins the count inside a short header, so it paints over the first
   * comment. Split the tab into a fixed compose zone (count, sort, composer)
   * and a feed zone (everyone else's threads) that alone scrolls. Ambient mode
   * background-free so the glow shows through; non-ambient may still paint an
   * opaque compose fill in CSS to avoid scroll smear.
   */
  function dedupeCommentDock(dock) {
    if (!dock) return;
    ["#title", "#simple-box"].forEach((selector) => {
      const nodes = dock.querySelectorAll(":scope > " + selector);
      for (let i = nodes.length - 1; i > 0; i -= 1) nodes[i].remove();
    });
    const title = dock.querySelector(":scope > #title");
    const box = dock.querySelector(":scope > #simple-box");
    if (title && box && title.nextElementSibling !== box) dock.insertBefore(title, box);
  }

  let commentFeedScrolling = false;
  let commentFeedScrollTimer = 0;
  let authorScanTimer = 0;
  let commentDockWatcher = null;
  let commentDockWatchPanel = null;
  const COMMENT_DOCK_TICK_MS = 2500;

  function commentFeedZone(panel) {
    if (!panel) return null;
    return panel.querySelector(":scope > .tabyt-comment-feed-zone");
  }

  function panelScrollTop(panel) {
    if (!panel) return 0;
    const feed = commentFeedZone(panel);
    return feed ? feed.scrollTop : panel.scrollTop;
  }

  function setPanelScrollTop(panel, value) {
    if (!panel) return;
    const feed = commentFeedZone(panel);
    if (feed) feed.scrollTop = value;
    else panel.scrollTop = value;
  }

  function ensureCommentFeedScrollWatch() {
    const feed = document.querySelector("#tabyt-rail .tabyt-comment-feed-zone");
    if (!feed || feed.dataset.tabytScrollWatch === "1") return;
    feed.dataset.tabytScrollWatch = "1";
    feed.addEventListener(
      "scroll",
      () => {
        commentFeedScrolling = true;
        document.documentElement.classList.add("tabyt-feed-scrolling");
        if (window.TabYTAuthors && window.TabYTAuthors.setInteractionPaused) {
          window.TabYTAuthors.setInteractionPaused(true);
        }
        clearTimeout(commentFeedScrollTimer);
        clearTimeout(authorScanTimer);
        commentFeedScrollTimer = setTimeout(() => {
          commentFeedScrolling = false;
          document.documentElement.classList.remove("tabyt-feed-scrolling");
          if (window.TabYTAuthors && window.TabYTAuthors.setInteractionPaused) {
            window.TabYTAuthors.setInteractionPaused(false);
          }
          const panel = feed.closest('[data-panel="comments"]');
          if (panel) scheduleAuthorScan(panel);
        }, 280);
      },
      { passive: true }
    );
  }

  function scheduleAuthorScan(panel) {
    if (!panel || commentFeedScrolling) return;
    clearTimeout(authorScanTimer);
    authorScanTimer = setTimeout(() => {
      if (commentFeedScrolling || !window.TabYTAuthors) return;
      const commentsActive = panel.classList.contains("is-active") && !panel.classList.contains("tabyt-discussion-live");
      if (!commentsActive) return;
      window.TabYTAuthors.scan(panel);
      tagCreatorComments(panel);
    }, 320);
  }

  /*
   * mountCommentDock used to run every second even when the tree was already
   * correct, which reparented nodes and forced full layout on the feed.
   */
  function commentDockHealthy(panel) {
    if (!panel || !panel.classList.contains("tabyt-comments-panel")) return false;
    const compose = panel.querySelector(":scope > .tabyt-comment-compose-zone");
    const feed = panel.querySelector(":scope > .tabyt-comment-feed-zone");
    if (!compose || !feed || compose !== panel.firstElementChild) return false;
    if (feed.previousElementSibling !== compose) return false;
    const root = feed.querySelector(":scope > ytd-comments#comments, :scope > ytd-comments");
    const dock = compose.querySelector(":scope > .tabyt-comment-dock");
    if (!root || !dock) return false;
    const title = dock.querySelector(":scope > #title");
    const box = dock.querySelector(":scope > #simple-box");
    return Boolean(title && box);
  }

  function watchCommentDockAnchor(panel) {
    if (!panel) return;
    if (commentDockWatcher && commentDockWatchPanel === panel) return;
    if (commentDockWatcher) {
      commentDockWatcher.disconnect();
      commentDockWatcher = null;
      commentDockWatchPanel = null;
    }
    if (commentDockHealthy(panel)) return;
    commentDockWatchPanel = panel;
    commentDockWatcher = new MutationObserver(() => {
      if (commentFeedScrolling || panel.classList.contains("tabyt-discussion-live")) return;
      if (commentDockHealthy(panel)) {
        commentDockWatcher.disconnect();
        commentDockWatcher = null;
        commentDockWatchPanel = null;
        return;
      }
      mountCommentDock(panel);
    });
    commentDockWatcher.observe(panel, { childList: true, subtree: false });
  }

  function commentDockNode(panel) {
    return (
      panel.querySelector(":scope > .tabyt-comment-compose-zone > .tabyt-comment-dock") ||
      panel.querySelector(":scope > .tabyt-comment-dock")
    );
  }

  function mountCommentFeedZone(panel, root) {
    if (!panel || !root) return;
    let feed = panel.querySelector(":scope > .tabyt-comment-feed-zone");
    if (!feed) {
      feed = document.createElement("div");
      feed.className = "tabyt-comment-feed-zone";
      panel.appendChild(feed);
    }
    if (root.parentElement !== feed) feed.appendChild(root);
    if (feed.previousElementSibling !== panel.querySelector(":scope > .tabyt-comment-compose-zone")) {
      const compose = panel.querySelector(":scope > .tabyt-comment-compose-zone");
      if (compose) panel.insertBefore(compose, feed);
    }
  }

  function mountCommentDock(panel) {
    if (!panel) return;
    if (commentDockHealthy(panel)) {
      ensureCommentFeedScrollWatch();
      watchCommentDockAnchor(panel);
      return;
    }
    const root =
      panel.querySelector(":scope > .tabyt-comment-feed-zone > ytd-comments#comments") ||
      panel.querySelector("ytd-comments#comments");
    const header = root && root.querySelector("ytd-comments-header-renderer");
    if (!header) return;
    const box = header.querySelector(":scope > #simple-box");
    const title = header.querySelector(":scope > #title");
    panel.classList.add("tabyt-comments-panel");
    let compose = panel.querySelector(":scope > .tabyt-comment-compose-zone");
    if (!compose) {
      compose = document.createElement("div");
      compose.className = "tabyt-comment-compose-zone";
      panel.insertBefore(compose, panel.firstChild);
    }
    let dock = compose.querySelector(":scope > .tabyt-comment-dock");
    if (!dock) {
      dock = document.createElement("div");
      dock.className = "tabyt-comment-dock";
      compose.appendChild(dock);
    }
    if (compose.parentElement !== panel || compose !== panel.firstElementChild) {
      panel.insertBefore(compose, panel.firstChild);
    }
    if (title && title.parentElement !== dock) dock.appendChild(title);
    if (box && box.parentElement !== dock) dock.appendChild(box);
    dedupeCommentDock(dock);
    if (!dock.querySelector(":scope > #title") && !dock.querySelector(":scope > #simple-box")) return;
    mountCommentFeedZone(panel, root);
    ensureCommentFeedScrollWatch();
    watchCommentDockAnchor(panel);
    tagCreatorComments(panel);
  }

  function restoreCommentDock(panel) {
    if (!panel) return;
    panel.classList.remove("tabyt-comments-panel");
    const feed = panel.querySelector(":scope > .tabyt-comment-feed-zone");
    const root =
      (feed && feed.querySelector("ytd-comments#comments")) ||
      panel.querySelector("ytd-comments#comments");
    if (feed && root && root.parentElement === feed) panel.appendChild(root);
    const dock = commentDockNode(panel);
    if (!dock) {
      feed?.remove();
      panel.querySelector(":scope > .tabyt-comment-compose-zone")?.remove();
      return;
    }
    const header = root && root.querySelector("ytd-comments-header-renderer");
    if (header) {
      const title = dock.querySelector(":scope > #title");
      const box = dock.querySelector(":scope > #simple-box");
      if (title) header.insertBefore(title, header.firstChild);
      if (box) header.appendChild(box);
    }
    dock.remove();
    panel.querySelector(":scope > .tabyt-comment-compose-zone")?.remove();
    feed?.remove();
    if (commentDockWatcher && commentDockWatchPanel === panel) {
      commentDockWatcher.disconnect();
      commentDockWatcher = null;
      commentDockWatchPanel = null;
    }
  }

  const CREATOR_BADGE_MATCH =
    "ytd-author-comment-badge-renderer, yt-icon#author-comment-badge, [id*='author-comment']";

  function isCreatorCommentView(view) {
    if (!view) return false;
    if (view.hasAttribute("creator-comment")) return true;
    const kind = (view.getAttribute("comment-type") || "").toUpperCase();
    if (kind === "CREATOR") return true;
    return Boolean(view.querySelector(CREATOR_BADGE_MATCH));
  }

  function tagCreatorComments(scope) {
    const root = scope && scope.querySelectorAll ? scope : document.getElementById("tabyt-rail");
    if (!root) return;
    root.querySelectorAll("ytd-comment-view-model").forEach((view) => {
      const isCreator = isCreatorCommentView(view);
      view.classList.toggle("tabyt-creator-comment", isCreator);
      const thread = view.closest("ytd-comment-thread-renderer");
      if (thread && thread.querySelector(":scope > ytd-comment-view-model") === view) {
        thread.classList.toggle("tabyt-creator-thread", isCreator);
      }
      if (!isCreator) return;
      const headerAuthor = view.querySelector("#header-author");
      if (headerAuthor) {
        headerAuthor.style.setProperty("background", "transparent", "important");
        headerAuthor.style.setProperty("background-color", "transparent", "important");
        headerAuthor.style.setProperty("box-shadow", "none", "important");
      }
    });
  }

  function commentsPanelActive() {
    if (!settings.layoutComments || !onWatchPage()) return false;
    const rail = document.getElementById("tabyt-rail");
    if (!rail) return false;
    const panel = rail.querySelector('[data-panel="comments"]');
    return Boolean(
      panel &&
        panel.classList.contains("is-active") &&
        !panel.classList.contains("tabyt-discussion-live")
    );
  }

  function syncCommentDockTimer() {
    clearInterval(injectionTimer);
    injectionTimer = 0;
    if (!commentsPanelActive()) return;
    injectionTimer = setInterval(() => {
      if (!commentsPanelActive()) {
        syncCommentDockTimer();
        return;
      }
      reinjectAmbient();
      paintSkipMarks();
      const panel = document.querySelector('#tabyt-rail [data-panel="comments"]');
      if (panel && !panel.classList.contains("tabyt-discussion-live") && !commentFeedScrolling) {
        if (!commentDockHealthy(panel)) mountCommentDock(panel);
      }
    }, COMMENT_DOCK_TICK_MS);
  }

  function panelSourceNodes() {
    const title = firstMatch([
      "ytd-watch-metadata #title",
      "#above-the-fold #title",
      "h1.ytd-watch-metadata"
    ]);
    const description = firstMatch([
      "ytd-watch-metadata #description-inline-expander",
      "ytd-watch-metadata #description",
      "#description-inline-expander"
    ]);
    const commentNode = firstMatch(["ytd-comments#comments", "ytd-comments"]);
    const otherNode = firstMatch(["#related", "ytd-watch-next-secondary-results-renderer"]);
    const chatNode = firstMatch([
      "ytd-live-chat-frame#chat",
      "#chat-container ytd-live-chat-frame",
      "ytd-live-chat-frame"
    ]);
    return { title, description, commentNode, otherNode, chatNode };
  }

  function renderPanel(rail, name, force) {
    if (!rail || !name) return;
    if (!force && name !== activeTab && panelsRendered.has(name)) return;
    if (!force && name !== activeTab) return;

    const currentId = videoId();
    const info = rail.querySelector('[data-panel="info"]');
    const comments = rail.querySelector('[data-panel="comments"]');
    const live = rail.querySelector('[data-panel="live"]');
    const other = rail.querySelector('[data-panel="other"]');
    const related = rail.querySelector('[data-panel="related"]');
    const { title, description, commentNode, otherNode, chatNode } = panelSourceNodes();
    const discussion = settings.layoutDiscussion === "live" ? "live" : "comments";
    const showDiscussion = !!settings.layoutComments;

    if (name === "info") {
      document.documentElement.classList.toggle("tabyt-rail-info", !!settings.layoutInfo);
      if (settings.layoutInfo) {
        unslot(info, "title");
        unslot(info, "description");
        renderInfoPanel(info, title, description);
      } else {
        releaseInfoNativeMounts(info);
        info.__infoKey = "";
        info.textContent = "";
      }
      panelsRendered.add("info");
      return;
    }

    if (name === "comments") {
      unslot(live, "chat");
      if (showDiscussion && discussion === "live") {
        restoreCommentDock(comments);
        unslot(comments, "comments");
        if (chatNode) {
          slot(chatNode, comments, "chat");
          emptyNote(comments, "");
        } else {
          unslot(comments, "chat");
          emptyNote(comments, "Live chat appears here when YouTube loads it.");
        }
      } else if (showDiscussion) {
        unslot(comments, "chat");
        if (commentNode) {
          slot(commentNode, comments, "comments");
          mountCommentDock(comments);
          scheduleAuthorScan(comments);
          tagCreatorComments(comments);
          emptyNote(comments, "");
        } else {
          restoreCommentDock(comments);
          unslot(comments, "comments");
          emptyNote(comments, "Comments appear here when this video has them.");
        }
      } else {
        restoreCommentDock(comments);
        unslot(comments, "comments");
        unslot(comments, "chat");
      }
      panelsRendered.add("comments");
      return;
    }

    if (name === "other") {
      if (settings.layoutOther) {
        slot(otherNode, other, "other");
        emptyNote(other, otherNode ? "" : "Other videos appear here when YouTube loads the sidebar.");
      } else {
        unslot(other, "other");
      }
      panelsRendered.add("other");
      return;
    }

    if (name === "related") {
      if (settings.layoutRelated) renderRelated(related, currentId);
      else {
        const list = related.querySelector(":scope > .tabyt-related-list");
        if (list) list.remove();
        relatedKey = "";
      }
      panelsRendered.add("related");
    }
  }

  function syncTabChrome(rail) {
    const comments = rail.querySelector('[data-panel="comments"]');
    const discussion = settings.layoutDiscussion === "live" ? "live" : "comments";
    const showDiscussion = !!settings.layoutComments;
    document.documentElement.classList.toggle("tabyt-live-stream", isLiveVideo());

    setTabVisible(rail, "info", settings.layoutInfo);
    setTabVisible(rail, "comments", showDiscussion);
    setTabVisible(rail, "live", false);
    setTabVisible(rail, "other", settings.layoutOther);
    setTabVisible(rail, "related", settings.layoutRelated);
    const discussionTab = rail.querySelector('[data-tab="comments"]');
    if (discussionTab) discussionTab.textContent = discussion === "live" ? "Live" : "Comments";
    if (comments) comments.classList.toggle("tabyt-discussion-live", showDiscussion && discussion === "live");

    if (!settings.layoutInfo) panelsRendered.delete("info");
    if (!showDiscussion) panelsRendered.delete("comments");
    if (!settings.layoutOther) panelsRendered.delete("other");
    if (!settings.layoutRelated) panelsRendered.delete("related");
  }

  function applyTabs(rail) {
    syncTabChrome(rail);
    showTab(activeTab);
  }

  function mutationMatters(records) {
    for (let i = 0; i < records.length; i += 1) {
      const target = records[i].target;
      const el = target && target.nodeType === 1 ? target : target && target.parentElement;
      if (!el || typeof el.closest !== "function") return true;
      if (el.closest("#player, #movie_player")) continue;
      if (el.closest("#tabyt-rail") && !el.closest("#related, ytd-watch-next-secondary-results-renderer")) continue;
      if (el.closest("ytd-comments, ytd-comment-thread-renderer, ytd-comment-view-model, #comment-dialog, yt-live-chat")) continue;
      return true;
    }
    return false;
  }

  let layoutAttrObserver = null;
  let layoutChildObserver = null;
  let layoutChildRoot = null;

  function connectLayoutObservers() {
    if (layoutChildObserver) {
      layoutChildObserver.disconnect();
      layoutChildObserver = null;
      layoutChildRoot = null;
    }
    if (!layoutAttrObserver) {
      layoutAttrObserver = new MutationObserver((records) => {
        let skipsChanged = false;
        let metaChanged = false;
        for (let i = 0; i < records.length; i += 1) {
          if (records[i].attributeName === "data-tabyt-skips") skipsChanged = true;
          if (records[i].attributeName === "data-tabyt-meta") metaChanged = true;
        }
        if (skipsChanged) paintSkipMarks();
        if (metaChanged) {
          pageMeta = readPageMeta();
          if (activeTab === "info" && settings.layoutInfo) {
            const rail = document.getElementById("tabyt-rail");
            const panel = rail && rail.querySelector('[data-panel="info"]');
            if (panel) {
              panel.__infoKey = "";
              renderInfoPanel(panel, null, null);
            }
          }
        }
        if (!mutationMatters(records)) return;
        schedule();
      });
      layoutAttrObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-tabyt-meta", "data-tabyt-skips"]
      });
    }
  }

  function sync() {
    if (quiet) return;
    quiet = true;
    try {
      pageMeta = readPageMeta();
      if (!settings.layoutEnabled || !onWatchPage()) {
        restoreAll();
        if (layoutChildObserver) {
          layoutChildObserver.disconnect();
          layoutChildObserver = null;
          layoutChildRoot = null;
        }
        /*
         * Leave `booted` unset here: nothing was applied yet, and the first
         * real sync should still run near-immediately when the watch root
         * appears. Setting it here used to add a 180 ms delay on fresh loads.
         */
        return;
      }
      const root = watchRoot();
      if (!root) {
        armWatchTransition();
        return;
      }
      document.documentElement.classList.remove("tabyt-watch-pending");
      const host = secondary();
      const column = root.querySelector("#secondary");
      const columns = root.querySelector("#columns");
      if (!host || !column || !columns) {
        armWatchTransition();
        return;
      }
      const isFull = isFullscreen();
      document.documentElement.classList.toggle("tabyt-fullscreen", isFull);
      if (isFull) {
        fitPlayer();
        return;
      }
      const masthead = document.querySelector("#masthead");
      const mastheadHeight = masthead ? Math.round(masthead.getBoundingClientRect().height) : 0;
      document.documentElement.style.setProperty("--tabyt-masthead", (mastheadHeight || 56) + "px");
      document.documentElement.classList.add("tabyt-layout-on");
      applyGlassTier();
      ensureDivider(column);
      applyTabs(ensureRail(host));
      markRailReady();
      /*
       * One short entry shift per page load. Restarting it on every sync kept
       * the class on forever, because YouTube never stops mutating the page.
       */
      if (!booted) {
        document.documentElement.classList.add("tabyt-entering");
        clearTimeout(enterTimer);
        enterTimer = setTimeout(() => {
          document.documentElement.classList.remove("tabyt-entering");
        }, 400);
      }
      if (document.getElementById("tabyt-rail")) booted = true;
      syncGlow();
      observePrimary();
      fitPlayer();
      paintSkipMarks();
      connectLayoutObservers();
    } finally {
      quiet = false;
      if (pendingSync) {
        pendingSync = false;
        schedule();
      }
    }
  }

  function schedule() {
    if (quiet) {
      pendingSync = true;
      return;
    }
    clearTimeout(timer);
    // Run near-immediately during boot and for a short window after any
    // YouTube navigation, so the native watch page never renders first. Once
    // booted, add a tiny delay so bursts of mutations from a busy watch page
    // coalesce into one sync instead of queueing a chain of syncs.
    timer = setTimeout(sync, (booted && Date.now() > fastUntil) ? 600 : 0);
  }

  function start() {
    window.addEventListener("resize", schedule);

    syncCommentDockTimer();
    const repaintSkips = () => paintSkipMarks();
    document.addEventListener("loadedmetadata", repaintSkips, true);
    document.addEventListener("durationchange", repaintSkips, true);
    if (window.TabYTPlayer && window.TabYTPlayer.on) {
      window.TabYTPlayer.on("ready", reinjectAmbient);
      window.TabYTPlayer.on("ready", repaintSkips);
    }
    /*
     * Fullscreen is left entirely to YouTube and the browser. fitPlayer() skips
     * all sizing while fullscreen is active, so the browser's own sizing wins.
     */
    const onFullscreen = () => {
      document.documentElement.classList.toggle("tabyt-fullscreen", isFullscreen());
      fitPlayer();
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("webkitfullscreenchange", onFullscreen);
    if (api && api.storage && api.storage.onChanged) {
      api.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes[SETTINGS_KEY]) return;
        settings = readStored(changes[SETTINGS_KEY].newValue);
        relatedKey = "";
        saveEarly();
        if (core && core.applyEarlyClasses) core.applyEarlyClasses(settings);
        sync();
      });
    }
    applySavedSide();
    applyEarlyClassesSafe();
    // Build the rail from the cached snapshot before storage responds.
    sync();
    loadSettings().then((next) => {
      settings = next;
      saveEarly();
      if (core && core.applyEarlyClasses) core.applyEarlyClasses(settings);
      sync();
    });
  }

  let layoutBootStarted = false;

  function runLayoutStart() {
    const result = bootApi && bootApi.runModule
      ? bootApi.runModule(MODULE + ":start", start)
      : (start(), { ok: true });
    if (result.ok !== false) {
      window.__tabytLayoutLoaded = true;
      if (bootApi) bootApi.message(MODULE, "OK");
    } else {
      layoutBootStarted = false;
    }
    return result;
  }

  function bootLayout() {
    if (window.__tabytLayoutLoaded) return { ok: true, skipped: true };
    if (layoutBootStarted) return { ok: false, pending: true };
    layoutBootStarted = true;
    try {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", runLayoutStart, { once: true });
        return { ok: true, pending: true };
      }
      return runLayoutStart();
    } catch (error) {
      layoutBootStarted = false;
      const text = error && error.message ? error.message : String(error);
      if (bootApi) bootApi.message(MODULE, "FAIL", text);
      return { ok: false, error: error };
    }
  }

  window.TabYTLayout = { teardown: hardTeardown, boot: bootLayout };
  bootLayout();
})();
