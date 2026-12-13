/*
 * Lightweight helper on every YouTube page. Full /watch and /live cold loads get
 * the watch bundle from the second manifest content_scripts entry (core + dom
 * first). That entry always runs after this file in the same document_start
 * phase — do not request a dynamic inject here or the background worker will
 * teardown a bundle that is still loading.
 *
 * SPA navigations into watch are injected by webNavigation → injectWatchBundle
 * (force). This file only verifies the stack and nudges TabYTLayout.boot with
 * backoff; dynamic inject is a last resort when modules stay missing.
 */
(() => {
  if (window.__tabytWatchLoader) return;
  window.__tabytWatchLoader = true;

  const BOOT_BACKOFF_MS = [0, 40, 100, 220, 480, 1000, 2000, 3500];
  /** Manifest watch entry needs a few ticks before we assume injection failed. */
  const MIN_STEPS_BEFORE_INJECT = 5;

  function bootApi() {
    return window.TabYTBoot || (window.TabYTCore && window.TabYTCore.boot);
  }

  function core() {
    return window.TabYTCore;
  }

  function api() {
    const C = core();
    return C && C.extensionApi ? C.extensionApi() : globalThis.browser || globalThis.chrome;
  }

  function isWatchRoute() {
    const C = core();
    return C && C.isWatchUrl ? C.isWatchUrl(location.href) : false;
  }

  function layoutReady() {
    return Boolean(window.__tabytLayoutLoaded);
  }

  function missingWatchModules() {
    const missing = [];
    const C = core();
    if (!C || !C.VERSION) missing.push("core");
    if (!window.TabYTDom || typeof window.TabYTDom.queryDeep !== "function") missing.push("dom");
    if (!window.TabYTLayout || typeof window.TabYTLayout.boot !== "function") missing.push("layout");
    return missing;
  }

  function applyWatchEarlyClasses() {
    const C = core();
    if (!C || !C.applyEarlyClasses) return;
    const early = C.readEarlySettings ? C.readEarlySettings() : null;
    C.applyEarlyClasses(early || C.DEFAULT_SETTINGS);
  }

  let inflight = false;

  function requestInject() {
    const C = core();
    const ext = api();
    if (!isWatchRoute() || layoutReady() || inflight || !C || !C.extensionAlive(ext)) return;
    const missing = missingWatchModules();
    if (!missing.length) return;
    inflight = true;
    applyWatchEarlyClasses();
    const done = () => {
      inflight = false;
    };
    try {
      const pending = ext.runtime.sendMessage({ type: "INJECT_WATCH_BUNDLE" });
      if (pending && typeof pending.then === "function") {
        pending.finally(done);
      } else {
        ext.runtime.sendMessage({ type: "INJECT_WATCH_BUNDLE" }, () => done());
      }
    } catch (_error) {
      done();
    }
  }

  function bootWatchLayout() {
    const missing = missingWatchModules();
    const B = bootApi();
    if (missing.length) {
      if (B) B.message("watch-loader", "FAIL", "waiting for " + missing.join(", "));
      return false;
    }
    try {
      const result = window.TabYTLayout.boot();
      if (result && result.ok === false && !result.pending) {
        if (B) B.message("watch-loader", "FAIL", "TabYTLayout.boot() failed");
        return false;
      }
      if (layoutReady() && B) B.message("watch-loader", "OK", "layout active");
      return layoutReady() || Boolean(result && result.pending);
    } catch (error) {
      const text = error && error.message ? error.message : String(error);
      if (B) B.message("watch-loader", "FAIL", text);
      return false;
    }
  }

  let guardGeneration = 0;

  function runBootGuard() {
    if (!isWatchRoute()) return;
    const generation = ++guardGeneration;
    let step = 0;

    const tick = () => {
      if (generation !== guardGeneration || !isWatchRoute()) return;
      applyWatchEarlyClasses();
      if (layoutReady()) return;
      bootWatchLayout();
      if (layoutReady()) return;
      const missing = missingWatchModules();
      if (missing.length && step >= MIN_STEPS_BEFORE_INJECT) requestInject();
      step += 1;
      if (step >= BOOT_BACKOFF_MS.length) {
        const B = bootApi();
        if (B && B.selfTest) B.selfTest("watch");
        return;
      }
      setTimeout(tick, BOOT_BACKOFF_MS[step]);
    };

    tick();
  }

  function onWatchEntry() {
    if (!isWatchRoute()) return;
    applyWatchEarlyClasses();
    runBootGuard();
  }

  onWatchEntry();

  const C = core();
  if (C && C.onRouteChanged) {
    C.onRouteChanged(() => {
      if (isWatchRoute()) onWatchEntry();
    });
  }

  window.TabYTWatchLoader = { runBootGuard: runBootGuard, requestInject: requestInject };
})();