# TabYT changelog

Append-only record of **every** change batch. Newest entries first.

Each entry lists: **when** (UTC), **version**, **why** (trigger), **what** changed, and **files** touched.

---

## 2026-12-13 10:45 UTC — v1.0.84

**Why:** User URGENT: v1.0.83 native DOM transplant broke the entire watch layout — player/metadata must stay in place.

**What:** Removed `transplantNativeNode` / native transcript & video-details slots; Info tab again **reads** caption VTT + description DOM and renders TabYT cards only; `releaseInfoNativeMounts` kept for restoring any v1.0.83 parked nodes on teardown.

**Files:** `src/layout.js`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 10:38 UTC — v1.0.83

**Why:** User: Info transcript and video details must be YouTube’s native DOM (same look), not TabYT-rebuilt VTT or synthetic title/channel blocks; order stats → skips → chapters → transcript → video details → description.

**What:** `transplantNativeNode` / `releaseInfoNativeMounts` move transcript, title/owner/info-text, and description expander into `.tabyt-info-native-mount` slots; removed custom transcript VTT UI and synthetic video-details card from the Info paint path; description fallback + observer unchanged when expander missing.

**Files:** `src/layout.js`, `src/layout.css`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 10:30 UTC — v1.0.82

**Why:** User: Related tab should prioritize same-channel videos, then similar-topic suggestions from other channels, with clear section labels.

**What:** `collectRelatedCandidates` / `partitionRelatedItems` group scraped sidebar cards by channel match and section titles; `renderRelated` renders “More from …” and “Similar to …” sections with `.tabyt-related-heading` styling.

**Files:** `src/layout.js`, `src/layout.css`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 10:22 UTC — v1.0.81

**Why:** User: Info description stuck on loading; then no timeout — instant DOM query on tab open, observer only when prose is missing, no deadline.

**What:** Relaxed description discovery (hidden `#expanded`, multi-selector + shadow `yt-attributed-string` scan); synchronous `infoDescriptionDomText()` before placeholder; `MutationObserver` on watch flexy with rAF-coalesced repaint; removed any description wait timeout; loading only until prose or confirmed empty.

**Files:** `src/layout.js`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 10:15 UTC — v1.0.80

**Why:** User: Info description from YouTube watch-metadata DOM (full expanded prose, no `shortDescription`); observe until loaded on lazy Info tab; typography must flow as normal paragraphs — not stacked flex lines or cramped wrapping.

**What:** `infoDescriptionDomText` reads `#description-inline-expander #expanded` (and detailed `ytd-watch-info-text` formatted string when present); `ensureInfoDescriptionObserver` repaints when metadata or stats appear; hub views/date from the same DOM block only; `.tabyt-desc-text` uses block/`pre-wrap` with inline link and timestamp chips; show-more fade transition on `.tabyt-info-body`.

**Files:** `src/layout.js`, `src/layout.css`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 10:00 UTC — v1.0.79

**Why:** User: Info description must be uploader text from `shortDescription` only — no DOM `textContent` fallback.

**What:** Removed `proseFromDomFallback` / `revealFullDescription`; `renderInfoPanel` uses `meta.description` from `data-tabyt-meta` only; loading/unavailable placeholder in Description card when empty.

**Files:** `src/layout.js`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 09:56 UTC — v1.0.78

**Why:** User: Info tab — Pedro Pascal screenshot issues (duplicate views, cramped segments/chapters, weak description layout, duplicated metadata under player).

**What:** `normalizeHubViews` / `pickMetaText` dedupe merged view strings; hide primary views/date/info-text when `.tabyt-rail-info`; hub stats band with border; skip-row pills and spacing; chapter rows without thumbs use two-column grid (`display: contents` on copy); card/panel padding, taller collapsed description, tab bar spacing.

**Files:** `src/layout.js`, `src/layout.css`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/`, `README.md`, `src/lib/core.js`

---

## 2026-12-13 09:48 UTC — v1.0.77

**Why:** User: Info tab should be the full description hub (stats, SponsorBlock list, description, transcript); title/channel stay by the player. User: green SponsorBlock bars on seek bar only with custom controls — must work on native YouTube bar too.

**What:** Rewrote `renderInfoPanel` as `.tabyt-info-hub` with views, date, integrated skip list, chapters, description, and async VTT transcript from caption URL in page JSON. `extractWatchMeta` adds `viewCount`, `publishedAt`, `captionUrl`. `paintSkipMarks` uses `progressBarTargets()` (custom bar + deep native `.ytp-progress-bar`), runs on layout `sync`, skip-attribute mutations, and video metadata events — not gated on custom controls.

**Files:** `src/layout.js`, `src/layout.css`, `src/lib/core.js`, `src/background.js`, `test/core.test.mjs`, `APP.md`, `CHANGELOG.md`, `package.json`, `manifest.json`, `manifests/chrome.json`, `manifests/firefox.json`, `README.md`

---

## 2026-12-13 09:45 UTC — v1.0.76

**Why:** User requested a permanent changelog, backfill from v1.0.61–v1.0.75, and a Cursor rule to append on every future batch.

**What:** Added `CHANGELOG.md` with backfilled history; added `.cursor/rules/update-changelog.mdc`; documented the log in `APP.md` and `README.md`.

**Files:** `CHANGELOG.md`, `.cursor/rules/update-changelog.mdc`, `APP.md`, `README.md`, `package.json`, `manifest.json`, `manifests/chrome.json`, `manifests/firefox.json`, `src/lib/core.js`, `src/background.js`

---

## 2026-12-13 09:43 UTC — v1.0.75

**Why:** User: native YouTube layout on watch pages after v1.0.74; layout crashed when `layout.js` ran before `TabYTCore`; request for boot hardening.

**What:** `TabYTBoot` self-test logging; core/dom prepended to manifest watch bundle and dynamic inject; dependency checks and try/catch in watch modules; `TabYTLayout.boot()`; `watch-loader` exponential backoff guard; background calls `runBootGuard` after inject.

**Files:** `src/lib/core.js`, `src/layout.js`, `src/player.js`, `src/authors.js`, `src/sponsor.js`, `src/watch-loader.js`, `src/background.js`, `manifests/chrome.json`, `manifests/firefox.json`, `test/core.test.mjs`, `APP.md`

---

## 2026-12-13 09:40 UTC — v1.0.74

**Why:** User: Info tab broken (stray icons, clipped text); requested full rewrite (no patch), not dedup yet.

**What:** Replaced Info panel with `renderInfoPanel` — plain text from page JSON/DOM string read; title + views/date metadata; Show more/less; chapters from JSON only; removed `mountStructuredCards` / live YouTube DOM moves; `extractWatchMeta` adds `title`.

**Files:** `src/layout.js`, `src/layout.css`, `src/lib/core.js`, `test/core.test.mjs`, `APP.md`

---

## 2026-12-13 09:36 UTC — v1.0.73

**Why:** User: v1.0.72 watch layout not applying; remove SPA hooks; keep selective injection.

**What:** Second manifest `content_scripts` entry for `*/watch*` / `*/live*` at `document_start`; `webNavigation` permission; background `onHistoryStateUpdated` teardown/reinject + `ROUTE_CHANGED`; removed `yt-navigate-finish` / `popstate` / URL polling from isolated scripts; `hardTeardown`; tests for `isWatchUrl` and watch manifest entry.

**Files:** `src/background.js`, `src/watch-loader.js`, `src/layout.js`, `src/content.js`, `src/player.js`, `src/sponsor.js`, `manifests/chrome.json`, `manifests/firefox.json`, `src/lib/core.js`, `test/core.test.mjs`, `scripts/verify.mjs`, `APP.md`

---

## 2026-12-13 09:32 UTC — v1.0.72

**Why:** Follow-up: author pills must show for every commenter including zero counts; same batch as v1.0.71 perf/creator fixes.

**What:** `appendPillStats` always shows `subs | videos` with `0` when empty; `CHANNEL_STATS` caches all successful parses including empty counts.

**Files:** `src/authors.js`, `src/background.js`, `test/core.test.mjs`, `APP.md`

---

## 2026-12-13 09:28 UTC — v1.0.71

**Why:** User: creator comment still white chip; five PERF items; `position-visibility` console note; pills follow-up queued.

**What:** `tagCreatorComments()` + `.tabyt-creator-comment` strips `#header-author` chip fill; watch-only bundle via `watch-loader` + `INJECT_WATCH_BUNDLE`; lazy `renderPanel`; 600ms sync debounce; gated player `updateBar` and comment-dock 2.5s timer; documented no TabYT `position-visibility` usage; `src/lib/dom.js` / `watch-loader` scaffolding.

**Files:** `src/layout.js`, `src/layout.css`, `src/authors.js`, `src/player.js`, `src/background.js`, `src/watch-loader.js`, `src/lib/dom.js`, `manifests/*.json`, `PERF-RESEARCH.md`, `test/core.test.mjs`, `APP.md`, `README.md`

---

## 2026-12-13 09:17 UTC — v1.0.70

**Why:** User: subscriber pills only on some comments; creator comment styling; broader author stats coverage.

**What:** Author scan retries, higher concurrency, no `markDone` on fetch failure; background does not cache empty error as success; creator row tagging started; pump guard fix.

**Files:** `src/authors.js`, `src/background.js`, `src/layout.js`, `src/layout.css`, `APP.md`

---

## 2026-12-13 09:15 UTC — v1.0.69

**Why:** User: comment backgrounds flash/switch while scrolling; want native YouTube comment colors.

**What:** Removed `tabyt-feed-scrolling` solid backgrounds and card fills; top-level threads keep hairline border only; transparent compose dock.

**Files:** `src/layout.css`, `test/core.test.mjs`, `APP.md`

---

## 2026-12-13 09:12 UTC — v1.0.68

**Why:** User: `Extension context invalidated` after reloading extension during playback prefs work.

**What:** `extensionAlive` / `retireIfExtensionGone` in `player.js`; guards on storage and timers; `.catch` on playback prefs writes.

**Files:** `src/player.js`, `test/core.test.mjs`, `APP.md`

---

## 2026-12-13 09:08 UTC — v1.0.67

**Why:** User: volume resets to 100% on every navigation.

**What:** `sessionStorage` mirror + `applyPlaybackPrefs` on bind/`loadstart`/navigation; muted state persisted; early apply before audible autoplay.

**Files:** `src/player.js`, `APP.md`

---

## 2026-12-13 09:06 UTC — v1.0.66

**Why:** User: video stretch still not filling frame; document perf research baseline.

**What:** Deeper player box / `enforceVideoFill` without forced 16:9 letterbox; `PERF-RESEARCH.md` ranked optimizations (research-only).

**Files:** `src/layout.js`, `src/layout.css`, `PERF-RESEARCH.md`, `APP.md`, `test/core.test.mjs`

---

## 2026-12-13 09:02 UTC — v1.0.65

**Why:** User: poster placeholder approved; video still not filling; native controls missing when custom bar off; deeper stretch pass.

**What:** `#tabyt-player-poster` with thumbnail until video ready; `object-fit: cover` + inline fill targets; restore native YouTube controls when `customControls` off (`syncNativeChrome`).

**Files:** `src/layout.js`, `src/layout.css`, `src/player.js`, `APP.md`, `test/core.test.mjs`

---

## 2026-12-13 08:58 UTC — v1.0.64

**Why:** User: layout flash on SPA navigation; video not stretched; slow comment/tab scrolling.

**What:** Do not `restoreAll` on transient missing flexy on watch routes; `tabyt-watch-pending` + rAF retry; `object-fit: cover`; channel stats via background `CHANNEL_STATS` not page-thread fetch.

**Files:** `src/layout.js`, `src/layout.css`, `src/authors.js`, `src/background.js`, `src/content.js`, `APP.md`

---

## 2026-12-13 08:50 UTC — v1.0.63

**Why:** User: test whether glow/blur hurt performance; require APP.md updates per change.

**What:** Disabled ambient glow and page blur (`syncGlow` teardown only); removed player drop shadow; added `.cursor/rules/update-app-md.mdc`.

**Files:** `src/layout.js`, `src/layout.css`, `src/ui/dashboard.css`, `src/ui/common.css`, `APP.md`, `README.md`, `.cursor/rules/update-app-md.mdc`

---

## 2026-11-26 04:10 UTC — v1.0.62

**Why:** User: extension still slowing YouTube after v1.0.61; reduce compositor/CSS cost.

**What:** Replaced `:has(:fullscreen)` with `html.tabyt-fullscreen`; reduced forced transparency; removed glow frame copy; narrowed sidebar mutation observer; lighter memory `domNodes` sampling (0).

**Files:** `src/layout.js`, `src/layout.css`, `src/content.js`, `APP.md`, `README.md`

---

## 2026-11-26 04:00 UTC — v1.0.61

**Why:** User: tab/browser freeze; excessive shadow walks and observers.

**What:** Scoped player shadow collection; layout child observer on `#secondary` only; comment dock observer disconnect on leave-watch; slower ambient sample; `layoutChildObserver` cleanup on route leave.

**Files:** `src/layout.js`, `src/player.js`, `src/content.js`, `APP.md`

---

### Note on earlier versions

Versions **below v1.0.61** (e.g. v1.0.56–v1.0.60: Info rail cards, SponsorBlock background-only fetch, comment dock perf, player timeline features) are documented in git history (`main` through `8d77c87`) and session notes but are not line-itemized here. From **v1.0.61** forward, every batch must add an entry above this line.