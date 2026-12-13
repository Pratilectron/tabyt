# TabYT — complete application reference

Vanilla TabYT **v1.0.84**. Manifest V3. Plain JavaScript. No runtime npm packages, no CDN, no account, no analytics. Chrome 121+, Firefox 142+, and other Chromium browsers that load unpacked MV3 extensions (Brave, Edge). MIT license.

This file describes what the code actually does, including settings that are stored but not fully enforced.

---

## What the product is

Two jobs:

1. **Tab memory.** Rank open YouTube tabs by an estimated footprint, close one or all of them, keep the title and playback position, optionally close idle tabs, and keep a local history chart.
2. **Watch page.** On `/watch` and `/live`, pin the player on the left and put description, comments or live chat, other videos, and related videos in a right rail. A custom control bar can replace YouTube’s bar. Ambient glow does not run in v1.0.63.

Supported hosts: `youtube.com`, `www.youtube.com`, `m.youtube.com`, `music.youtube.com`, and `youtu.be` for video-id parsing. Every matched host gets a lightweight bundle (`core`, `dom`, `content`, `watch-loader`) at `document_start`. **Watch and live URLs** also match a second manifest entry that loads `lib/core.js`, `lib/dom.js`, then `player`, `authors`, `layout`, `sponsor`, and `layout.css` at `document_start` (`*/watch*` and `*/live*`) so layout never runs without core. **SPA navigations** into or out of watch are handled by the background worker (`webNavigation.onHistoryStateUpdated`): tear down the watch bundle (`TabYTLayout.teardown()`), reinject the same file list (core + dom + watch scripts + CSS), call `TabYTWatchLoader.runBootGuard()` when present, and broadcast `ROUTE_CHANGED`. **Boot immunity (v1.0.75):** `TabYTBoot` in `core.js` logs `[TabYT boot] <module> OK|FAIL` to the console; each watch module checks for `TabYTCore` before touching it and wraps init in `try/catch` without setting its loaded flag on failure. `layout.js` exposes `TabYTLayout.boot()` and only sets `__tabytLayoutLoaded` after `start()` succeeds. `watch-loader.js` runs an exponential backoff guard (≈3.5s) that verifies core/dom/layout, calls `TabYTLayout.boot()`, requests `INJECT_WATCH_BUNDLE` when needed, and runs `TabYTBoot.selfTest("watch")` if the stack never comes up. Incognito tabs are ignored and never saved.

---

## Surfaces

| Surface | File | How you open it |
| --- | --- | --- |
| Toolbar popup | `src/ui/popup.html` | Extension icon. Short memory view, open tabs, saved videos, help. |
| Dashboard | `src/ui/dashboard.html` | Options page, popup “Open dashboard”, or `#overview` `#tabs` `#saved` `#history` `#settings` `#help`. Settings open at `#settings`. Welcome uses `?welcome=1`. |
| Watch layout | `src/layout.js` + `src/layout.css` | Automatic on watch and live pages when `layoutEnabled` is on. |
| Custom player bar | `src/player.js` | On the YouTube player when `customControls` is on. |
| Background | `src/background.js` | MV3 service worker (Chrome) or event-page scripts (Firefox). |

---

## Feature list

### Memory and tabs

- **Per-tab estimate.** Each YouTube tab gets a memory figure in megabytes, rounded to 5 MB, minimum 8 MB (4 MB if the tab is discarded). Inputs: whether a video exists, playing, resolution bucket (720 / 1080 / 1440 / 2160), audible, live, Shorts, buffered seconds (capped), DOM-node count (capped), JS heap (capped). `domNodes` is currently always `0` from the content script, so the DOM term does not move the number.
- **Combined total and limit.** Default ceiling 1500 MB. `0` turns the ceiling off. Badge text is `N M` or `N.N G`. Color is gray, amber at 80% of the limit, red over the limit.
- **Source label.** Collection always marks `memorySource: "estimate"`. The dashboard can request the optional Chrome `processes` permission and reports whether that API exists. Measured process memory is not substituted into the tab list.
- **Open-tab count.** `tabs.query({})` counts every browser tab by id, including non-YouTube tabs. YouTube-only count is separate.
- **Ranked list.** Overview shows the heaviest open YouTube tabs. The tabs view searches and sorts by memory, oldest activity, or title.
- **Focus a tab.** Brings its window forward and activates the tab.
- **Save & close one tab.** Writes a saved-video entry and a resume position, then closes the tab. “Save & close” forces a save even when `saveOnClose` is off.
- **Save & close all.** Same for every YouTube tab. Optional confirmation (`askBeforeCloseAll`, default on).
- **Normal close still saves** when `saveOnClose` is on (default).
- **Resume rules.** A position under 5 seconds is not worth saving. A position within 3 seconds of the end is not worth saving. Resume entries older than 30 days are ignored.
- **Resume opens the video.** Reuses an already-open tab with the same video id when `resumeExistingTab` is on (default), seeks it, or creates `https://www.youtube.com/watch?v=ID&t=Ns`.
- **Saved library.** Cap 25–1000, default 300. Newest first. Duplicate video ids merge and increment `timesSaved`. Search, sort by newest, longest position, or title. Delete one, or clear all.
- **Close reasons stored on entries:** `manual`, `save-close`, `inactive`, `limit`, `close-all`, `closed`, `window-close`, `navigated`.
- **Inactivity auto-close.** Off by default. Alarm `tabyt-autoclose` fires every **2 minutes** (the dashboard copy says once a minute; the alarm period is 2). Closes at most `maxAutoClosePerRun` tabs (1–10, default 3) that have a known state older than `inactivityMinutes` (5–1440, default 30). Skips pinned, audible, or playing tabs when those protections are on (all on by default). The active tab is not given a special extra check beyond `skipPlaying` / audible / pinned; a focused playing tab is kept because it is playing.
- **Auto-close notification setting** (`autoCloseNotifications`) is stored. The alarm path increments `stats.closedTotal` and does not itself call `notifications.create`.
- **Memory-limit action** (`notify` or `close`) and **notify over limit** plus cooldown are stored and shown in Settings. No background path reads them to notify or to close tabs for the limit. Only the inactivity sweep runs.
- **History samples.** Default every 10 minutes, keep 7 days, hard cap 1500 samples. Each sample stores total MB, tab count, whether every item was `process` (it is not, today), and the top 10 tabs. Ranges in the UI: 24 hours, 7 days, all. Chart, peak, average, biggest offenders (score = sum of that video’s sample MB divided by sample count), recent readings. Clear history does not clear saved videos.
- **Stats.** `closedTotal` and `lastClosedAt` in `tabyt:stats`.
- **Toolbar badge** uses the combined total via `badgeFor`.
- **Live refresh.** Creating, removing, attaching, or detaching any tab broadcasts `STATE_CHANGED` with the open-tab count. Popup refreshes while open. Dashboard refreshes on a timer while visible (30 seconds in the popup script’s companion; dashboard uses its own visibility timer).
- **Clear YouTube HTTP cache** via `browsingData.removeCache` (since 0). Cookies are not cleared. The button label says the open YouTube tab reloads; the background handler only clears cache.
- **Export JSON** of version, time, settings, history, saved videos, and stats. Resume positions are not in the export.
- **Reset settings** or **delete all local data** (`tabyt:settings`, history, resume, saved, stats) and clear the in-memory tab map.
- **Welcome / onboarded flag.** `onboarded` is a stored boolean. The dashboard welcome slot is filled when the page is opened with `?welcome=1`.

### Watch layout

- **On by default** for paths `/watch` and `/live` only. Home, search, Shorts, and Music do not get the rail. `ytd-watch-flexy` existing in the SPA is not enough; the route must match.
- **Fixed shell.** The document does not scroll. Left column (`#primary`) holds the player plus title, channel, views, and likes. Right column is `#tabyt-rail`.
- **Early paint.** `document_start` applies `tabyt-layout-on` from `sessionStorage` key `tabyt:early-settings` before YouTube’s first paint (via `watch-loader` on watch URLs and `layout.js` on load), then replaces it when `chrome.storage.local` answers. `armWatchTransition()` retries with `requestAnimationFrame` for up to 5 s when the watch flexy shell is briefly missing. `#secondary` stays at `opacity: 0` until `tabyt-rail-ready` is set after `#tabyt-rail` mounts. Layout does **not** subscribe to YouTube SPA events; leaving a watch URL runs `hardTeardown()` from the background reinject path.
- **Tabs:** Info, Comments or Live (one discussion tab), Other, Related. The old Live tab button stays in the bar hidden. The discussion label is “Comments” or “Live”.
- **Start tab** `layoutStartTab`: info (default), comments, other, related. Value `live` is accepted by settings and mapped to the comments panel.
- **Each panel can be turned off:** `layoutInfo`, `layoutComments`, `layoutOther`, `layoutRelated`.
- **Info tab** (`renderInfoPanel`) order: **view count** and **upload date** (`readDomViewCount` / `readDomPublishedAt`, deduped via `normalizeHubViews`), **SponsorBlock** rows, optional **Chapters** (from `data-tabyt-meta` JSON), **Transcript**, **Description**. YouTube’s watch-metadata nodes (**title**, channel row, description expander, etc.) **stay in `#primary`** — TabYT does **not** move or clone them into the rail (v1.0.83 transplant reverted in v1.0.84). **Transcript** loads caption text via `captionUrl` in `data-tabyt-meta` and `CAPTION_VTT` in the service worker (`parseCaptionVtt`), rendered in `.tabyt-info-transcript` with show more when long. **Description** reads live prose with `infoDescriptionDomText()` from the expanded description DOM (`INFO_DESCRIPTION_SELECTORS` / `yt-attributed-string`), rendered in `.tabyt-desc-text` with inline link/timestamp chips; a `MutationObserver` on `ytd-watch-flexy` repaints until prose appears or the slot is empty. `data-tabyt-meta` attribute changes re-render the Info panel when it is active. `releaseInfoNativeMounts()` only runs to restore any nodes still parked from older builds.
- **SponsorBlock seek marks** (`paintSkipMarks`) draw on **both** the custom TabYT progress bar and YouTube’s native `.ytp-progress-bar` (found through open shadow roots). Marks repaint on layout sync, `data-tabyt-skips` changes, and video `loadedmetadata` / `durationchange` — not only when the Info tab or custom controls are active.
- **Skip list in Info.** When `layoutSkips` is on, a “Skipped by SponsorBlock” card lists each segment. Marks are painted on the progress bar. Chapter ticks are painted on TabYT’s bar.
- **Comments dock.** Composer (`#title`, `#simple-box`) is pinned in `.tabyt-comment-compose-zone`. Threads scroll in `.tabyt-comment-feed-zone`. The dock is remounted only when `commentDockHealthy` is false. A direct-child observer watches the panel until the dock is healthy, then disconnects. A 2.5 s interval (`syncCommentDockTimer`) repairs a broken dock, clears any leftover ambient node, and paints skip marks only while the **Comments** panel is active (not Live chat). It does not rescan authors.
- **Lazy rail panels.** `applyTabs()` updates tab chrome only. Heavy work (`renderPanel`) runs for the active tab on sync and when the user switches tabs. Inactive panels stay placeholders until opened. `panelsRendered` resets on `yt-navigate-finish`.
- **Layout sync coalescing.** After boot (outside the 5 s post-navigation fast window), layout `schedule()` debounces `sync()` to **600 ms**. `ResizeObserver` drives `scheduleFitPlayer()` (**100 ms** throttle) instead of calling `fitPlayer()` on every tick.
- **Author pills.** Under each comment author: subscriber count and video count, separated by `|`, from the public channel page (`https://www.youtube.com/{@handle|channel|c|user}?hl=en`, credentials omitted). The page sends `CHANNEL_STATS` to the background worker; fetch and HTML parsing run off the main thread. Up to **24** new channel paths per scan, **96** undecorated threads per pass, and **3** concurrent fetches. Per-page and worker caches (240 entries in the service worker; successful parses are cached even when counts are empty). Scans pause while the feed is scrolling; paints queue and flush when scrolling stops. Failed fetches retry; a dashed `…` pill shows while loading. After a successful fetch, **both** counts always render — missing or empty parsed values display as **`0`**, not as a hidden pill. Threads with no channel link still get `0 | 0` when marked done. Threads are marked `data-tabyt-author-done` only after success, no channel link, or explicit zero fallback — not after a failed fetch.
- **Comment scroll.** While the feed scrolls, `tabyt-feed-scrolling` is on `<html>` only to pause author scans; comment rows keep YouTube’s native background. Top-level threads get a faint 1px border (no fill) so replies stay borderless inside the thread. The video author’s comment is tagged `.tabyt-creator-comment` in `layout.js` (`creator-comment`, `comment-type`, or author-badge DOM). CSS and inline clears strip YouTube’s `--yt-spec-badge-chip-background` from `#header-author` (the old `:has(ytd-author-comment-badge-renderer)` rule missed live nodes) and use a hairline border only.
- **Inactive panels** use `content-visibility: hidden` and `contain-intrinsic-size: auto 480px`. Comment threads use `content-visibility: auto` and an intrinsic size of 140px.
- **Live chat.** If the discussion setting is `live`, chat is slotted into the comments panel and the comment dock is restored out of the way. If YouTube has not loaded chat, the panel says so.
- **Live videos** add class `tabyt-live-stream` from the `/live` path, `live-status` / `player-type` on `ytd-watch-flexy`, or the visible `.ytp-live-badge` inside `.ytp-time-display.ytp-live`.
- **Other videos** moves YouTube’s `#related` / secondary results into that tab.
- **Related tab** scrapes YouTube’s sidebar recommendations (`#related`, `ytd-watch-next-secondary-results-renderer`, `#secondary`) — not a separate API — then **re-sorts** them for the rail. **`currentWatchChannel()`** reads the uploader name/path from `#primary`; each card’s channel label/path and any section title (for example “More from …”) decide placement. **“More from {channel}”** lists same-channel videos first (up to 18); **“Similar to {channel}”** lists other channels YouTube suggested for this watch (up to 24). Section headings use `.tabyt-related-heading`. Clicks still delegate to YouTube’s native anchors via `nativeRelatedAnchor()` so SPA navigation stays intact.
- **Divider.** Width 280–680 px, default 420, stored as `layoutSide`. Dragging is off until `playerResize` is on (default off). `rememberLayoutSize` (default on) writes the width back. Corner radius 0–28 px, default 16, CSS variable `--tabyt-player-radius`.
- **Page motion.** `layoutMotion` (default on) keeps the long ease. Off adds `tabyt-still`. Lite glass (`tabyt-glass-lite`) turns on when motion is off, `prefers-reduced-motion`, `prefers-reduced-transparency`, hardware concurrency ≤ 4, device memory ≤ 4 GB, or save-data / 2G. No CSS `blur()` is applied. `--tabyt-glass-blur` stays `0`. Dashboard and popup `backdrop-filter` values are `none`.
- **Fullscreen.** Class `tabyt-fullscreen` is toggled from the fullscreen events. Layout fit is skipped so the browser sizes the player. The class replaces `:has(:fullscreen)` so style recalc does not scan the document.
- **Player fit.** `ResizeObserver` on `#primary` and `#below` calls `scheduleFitPlayer()` (100 ms throttle). The player frame uses the full width and height available above `#below` (no side gutters). The main video uses `object-fit: cover`; `enforceVideoFill()` writes inline `object-fit`, inset, and size on the video and zeros padding-top on `#movie_player`, `.html5-video-player`, and `.html5-video-container`. Pixel `width` / `height` attributes are removed from the `<video>`. `#player` uses `margin: 0` (not centered). Inline sizes are backed up and removed when the layout turns off or you leave the watch page.
- **Player poster.** On navigation and reload, `#tabyt-player-poster` inside `#player` shows the video thumbnail (`hqdefault` from the watch id) at the same width and height as the fitted player box, with `object-fit: cover` and the same corner radius. The real `<video>` stays at `opacity: 0` until `readyState` reaches `HAVE_FUTURE_DATA` or a `canplay` / `playing` event. Then `tabyt-player-ready` fades the poster out over about 160 ms. `emptied` / `loadstart` arms the poster again so swaps between videos do not twitch the layout.
- **Ambient glow.** Does not run in v1.0.63. This is a performance test. `layoutAmbient` is still stored (default true) and still appears in Settings, but `syncGlow()` never copies a video frame, never creates a canvas, and removes `#tabyt-ambient` plus the `tabyt-ambient` class. The player’s large drop shadow is `none`. Turning the setting on does not start a glow.
- **Layout sync** runs on navigation, resize, popstate, settings changes, and `data-tabyt-meta` / `data-tabyt-skips` attribute changes. It does not subscribe to every comment mutation. After boot, syncs coalesce over **600 ms**. For five seconds after navigation start or finish, syncs stay immediate.

### Player bar (`customControls`, default on)

When on, hides YouTube’s `.ytp-chrome-bottom`, `.ytp-gradient-bottom`, and `.ytp-chrome-top` with inline `display: none !important` and `html.tabyt-custom-controls` CSS. `syncNativeChrome()` is the only path that toggles native chrome; turning custom controls off removes the TabYT bar, drops `tabyt-custom-controls`, and strips the inline `display` overrides so YouTube’s controls work again. Media `loadstart` / `canplay` handlers no longer force-hide native chrome when custom controls are off. Does not create a second video element.

Bar contents:

- Scrubber with buffered, played, knob, hover time, A–B range.
- Play / pause, −10 s, +10 s.
- A, B, and × for a loop. If B is set before A, the points swap. Loop restarts when playback reaches B. Cleared on navigation.
- Time, or `LIVE · time` when duration is infinity.
- Mute, volume slider 0–100.
- Speed cycle: 1, 1.25, 1.5, 1.75, 2, 0.75, 0.5. Clamped 0.25–2 if set directly.
- Quality opens YouTube’s own quality menu.
- CC toggles YouTube’s captions button.
- AU opens YouTube’s audio-track menu.
- Theater clicks YouTube’s theater button. There is no forced-theater setting.
- Fullscreen clicks YouTube’s fullscreen button, or uses the player element’s Fullscreen API.

The bar auto-hides after 3 seconds unless the pointer, focus, or an active drag is on it. `syncBarTimer()` updates the bar once a second only while `customControls` is on; the interval is cleared when custom controls are off. Rebind runs every 4 seconds and only rebuilds the bar if it was detached. Shadow lookup stays inside `ytd-player` and `#movie_player` (budget 24 hosts) and is cached for 12 seconds. Closed shadow roots use `chrome.dom.openOrClosedShadowRoot` where the browser provides it.

### Keyboard (`playerKeyboard`, default on)

Ignored while focus is in an input, textarea, select, contenteditable, or a comment box.

| Key | Action |
| --- | --- |
| Space, K | Play / pause |
| J | −10 s |
| L | +10 s |
| Left / Right | −5 s / +5 s |
| M | Mute |
| F | Fullscreen |
| T | Theater |
| C | Captions |
| I | Picture-in-picture |
| Comma, `<` | One frame back (1/30 s) |
| Period, `>` | One frame forward |
| `?` | Shortcut card on the player |

### Playback memory and auto-skip

- **`playerRememberPlayback`** (default on) stores `{ volume, playbackRate, muted }` in `chrome.storage.local` key `tabyt:playback` and mirrors it in `sessionStorage` under the same key so the content script can restore synchronously. Volume and rate are written on `volumechange` and `ratechange`. On each new `<video>` bind, `loadstart`, `emptied`, SPA `yt-navigate-finish`, and reinject/rebind, TabYT applies the cached level immediately (not only on `loadedmetadata`) so navigation does not flash at 100%. If you reload the extension while a YouTube tab stays open, `player.js` stops its timers and skips further `chrome.storage` calls (session mirror still works until you refresh the tab).
- **`playerAutoSkip`** (default off) seeks to the end of a SponsorBlock segment when current time is inside it (0.05 s after the start, 0.15 s before the end). Each segment is skipped once per visit until time leaves it. Requires skip data from `layoutSkips`.

### SponsorBlock data

- Opt-in via `layoutSkips` (default on). When off, nothing is requested and any cached rows for the session are cleared on the next settings change.
- Video id is SHA-256 hashed in the page. Only the first 4 hex characters are sent.
- Fetch happens in the background worker: `GET https://sponsor.ajay.app/api/skipSegments/{prefix}`. The content script does not `fetch` that URL.
- Rows are matched to `videoID`. Actions kept: `skip` and `full`. Categories: sponsor, selfpromo, interaction, intro, outro, preview, music_offtopic, filler, exclusive_access. Unknown categories display as Sponsor. Up to 40 videos are cached in the page.
- SponsorBlock’s GPL client is not included.

### Page data (MAIN world)

`src/page-data.js` runs in the page world, reads `ytInitialPlayerResponse` and `ytInitialData`, and writes JSON onto `<html data-tabyt-meta>`. It polls every 200 ms up to 15 times, and again on `yt-navigate-finish` and `yt-page-data-updated`. It deletes `window.TabYTCore` after taking `extractWatchMeta`, so the page does not keep the helper. No network.

### Activity reporting

`src/content.js` sends `ACTIVITY` at most every 45 seconds on pointer or key, and immediately on load, navigation, play, and becoming visible. `CHECKPOINT` every 60 seconds while a video is playing or the tab is visible, on pause (after 300 ms), on hide-to-visible, and on `pagehide`. Checkpoints with a position over 5 seconds update `tabyt:resume` and may record a history sample if the sample interval has elapsed. Navigation is also polled every 2 seconds because YouTube’s SPA does not always change `location` in a way the listener sees first.

Resume toast: “Resumed at M:SS”, top-right, about 4.2 seconds. Seek waits up to 8 seconds for a `<video>`, then sets `currentTime` if it differs by more than 2 seconds. Target is clamped to duration − 1.5 seconds.

---

## Settings (complete)

Stored under `tabyt:settings`. Unknown keys are dropped. Booleans accept `true`, `"true"`, `1`, `"1"`.

| Key | Default | Range / values | What it does |
| --- | --- | --- | --- |
| `autoClose` | false | bool | Inactivity sweep. |
| `inactivityMinutes` | 30 | 5–1440 | Idle time before auto-close. |
| `skipPinned` | true | bool | Protect pinned tabs. |
| `skipAudible` | true | bool | Protect audible tabs. |
| `skipPlaying` | true | bool | Protect playing tabs. |
| `maxAutoClosePerRun` | 3 | 1–10 | Cap per alarm. |
| `autoCloseNotifications` | true | bool | Stored. Not sent by the alarm handler. |
| `memoryLimitMB` | 1500 | 0–65536 | Ceiling for the badge and charts. 0 disables it. |
| `notifyOverLimit` | true | bool | Stored. No notifier reads it. |
| `memoryAction` | `notify` | `notify`, `close` | Stored. Limit close is not implemented. |
| `notifyCooldownMinutes` | 60 | 5–1440 | Stored for the unimplemented limit alert. |
| `historySampleMinutes` | 10 | 1–60 (UI offers 5, 10, 30, 60) | Minimum gap between history points. |
| `historyRetentionDays` | 7 | 1–30 (UI offers 1, 7, 14, 30) | Drop older samples. |
| `maxSavedVideos` | 300 | 25–1000 | Saved-library cap. |
| `askBeforeCloseAll` | true | bool | Confirm bulk close. |
| `saveOnClose` | true | bool | Save on ordinary close. Forced saves ignore this. |
| `resumeExistingTab` | true | bool | Focus an open duplicate instead of a new tab. |
| `onboarded` | false | bool | Welcome-flow flag. |
| `layoutEnabled` | true | bool | Watch shell. |
| `layoutInfo` | true | bool | Info tab. |
| `layoutComments` | true | bool | Discussion tab. |
| `layoutOther` | true | bool | Other-videos tab. |
| `layoutRelated` | true | bool | Related tab. |
| `layoutChat` | true | bool | Stored. The rail uses `layoutDiscussion`, not this flag. |
| `layoutLive` | true | bool | Stored. Same as above. |
| `layoutDiscussion` | `comments` | `comments`, `live` | Which list the discussion tab shows. |
| `layoutAmbient` | true | bool | Stored. The frame glow does not run in v1.0.63. |
| `layoutSkips` | true | bool | SponsorBlock lookup and marks. |
| `playerResize` | false | bool | Show the divider. |
| `rememberLayoutSize` | true | bool | Persist `layoutSide`. |
| `layoutSide` | 420 | 280–680 | Rail width in px. |
| `layoutRadius` | 16 | 0–28 | Player corner radius. |
| `layoutMotion` | true | bool | Easing. Off also forces lite glass. |
| `layoutStartTab` | `info` | info, comments, other, related, live | First rail tab. |
| `customControls` | true | bool | TabYT bar. |
| `playerAutoSkip` | false | bool | Seek over sponsor segments. |
| `playerRememberPlayback` | true | bool | Volume and speed. |
| `playerKeyboard` | true | bool | Shortcuts. |

Presets in the dashboard: memory 1024 / 2048 / 4096 / 0 MB; inactivity 15 / 30 / 60 / 120 minutes.

---

## Storage keys

| Key | Contents |
| --- | --- |
| `tabyt:settings` | The table above. |
| `tabyt:history` | Sample array. |
| `tabyt:resume` | Map of video id → `{ position, savedAt }`. |
| `tabyt:saved` | Saved-video array. |
| `tabyt:stats` | `{ closedTotal, lastClosedAt }`. |
| `tabyt:playback` | `{ volume, playbackRate, muted }`. Mirrored in `sessionStorage` for synchronous restore on navigation. Not cleared by export or by “delete all” (delete-all removes the five local keys above; playback is a sixth key and is left behind). |
| `tabyt:early-settings` | `sessionStorage` snapshot for first paint. |

---

## Messages

Extension pages may send: `GET_OVERVIEW`, `GET_HISTORY`, `CLEAR_HISTORY`, `GET_SETTINGS`, `SET_SETTINGS`, `UPDATE_SETTINGS`, `GET_CAPABILITIES`, `GET_SAVED`, `CLEAR_SAVED`, `DELETE_SAVED`, `RESTORE_VIDEO`, `CLOSE_TAB`, `CLOSE_ALL`, `FOCUS_TAB`, `OPEN_DASHBOARD`, `RESET_DATA`, `EXPORT_DATA`, `CLEAR_YOUTUBE_CACHE`.

YouTube content scripts may send: `PING`, `GET_TAB_STATE`, `GET_ALL_STATES`, `ACTIVITY`, `CHECKPOINT`, `GET_RESUME`, `CLEAR_RESUME`, `CHANNEL_STATS`, `SPONSOR_SKIP_SEGMENTS`. `CHANNEL_STATS` accepts `{ path }` (encoded channel path) and returns `{ ok, stats: { name, subs, videos } }`.

The background may send to a tab: `SEEK` `{ position, announce }`, `GET_TAB_STATE`, `PING`.

Broadcast: `STATE_CHANGED` `{ reason: "tabs", count, browser }`.

A page action from a YouTube sender is rejected. A sender that is neither an extension page nor a YouTube tab is rejected.

---

## Permissions

| Permission | Use |
| --- | --- |
| `storage` | All local keys. |
| `alarms` | Auto-close every 2 minutes. |
| `notifications` | Declared for alerts. The inactivity sweep does not post one. |
| `scripting` | Reconnect to YouTube tabs that were already open. |
| `browsingData` | Clear HTTP cache. |
| Hosts: YouTube desktop, mobile, music, bare domain | Content scripts and tab queries. |
| `https://sponsor.ajay.app/*` | Skip-segment lookup. |
| Optional `processes` | Requested from the dashboard. Not applied to the numbers. |

Content Security Policy on extension pages: `script-src 'self'; object-src 'self'`.

---

## Network

| Call | When | What leaves the browser |
| --- | --- | --- |
| SponsorBlock skip segments | `layoutSkips` on, watch or live, uncached video | 4-character SHA-256 prefix. Not the video id. |
| Public channel page | Author pill scan, uncached path | Background `GET https://www.youtube.com/{path}?hl=en` without cookies. Parsed with `parseChannelStats` in `lib/core.js`. |
| Thumbnail URLs | Saved cards and tab rows | `https://i.ytimg.com/vi/{id}/hqdefault.jpg` from the background helper, `mqdefault.jpg` from core. The browser loads them as images. |
| Nothing else | — | No analytics, no InnerTube client, no youtubei.js. |

---

## Architecture

```
manifests/chrome.json     MV3 service worker
manifests/firefox.json    MV3 background scripts, gecko id tabyt@extension.local
scripts/make-icons.mjs    PNG icons, no image library
scripts/build.mjs         copies src/ to dist/chrome and dist/firefox, stamps version, writes root manifest.json for unpacked loads
scripts/verify.mjs        syntax, no eval, network allowlist, manifest match
src/lib/core.js           pure helpers, UMD, TabYTCore
src/lib/dom.js            open-shadow queryDeep and gatherShadowScopes (layout deepFind uses queryDeep; the player does not walk the document)
src/background.js         storage, alarms, messages
src/content.js            player state, resume seek, toasts
src/page-data.js          MAIN world JSON reader
src/layout.js             rail, description, comments, fit (glow removed in v1.0.63)
src/layout.css            watch-page CSS, gated by html.tabyt-layout-on
src/player.js             native video control plus YouTube menus
src/authors.js            comment counts
src/sponsor.js            hash prefix and segment publish
src/ui/                   popup, dashboard, common.js (icons, debounce, toasts, send)
test/core.test.mjs        node:test, 34 tests
```

Load order in the isolated world: `core.js`, `dom.js`, `content.js`, `player.js`, `authors.js`, `layout.js`, `sponsor.js`, plus `layout.css`, all at `document_start`, top frame only.

Firefox background loads `lib/core.js` then `background.js`. Chrome’s service worker is `background.js` alone; it duplicates the helpers it needs instead of importing core.

`estimateMemory` exists twice (core and background) and is kept in sync by hand. Background thumbnails use `hqdefault`; core uses `mqdefault`.

---

## Memory formula (the actual weights)

Start at 80 MB.

- No video: +25, then +10 more at the end.
- Has video, paused: +30, plus +70.
- Has video, playing: +80, plus +70, plus +20 if `playing` is set again.
- Height ≥ 2160: +95; ≥ 1440: +65; ≥ 1080: +40; ≥ 720: +25; otherwise if height > 0: +12.
- Audible +6, live +20, Short +6.
- Buffered seconds × 0.25, cap 70.
- DOM nodes / 180, cap 55 (currently 0).
- JS heap MB × 0.8, cap 100.
- Discarded tab: return 4 and skip the rest.
- Round to the nearest 5, floor 8.

Busy playing 1080p is on the order of a few hundred MB, not a process measurement.

---

## What it refuses

- A second `<video>` or the IFrame Player API.
- youtubei.js, transcripts, or live chat through InnerTube.
- WebGL glow, `getImageData`, or a glow settings catalog.
- SponsorBlock, Return YouTube Dislike, or DeArrow source code.
- Runtime libraries from a CDN.
- Forced theater mode.
- Virtualizing `ytd-comment-*` with a windowing library.
- `backdrop-filter` blur. Watch-page, dashboard, and popup backdrops are `none`. The frame glow does not run in v1.0.63.

---

## Build and checks

Node.js 20+.

```
npm test          node --test test/*.test.mjs
npm run icons     regenerate src/icons
npm run build     icons, dist/chrome, dist/firefox, verify
npm run package   build plus dist/tabyt-chrome-v<version>.zip and the Firefox zip
npm run verify    manifests, syntax, hosts, no eval
```

Unpacked Chrome load: the project folder after `npm run build` (root `manifest.json` points at `src/`). Firefox temporary add-on: `manifest.json` or `dist/firefox/manifest.json`.

Versions that must match: `package.json`, both manifests, `src/lib/core.js` `VERSION`, `src/background.js` `VERSION`, the README badge. Dashboard and popup footers still display a hardcoded `v1.0.18` string in the HTML; the sidebar script may overwrite it at runtime from `TabYTCore.VERSION`.

**Change history:** Every shipped batch is appended to [`CHANGELOG.md`](CHANGELOG.md) (date/time UTC, version, why, what, files). The Cursor rule `.cursor/rules/update-changelog.mdc` requires a new entry in the same commit as the code.

---

## Known gaps (code vs. UI copy)

- Memory-limit notifications and “close least recently used tabs” are settings only.
- Auto-close notifications are a setting only.
- Process-memory readings are a permission and a capability flag only. Numbers stay estimates.
- `layoutChat` and `layoutLive` are unused by the rail.
- `tabyt:playback` survives “delete all local data”.
- Alarm period is 2 minutes; several help strings say one minute.
- Popup help says there are no network requests. Channel-stat fetches and SponsorBlock lookups still run when those features are on.
- `domNodes` no longer reflects page size, so that term of the estimate is idle.
- Chrome may deprecate `position-visibility: anchors-visible` in the console on YouTube watch pages. TabYT does not set that property; use `anchor-visible` if it is ever added here.
