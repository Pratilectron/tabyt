/*
 * Light DOM + open shadow traversal (create-chrome-extension TreeWalker style).
 * Closed player roots still need chrome.dom.openOrClosedShadowRoot from player.js.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.TabYTDom = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function shadowRoot(host, resolveShadow) {
    if (!host || host.nodeType !== 1) return null;
    if (host.shadowRoot) return host.shadowRoot;
    if (typeof resolveShadow === "function") {
      try {
        return resolveShadow(host);
      } catch (_error) {
        return null;
      }
    }
    return null;
  }

  function queryDeep(root, selector, resolveShadow) {
    if (!root) return null;
    const seen = new Set();
    const visit = (scope) => {
      if (!scope || seen.has(scope)) return null;
      seen.add(scope);
      try {
        const found = scope.querySelector(selector);
        if (found) return found;
      } catch (_error) { /* detached or stale root */ }
      let tree;
      try {
        tree = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
      } catch (_error) {
        return null;
      }
      let node = tree.nextNode();
      while (node) {
        const next = shadowRoot(node, resolveShadow);
        if (next) {
          const nested = visit(next);
          if (nested) return nested;
        }
        node = tree.nextNode();
      }
      return null;
    };
    return visit(root);
  }

  function gatherShadowScopes(seed, resolveShadow, maxScopes) {
    const limit = Number.isFinite(maxScopes) && maxScopes > 0 ? maxScopes : 48;
    const scopes = [];
    const seenRoots = new Set();
    const pushScope = (scope) => {
      if (!scope || seenRoots.has(scope) || scopes.length >= limit) return;
      seenRoots.add(scope);
      scopes.push(scope);
    };
    pushScope(seed || document);
    for (let i = 0; i < scopes.length && scopes.length < limit; i += 1) {
      const scope = scopes[i];
      let tree;
      try {
        tree = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
      } catch (_error) {
        continue;
      }
      let node = tree.nextNode();
      while (node && scopes.length < limit) {
        const next = shadowRoot(node, resolveShadow);
        if (next) pushScope(next);
        node = tree.nextNode();
      }
    }
    return scopes;
  }

  function isWatchFullscreen() {
    if (typeof document === "undefined") return false;
    var flexy = document.querySelector("ytd-watch-flexy");
    var movie = document.querySelector("#movie_player");
    return Boolean(
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      (flexy && (flexy.hasAttribute("fullscreen") || flexy.classList.contains("fullscreen"))) ||
      document.querySelector("ytd-watch-flexy[fullscreen]") ||
      (movie && movie.hasAttribute("fullscreen"))
    );
  }

  return {
    queryDeep: queryDeep,
    gatherShadowScopes: gatherShadowScopes,
    isWatchFullscreen: isWatchFullscreen
  };
});