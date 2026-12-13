# TabYT performance research (v1.0.66)

Research-only. No items below are implemented unless noted in APP.md. Ranked by **expected impact on YouTube main-thread smoothness** (high → low). Effort: **S** &lt; 1 day, **M** 1–3 days, **L** &gt; 3 days.

---

## Executive summary

TabYT’s remaining cost on `/watch` is mostly **always-on content scripts** (layout sync, player rebind, comment dock timer, author scans) plus **full-watch-page CSS**. The largest wins are **inject less** and **wake up less often** on paths that do not need TabYT. Secondary wins: **stop duplicate work** (timers, observers, dead settings paths) and **defer rail modules** until a tab is opened.

---

## Ranked optimizations

### 1. Selective / route-scoped injection (Impact: **Very high**, Effort: **L**)

**Today:** `manifest.json` injects `core.js`, `dom.js`, `content.js`, `player.js`, `authors.js`, `layout.js`, `layout.css` on every YouTube host at `document_start`.

**Why it hurts:** Home, search, Shorts, and Music pay the cost of watch-layout logic, player bar, and authors even though `onWatchPage()` bails out.

**Options (MV3):**

| Approach | Pros | Cons |
| --- | --- | --- |
| `chrome.scripting.registerContentScripts` with `matches` only `*/watch*` and `*/live*` | True split; memory tab off watch pages | Needs `scripting` + register on install/update; harder on Firefox static manifest |
| Keep one entry but **lazy boot** heavy IIFEs (`layout`, `player`, `authors`) behind `location.pathname` + `yt-navigate-finish` | No manifest churn; minimal diff | Still parses all JS on every page |
| Move memory-only `content.js` to all hosts; watch bundle only on watch URLs | Best UX/perf tradeoff | Two content script entries, shared `core` |

**References:** Chrome [content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts), [dynamic registration](https://developer.chrome.com/docs/extensions/reference/api/scripting#method-registerContentScripts). Extension perf guidance: avoid broad `matches` when possible.

**Recommendation:** M/L hybrid — dual content-script entries in manifest (memory vs watch) **or** single entry with explicit `bootWatch()` that only runs layout/player/authors on `/watch` and `/live` (parse cost remains).

---

### 2. Debounce / coalesce layout `sync()` harder (Impact: **High**, Effort: **S**)

**Today:** After boot, `schedule()` uses **400 ms** debounce; post-navigation uses **0 ms** for **5 s** (`fastUntil`). `fitPlayer()` runs from `ResizeObserver` on `#primary` and `#below`. `applyTabs()` can rebuild the whole rail.

**Gaps:** Navigation window keeps immediate sync — good for flash, but heavy on busy SPAs. `fitPlayer` on every resize tick may cascade `enforceVideoFill` inline writes.

**Concrete changes:**

- Split **shell sync** (classes, rail mount) from **heavy sync** (info copy, related list, author scan).
- Throttle `fitPlayer` to **≥ 80–120 ms** during resize; coalesce `enforceVideoFill` to when box dimensions change.
- Extend `mutationMatters` — already attribute-only on `data-tabyt-meta` / `data-tabyt-skips`; verify no other observers re-added.

**Effort:** S.

---

### 3. Reduce timer / interval wakeups (Impact: **High**, Effort: **S–M**)

| Timer | Where | Period | Notes |
| --- | --- | --- | --- |
| Comment dock + poster + skips | `layout.js` `COMMENT_DOCK_TICK_MS` | 2.5 s | Runs on every watch page; could run only when comments panel active |
| Player `rebind` | `player.js` | 4 s | Needed for shadow DOM; skip when `customControls` off and bar removed |
| Player `updateBar` | `player.js` | 1 s | No-op when custom controls off — should bail early |
| Nav poll | `content.js` | 2 s | Required for tab memory |
| Page meta poll | `page-data.js` | 200 ms × 15 | MAIN world; stop after meta found (already capped) |

**Recommendation:** Gate layout `injectionTimer` on **active panel === comments** OR broken dock flag; gate `updateBar` on `customControls`; use `requestAnimationFrame` coalescing instead of 1 s bar tick when bar visible.

---

### 4. Lazy-load rail modules by tab (Impact: **Medium–high**, Effort: **M**)

**Today:** `applyTabs()` runs `renderInfoCopy`, `renderRelated`, `mountCommentDock`, `scheduleAuthorScan` even if user stays on Info.

**Fix:** On `showTab()`, trigger first-time render for that panel only; keep lightweight placeholders. `content-visibility: hidden` on inactive panels already skips paint — but **JS work** still runs on sync.

**Effort:** M (refactor `applyTabs` / `showTab` contract).

---

### 5. Authors / parsing — workers already partial (Impact: **Medium**, Effort: **S–M**)

**Today:** Channel HTML fetch + `parseChannelStats` run in **background** (`CHANNEL_STATS`). Content script only paints DOM.

**Remaining main-thread cost:** `scan()` does `querySelectorAll` over threads (capped 48); `mountStructuredCards` moves live DOM subtrees.

**Worker option:** Parsing channel HTML in a **Web Worker** is redundant with background fetch; **do not duplicate**. Optional: worker for **JSON description normalization** if meta grows — low priority.

**Recommendation:** Keep background path; further reduce scan frequency and scope (IntersectionObserver for visible threads only). Effort **M**.

---

### 6. MutationObserver audit (Impact: **Medium**, Effort: **S**)

**Active observers:**

- `layout.js` — early `html` retry (disconnected after boot); **attribute-only** on `data-tabyt-meta` / `data-tabyt-skips`; **comment dock** direct-child observer (disconnects when healthy).
- Removed: full `#columns` child observer (perf pass).

**Risks:** `commentDockWatcher` on panel childList; early observer on `document` until `html` exists.

**Actions:** Ensure dock watcher never uses `subtree: true`; confirm `disconnect()` on panel tear-down; no new observers without `mutationMatters`-style filtering.

---

### 7. `document_start` vs `document_idle` (Impact: **Medium** (flash) / **Low** (CPU), Effort: **M**)

**Today:** `document_start` + `sessionStorage` early settings for layout flash — intentional.

**Tradeoff:** Moving layout CSS/JS to `document_idle` reduces early main-thread work but **brings back native layout flash** (user-reported regression).

**Recommendation:** Keep `document_start` for **CSS + `applyEarlyClasses` only**; defer `sync()` heavy work to `requestAnimationFrame` after `yt-navigate-finish` (already partly true). Do **not** move entire bundle to idle without selective injection (#1).

---

### 8. CSS containment & `will-change` (Impact: **Low–medium**, Effort: **S**)

**Today:** `content-visibility` on inactive panels and comment threads; `contain: strict` on removed ambient canvas; **no** `will-change` on hot paths (good).

**Caution:** `contain: layout` on comment threads was **removed** (perf regression). `will-change: transform` on player/poster can **increase** GPU layers — avoid unless profiling shows benefit.

**Safe adds:** `contain: paint` on `#tabyt-rail` panels only; ensure poster/video fade does not promote unnecessary layers.

---

### 9. Dead / stored-but-unused paths still executing (Impact: **Low–medium**, Effort: **S**)

| Item | Issue |
| --- | --- |
| `layoutAmbient` / `syncGlow()` | Still called each sync; no-op but clears DOM — cheap |
| `layoutChat`, `layoutLive` | Stored; rail uses `layoutDiscussion` only |
| `syncGlow` in 2.5 s timer | Unnecessary work each tick |
| `reinjectAmbient` | Same |
| Memory-limit / notify settings | Stored; no enforcement — no runtime cost |
| Dashboard `setInterval` 30 s | Extension page only |
| `gatherShadowScopes` | Removed from player — good |

**Quick wins:** Remove `reinjectAmbient` / glow calls from dock timer when glow disabled; skip `authors.js` load on pages without comments panel (needs injection split).

---

## Injection strategy matrix

| Strategy | Flash risk | Watch perf | Home perf | Complexity |
| --- | --- | --- | --- | --- |
| Status quo (all-in at `document_start`) | Low | Baseline | Poor | Low |
| Lazy boot functions in one bundle | Low | Good | Medium | Medium |
| Two manifest entries (memory vs watch) | Low | Good | Good | Medium |
| Dynamic `registerContentScripts` | Low | Good | Best | High |

---

## Suggested implementation phases (future)

1. **P0 (S):** Timer gating, `syncNativeChrome`-style guards for other subsystems, remove glow from dock tick, throttle `fitPlayer`.
2. **P1 (M):** Lazy tab renders; author scan via IntersectionObserver; `updateBar` only when controls on.
3. **P2 (L):** Split content scripts or dynamic registration for non-watch URLs.

---

## Sources consulted

- Chrome Extensions: [content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts), [service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers).
- MDN: [`content-visibility`](https://developer.mozilla.org/en-US/docs/Web/CSS/content-visibility), [`contain`](https://developer.mozilla.org/en-US/docs/Web/CSS/contain), [`will-change`](https://developer.mozilla.org/en-US/docs/Web/CSS/will-change).
- TabYT codebase audit: `src/layout.js`, `src/player.js`, `src/content.js`, `src/authors.js`, `manifests/*.json`, `APP.md` (v1.0.66 behavior).