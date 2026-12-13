# External projects — adoption plan (vanilla TabYT)

Research compiled November 2026 for **`d:\laragon\www\tabyt`** only: plain JavaScript, `scripts/build.mjs`, no Vue rail, no runtime CDN. Complements [NEXT-LEVEL.md](NEXT-LEVEL.md) (architecture limits) and [AGENTS.md](../AGENTS.md) (gates).

Each entry: **ADOPT** (ship in tree), **BORROW PATTERN ONLY** (copy ideas or small utilities, no framework), or **REJECT** (conflicts with TabYT goals).

---

## Executive summary

TabYT should stay **local-first, native-player, page-JSON data**. Wins come from **narrower observers**, **idempotent dock mounting**, **comment-feed scroll discipline**, and **CSS deferral**—not from extension frameworks on the watch page or virtualizing YouTube custom elements.

**Recommended phases (vanilla code only, no new npm runtime deps unless noted):**

| Phase | Focus | Primary files |
| --- | --- | --- |
| **P0** | Comment dock + author scan (stop 1s layout thrash) | `layout.js`, `authors.js`, `layout.css` |
| **P1** | Narrow `MutationObserver` + dock anchor watch | `layout.js` |
| **P2** | Shared shadow walk helper (optional vendored kagekiri) | `player.js`, `layout.js` → `src/lib/dom.js` |
| **P3** | Tune `content-visibility` / inactive panels / scroll glass | `layout.css`, tests |
| **—** | Peers & Google docs | read-only reference |

---

## Decision matrix (required items)

| Project / technique | Verdict | Why (one line) | What would change in TabYT if applied |
| --- | --- | --- | --- |
| **WXT** | **BORROW PATTERN ONLY** | Full framework replaces `build.mjs` and adds toolchain weight; runtime value is `autoMount` on anchors. | Add `watchCommentDockAnchor()` in `layout.js`: `MutationObserver` on `#columns` or rail parent; call `mountCommentDock` only when compose/feed structure breaks; remove or lengthen `injectionTimer` dock branch. **Do not** adopt WXT as build unless maintainers choose a dedicated migration. |
| **Extension.js** | **BORROW PATTERN ONLY** | Strong cross-browser zip/HMR; TabYT already has working `build.mjs` + `verify.mjs`. | Optional **dev-only** experiment in a branch: faster store zips and Firefox/Chrome parity checks—not loaded on youtube.com. |
| **CRXJS** | **REJECT** (for now) | Requires Vite bundler; TabYT is unbundled `src/*.js` with strict `verify.mjs` network rules. | Would imply new `package.json` deps, bundled content scripts, and reworking manifest paths—cost > benefit for current team size. Revisit only if TypeScript + HMR becomes mandatory. |
| **Plasmo** | **REJECT** | React/Vue-first extension framework; opposite of vanilla single-file layout. | No change; would duplicate `layout.js` / `player.js` architecture. |
| **kagekiri** | **BORROW PATTERN ONLY** (optional **ADOPT** as vendored file) | Pierces **open** shadow roots only; TabYT still needs `chrome.dom.openOrClosedShadowRoot` for player. | Vendor `kagekiri` (BSD) into `src/lib/kagekiri.js` or fold logic into new `src/lib/dom.js`; use for description/rail queries; keep `player.js` scope cache + closed-root API for YT player. Update `verify.mjs` allowlist if vendored. |
| **create-chrome-extension TreeWalker** | **BORROW PATTERN ONLY** | MIT-style `queryAllDeep` / `closestComposed` matches existing `playerScopes()` design. | Extract shared `walkShadowRoots(root, fn)` in `src/lib/dom.js`; replace duplicate walks in `deepFind` and `player.js` `collectScopes` where safe. |
| **Google defer-rendering-heavy-content** | **BORROW PATTERN ONLY** | Authoritative guidance for `content-visibility` + `contain-intrinsic-size`; TabYT already partial implementer. | Audit `layout.css`: thread `contain-intrinsic-size: auto …`; inactive `.tabyt-panel`; avoid `content-visibility: auto` above the fold; document a11y keyboard pass in tests or manual checklist. |
| **content-visibility** (platform) | **ADOPT** (continue + tune) | Baseline on target browsers; correct tool for YT comment DOM (not react-window). | Refine per-thread intrinsic heights; add `tabyt-feed-scrolling` (solid backgrounds, no backdrop-filter on feed) during scroll; verify tab order through comment feed. |
| **react-window-style virtualization** | **REJECT** | Cannot replace live `ytd-comment-*` custom elements without breaking YT loaders, shadow, and a11y. | No change; keep content-visibility + pause `TabYTAuthors` during scroll. |
| **Glass libraries** (glassy-liquid, liquid-glass-*, multi-layer backdrop stacks) | **REJECT** | Backdrop blur over scrolling content repaints every frame; contradicts ambient budget in `createFrameGlow`. | No npm glass lib; keep two-pass canvas glow; CSS-only rail cards; disable glass on scroll path. |
| **youtubei.js** | **REJECT** | Duplicates `ytInitialPlayerResponse` / `ytInitialData`; bot-guarded transcripts/streams per NEXT-LEVEL. | No change; keep `page-data.js` MAIN-world reader only. |
| **SponsorBlock** (GPL client) | **REJECT** (code) | GPL-3.0 client must not ship inside MIT TabYT. | **Already ADOPTED (data path):** `sponsor.js` + `background.js` `SPONSOR_SKIP_SEGMENTS`; marks in `layout.js`, optional `playerAutoSkip` in `player.js`. Do not import SponsorBlock extension source. |
| **ImprovedTube** | **BORROW PATTERN ONLY** (peer) | ~4.7k★ feature catalog for player/layout; scope and perf model differ. | Use as **reference** when adding player/layout toggles (`player.js`, dashboard); never merge settings surface or copy large DOM movers. |
| **Astra-Deck** | **BORROW PATTERN ONLY** (peer) | Closest theater-split + ambient peer; small repo, same problem domain. | Compare split/ambient UX and SponsorBlock UX; TabYT already has split + `layoutAmbient`—steal naming/edge cases only. |
| **YouTube Enhancer** | **BORROW PATTERN ONLY** (peer) | Auto-theater / maximize fights TabYT fixed shell and `fitPlayer`. | Read `automaticTheaterMode` for SPA edge cases; **do not** auto-enable theater/maximize on watch layout. |

---

## Additional research items (from vanilla pass)

| Project / technique | Verdict | Why | TabYT change if any |
| --- | --- | --- | --- |
| **Makoo** (userscript mount) | **BORROW PATTERN ONLY** | Wait/remount pattern for ephemeral anchors. | Same as WXT anchor watch for `#tabyt-rail` after navigation. |
| **query-selector-shadow-dom** | **REJECT** in production | Maintainers advise test/automation only. | None; optional dev dependency for E2E only. |
| **Chrome extensions samples** | **BORROW PATTERN ONLY** | Official MV3 MAIN/isolated world examples. | Cross-check `manifest.json` `world: "MAIN"` for `page-data.js` when Chrome API changes. |
| **modern-web-guidance-src** | **BORROW PATTERN ONLY** | Same as defer-heavy-content + containment chapters. | See Google row above. |
| **web.dev content-visibility baseline** | **BORROW PATTERN ONLY** | Confirms safe use on Chrome 121+ / Firefox 142+. | No code change; confidence for CSS already shipped. |
| **W3C webextensions #647** | **BORROW PATTERN ONLY** | Future piercing APIs; not shippable yet. | Track; keep `mutationMatters` + scoped observe until platform improves. |
| **UpFork / perf: backdrop + scroll** | **BORROW PATTERN ONLY** | Documents blur cost over moving content. | `tabyt-feed-scrolling` + no `backdrop-filter` on `.tabyt-comment-feed-zone`. |
| **youtube-ambilight / WebGL readback** | **REJECT** | Violates NEXT-LEVEL performance contract. | Keep `createFrameGlow` only. |
| **FastStream / second player** | **REJECT** | Replaces player + youtubei.js. | None. |
| **Lit / Polymer** | **REJECT** (default) | New component layer for tiny UI; rail is light DOM. | None unless a future shadow-isolated widget is required (then **BORROW** Lit for that widget only). |
| **Lit** (optional future) | **BORROW PATTERN ONLY** | Shadow-isolated micro-widgets without Vue. | Single custom element in content script shadow root—only if YT CSS collisions return. |

---

## P0 — Replace the one-second comment dock timer

**Current behavior (`layout.js`):** `injectionTimer` (~1000 ms) calls `mountCommentDock` and `TabYTAuthors.scan` even when the dock tree is already correct → reparenting and full-thread scans → janky feed scroll.

**Target behavior (patterns from WXT `autoMount`, Makoo, tabyt-vue prototype):**

1. **`commentDockHealthy(panel)`** — return true when compose zone, feed zone, and `#title` / `#simple-box` are in expected parents (no DOM writes).
2. **`scheduleAuthorScan(panel)`** — debounced (~300 ms), skipped while `commentFeedScrolling`.
3. **`authors.js`:** `setInteractionPaused` during feed scroll; defer `paint()` until scroll idle.
4. **`ensureCommentFeedScrollWatch`:** toggle `documentElement.classList.add("tabyt-feed-scrolling")`; CSS solidifies thread/compose backgrounds (no glass over motion).
5. **Timer:** keep ~2.5 s **only** for `reinjectAmbient` + `paintSkipMarks`; dock path runs **only if** `!commentDockHealthy()`.
6. **Optional:** `MutationObserver` on comments panel subtree (childList) to remount dock when YouTube replaces `ytd-comments` without waiting for the interval.

**Files:** `src/layout.js`, `src/authors.js`, `src/layout.css`, `test/core.test.mjs`.

**Verdict on WXT for this item:** **BORROW PATTERN ONLY** — implement anchor lifecycle in vanilla JS; do not add WXT runtime.

---

## P1 — Consolidate `deepFind` and player shadow queries

**Current:** `layout.js` `deepFind` walks shadow roots ad hoc; `player.js` caches `playerScopes()` with `collectScopes()` and `chrome.dom.openOrClosedShadowRoot`.

**Target:**

1. Add **`src/lib/dom.js`** (or vendored kagekiri): `queryDeep(selector, root)`, `walkShadowHosts(root, callback)` with **memoization** and stale-root guards (match `player.js` 1500 ms scope refresh).
2. **Closed roots:** only in `player.js` via extension APIs—never assume kagekiri reaches YT player internals.
3. **Open roots:** use shared helper in `deepFind`, `descriptionContent`, menu clicks in `player.js` where scopes overlap.

**kagekiri:** **ADOPT** only as a **vendored single file** after license check in `verify.mjs`; otherwise **BORROW** the TreeWalker algorithm from create-chrome-extension.

**REJECT:** replacing all queries with kagekiri npm + CDN.

---

## P2 — Tune comment threads and inactive panels (Google + content-visibility)

**ADOPT** (continue platform CSS, tune):

| Area | Technique | File / rule |
| --- | --- | --- |
| Comment threads | `content-visibility: auto` + `contain-intrinsic-size: auto 140px` (tune height) | `layout.css` `ytd-comment-thread-renderer` |
| Inactive rail tabs | `content-visibility: hidden` + `contain-intrinsic-size` | `.tabyt-panel:not(.is-active)` |
| Feed container | `contain: strict` on `.tabyt-comment-feed-zone` | after P0 scroll work |
| Document observer | Narrow observe root from `documentElement` to `#columns` / watch flexy | `layout.js` `start()` — per NEXT-LEVEL |

**BORROW PATTERN ONLY:** [defer-rendering-heavy-content](https://github.com/GoogleChrome/modern-web-guidance-src/blob/main/guides/performance/defer-rendering-heavy-content/guide.md) for checklists (no `auto` on above-the-fold rail chrome).

**REJECT:** react-window / RecyclerListView on `#contents` children.

---

## P3 — Peers (ImprovedTube, Astra-Deck, YouTube Enhancer)

| Peer | Use TabYT makes of it |
| --- | --- |
| **ImprovedTube** | Compare player shortcuts, quality memory, description expand—reference for dashboard copy and `player.js` features already shipped (A–B, keyboard, auto-skip). **Never** import code or 80-feature matrix. |
| **Astra-Deck** | Validate theater-split + ambient defaults; TabYT keeps `layoutAmbient` on; peer defaults ambient off—document product choice in NEXT-LEVEL. |
| **YouTube Enhancer** | Study SPA layout migration commits; **avoid** auto-theater/maximize that breaks `fitPlayer` and rail height. |

All three: **BORROW PATTERN ONLY** — no runtime dependency, no shared storage.

---

## Build toolchain (Extension.js, CRXJS, Plasmo, WXT)

| Tool | Verdict | Maintainer action |
| --- | --- | --- |
| WXT | BORROW (runtime patterns only) | See P0 |
| Extension.js | BORROW (optional build experiment) | Side branch only |
| CRXJS | REJECT | — |
| Plasmo | REJECT | — |

Vanilla **ADOPT** path: keep `scripts/build.mjs`, `scripts/verify.mjs`, `node --test test/*.test.mjs`.

---

## SponsorBlock, youtubei.js, glass (policy recap)

| Item | Verdict | TabYT today |
| --- | --- | --- |
| SponsorBlock API + hash prefix | **ADOPT** (already) | `sponsor.js`, background fetch, `data-tabyt-skips`, `paintSkipMarks`, `playerAutoSkip` |
| SponsorBlock extension code | **REJECT** | GPL |
| youtubei.js | **REJECT** | `page-data.js` only |
| Third-party glass npm | **REJECT** | Canvas glow + CSS variables |
| `backdrop-filter` on scrolling feed | **REJECT** | Use scroll-state solid fallback |

---

## Verification gates (every phase)

After each phase, before release bump:

1. `node --check` on all touched `src/**/*.js`
2. `node --test test/*.test.mjs`
3. `node scripts/build.mjs && node scripts/verify.mjs`
4. Manual: watch page navigation, comment feed scroll, custom player bar, SponsorBlock marks, ambient reinject after video swap
5. Patch version per [.cursor/rules/bump-version.mdc](.cursor/rules/bump-version.mdc)

---

## References

- In-repo: [NEXT-LEVEL.md](NEXT-LEVEL.md), [AGENTS.md](../AGENTS.md)
- WXT autoMount: [wxt-dev/wxt#537](https://github.com/wxt-dev/wxt/issues/537)
- kagekiri: [salesforce/kagekiri](https://github.com/salesforce/kagekiri)
- TreeWalker patterns: [create-chrome-extension docs](https://github.com/codyhxyz/create-chrome-extension/blob/main/docs/05-useful-patterns.md)
- Defer heavy content: [modern-web-guidance-src guide](https://github.com/GoogleChrome/modern-web-guidance-src/blob/main/guides/performance/defer-rendering-heavy-content/guide.md)
- Peers: [ImprovedTube](https://github.com/code-charity/youtube/), [Astra-Deck](https://github.com/SysAdminDoc/Astra-Deck), [YouTube Enhancer](https://github.com/YouTube-Enhancer/extension)

---

*Last updated: November 2026 — vanilla TabYT v1.0.58 planning baseline.*