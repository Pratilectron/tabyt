import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const core = require("../src/lib/core.js");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("normalizeSettings returns defaults and clamps numbers", () => {
  const defaults = core.normalizeSettings({});
  assert.equal(defaults.autoClose, false);
  assert.equal(defaults.memoryLimitMB, 1500);
  assert.equal(defaults.layoutEnabled, true);
  assert.equal(defaults.layoutInfo, true);
  assert.equal(defaults.layoutComments, true);
  assert.equal(defaults.layoutOther, true);
  assert.equal(defaults.layoutRelated, true);
  assert.equal(defaults.layoutAmbient, true);
  assert.equal(defaults.layoutSkips, true);
  assert.equal(defaults.rememberLayoutSize, true);
  assert.equal(defaults.layoutSide, 420);
  assert.equal(defaults.layoutRadius, 16);
  assert.equal(defaults.layoutMotion, true);
  assert.equal(defaults.layoutStartTab, "info");
  assert.equal(defaults.layoutDiscussion, "comments");
  const shaped = core.normalizeSettings({ layoutSide: 900, layoutRadius: -4, layoutStartTab: "nope", layoutDiscussion: "nope" });
  assert.equal(shaped.layoutSide, 680);
  assert.equal(shaped.layoutRadius, 0);
  assert.equal(shaped.layoutStartTab, "info");
  assert.equal(shaped.layoutDiscussion, "comments");
  const channel = core.parseChannelStats([
    '"channelMetadataRenderer":{"title":"Top5s"}',
    '"subscriberCountText":{"accessibility":{"accessibilityData":{"label":"1.49 thousand subscribers"}}',
    '"videoCountText":{"runs":[{"text":"21"'
  ].join(""));
  assert.deepEqual(channel, { name: "Top5s", subs: "1.49K", videos: "21" });
  const header = core.parseChannelStats([
    '"pageHeaderViewModel":{"title":{"dynamicTextViewModel":{"text":{"content":"Top5s"',
    '"metadataRows":[{"metadataParts":[{"text":{"content":"@Top5s"}}]},{"metadataParts":[{"text":{"content":"46.8M subscribers"}},{"text":{"content":"1.7K videos"}}]}]'
  ].join(""));
  assert.deepEqual(header, { name: "Top5s", subs: "46.8M", videos: "1.7K" });
  assert.equal(defaults.inactivityMinutes, 30);
  assert.equal(defaults.maxSavedVideos, 300);

  const clamped = core.applySettings(defaults, {
    inactivityMinutes: 1,
    maxAutoClosePerRun: 50,
    memoryAction: "explode",
    badKey: true
  });
  assert.equal(clamped.settings.inactivityMinutes, 5);
  assert.equal(clamped.settings.maxAutoClosePerRun, 10);
  assert.equal(clamped.settings.memoryAction, "notify");
  assert.equal(clamped.settings.badKey, undefined);
  assert.ok(clamped.errors.some((error) => error.includes("memoryAction")));

  const booleans = core.applySettings(defaults, { autoClose: "true", skipPinned: 1 });
  assert.equal(booleans.settings.autoClose, true);
  assert.equal(booleans.settings.skipPinned, true);
});

test("YouTube URLs are limited to the supported hosts", () => {
  assert.equal(core.isYouTubeUrl("https://www.youtube.com/watch?v=abc123"), true);
  assert.equal(core.isYouTubeUrl("http://youtube.com/"), true);
  assert.equal(core.isYouTubeUrl("https://m.youtube.com/watch?v=abc123"), true);
  assert.equal(core.isYouTubeUrl("https://music.youtube.com/watch?v=abc123"), true);
  assert.equal(core.isYouTubeUrl("https://gaming.youtube.com/watch?v=abc123"), false);
  assert.equal(core.isYouTubeUrl("https://youtube.com.evil.test/"), false);
  assert.equal(core.isYouTubeUrl("https://youtu.be/abc123"), true);
  assert.equal(core.isYouTubeUrl("ftp://youtube.com/watch?v=abc123"), false);
  assert.equal(core.isYouTubeUrl(null), false);
});

test("isWatchUrl limits layout to watch and live routes", () => {
  assert.equal(core.isWatchUrl("https://www.youtube.com/watch?v=abc123"), true);
  assert.equal(core.isWatchUrl("https://www.youtube.com/live/abc123"), true);
  assert.equal(core.isWatchUrl("https://www.youtube.com/"), false);
  assert.equal(core.isWatchUrl("https://www.youtube.com/feed/subscriptions"), false);
  assert.equal(core.isWatchUrl(null), false);
});

test("parseVideoId handles watch, shorts, live and embeds", () => {
  assert.equal(core.parseVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(core.parseVideoId("https://www.youtube.com/watch/?v=dQw4w9WgXcQ&t=20"), "dQw4w9WgXcQ");
  assert.equal(core.parseVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(core.parseVideoId("https://www.youtube.com/live/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(core.parseVideoId("https://www.youtube.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(core.parseVideoId("https://www.youtube.com/playlist?list=PL123"), null);
  assert.equal(core.parseVideoId("https://www.youtube.com/watch?v=short"), null);
  assert.equal(core.parseVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(core.parseVideoId("https://example.com/watch?v=dQw4w9WgXcQ"), null);
});

test("watchUrl carries an optional timestamp", () => {
  assert.equal(core.watchUrl("dQw4w9WgXcQ", 0), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(core.watchUrl("dQw4w9WgXcQ", 95.8), "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=95s");
  assert.equal(core.watchUrl(null, 10), "https://www.youtube.com/");
});

test("cleanTitle removes suffixes, prefixes and whitespace", () => {
  assert.equal(core.cleanTitle("(3) A video - YouTube"), "A video");
  assert.equal(core.cleanTitle("  A   spaced\ttitle  "), "A spaced title");
  assert.equal(core.cleanTitle(""), "");
  assert.equal(core.cleanTitle(null), "");
});

test("duration and memory formatting is readable", () => {
  assert.equal(core.formatDuration(0), "0:00");
  assert.equal(core.formatDuration(65), "1:05");
  assert.equal(core.formatDuration(3661), "1:01:01");
  assert.equal(core.formatDuration(-4), "—");
  assert.equal(core.formatMemory(0), "0 MB");
  assert.equal(core.formatMemory(512), "512 MB");
  assert.equal(core.formatMemory(1536), "1.5 GB");
  assert.equal(core.formatMemory(4096), "4 GB");
});

test("badgeFor reflects the limit", () => {
  assert.deepEqual(core.badgeFor(0, 1500), { text: "", color: "#5b5b66" });
  assert.equal(core.badgeFor(1200, 1500).color, "#b45309");
  assert.equal(core.badgeFor(1600, 1500).color, "#d92d20");
  assert.equal(core.badgeFor(2048, 0).text, "2G");
});

test("estimateMemory is stable and responds to quality and playback", () => {
  const base = core.estimateMemory({ videoId: "dQw4w9WgXcQ", videoHeight: 720 });
  const hd = core.estimateMemory({ videoId: "dQw4w9WgXcQ", videoHeight: 2160, playing: true, bufferedSeconds: 300 });
  assert.ok(base >= 8);
  assert.ok(hd > base);
  assert.equal(core.estimateMemory({ discarded: true }), 4);
  assert.equal(core.estimateMemory({ videoHeight: 720 }), base);
  assert.equal(core.estimateMemory({ videoHeight: 720 }) % 5, 0);
});

test("busy playing tabs estimate at browser process scale", () => {
  const busy = core.estimateMemory({
    videoId: "dQw4w9WgXcQ",
    videoHeight: 2160,
    playing: true,
    audible: true,
    bufferedSeconds: 300,
    domNodes: 20000,
    jsHeapMB: 150
  });
  assert.ok(busy >= 550 && busy <= 650, `busy tab estimate was ${busy} MB`);
  assert.equal(busy % 5, 0);

  const background = readFileSync(join(root, "src", "background.js"), "utf8");
  assert.match(background, /estimateMemory,/);
  const coreSource = readFileSync(join(root, "src", "lib", "core.js"), "utf8");
  assert.match(coreSource, /var mb = 80;/);
  assert.match(coreSource, /s\.playing \? 80 : 30/);
  assert.match(coreSource, /\* 0\.25, 0, 70/);
  assert.match(coreSource, /\* 0\.8, 0, 100/);
  assert.doesNotMatch(coreSource, /\* 0\.35, 0, 60/);
});

test("makeHistorySample keeps the top ten tabs and totals", () => {
  const tabs = Array.from({ length: 14 }, (_value, index) => ({
    tabId: index,
    videoId: `video${index}`,
    title: `Tab ${index}`,
    memoryMB: index * 10,
    memorySource: "estimate"
  }));
  const sample = core.makeHistorySample(tabs, 1000);
  assert.equal(sample.t, 1000);
  assert.equal(sample.count, 14);
  assert.equal(sample.total, 910);
  assert.equal(sample.tabs.length, 10);
  assert.equal(sample.tabs[0].memoryMB, 130);
  assert.equal(sample.precise, false);
});

test("history pruning respects retention and sample cap", () => {
  const day = 24 * 60 * 60 * 1000;
  const now = 10 * day;
  const samples = [
    { t: now - 9 * day, total: 10 },
    { t: now - 2 * day, total: 20 },
    { t: now - day, total: 30 },
    { t: now, total: 40 }
  ];
  const pruned = core.pruneHistory(samples, now, 7, 100);
  assert.deepEqual(pruned.map((sample) => sample.total), [20, 30, 40]);

  const capped = core.pruneHistory(samples, now, 30, 50);
  assert.equal(capped.length, 4);
});

test("upsertSaved merges duplicates and caps the list", () => {
  const first = core.upsertSaved([], {
    videoId: "abc123",
    title: "First",
    position: 20,
    savedAt: 1000
  }, 25);
  assert.equal(first.length, 1);
  assert.equal(first[0].timesSaved, 1);

  const second = core.upsertSaved(first, {
    videoId: "abc123",
    title: "Updated",
    position: 50,
    savedAt: 2000
  }, 25);
  assert.equal(second.length, 1);
  assert.equal(second[0].title, "Updated");
  assert.equal(second[0].position, 50);
  assert.equal(second[0].timesSaved, 2);
  assert.equal(second[0].firstSavedAt, 1000);

  const many = Array.from({ length: 30 }, (_value, index) => ({
    videoId: `v${index}`,
    savedAt: index
  }));
  assert.equal(core.upsertSaved(many, {}, 25).length, 30);
  const limited = core.upsertSaved(many, { videoId: "new", savedAt: 100 }, 25);
  assert.equal(limited.length, 25);
  assert.equal(limited[0].videoId, "new");
});

test("summarizeHistory and topOffenders aggregate samples", () => {
  const samples = [
    { t: 1000, total: 100, count: 2, tabs: [{ videoId: "a", title: "A", memoryMB: 60 }, { videoId: "b", title: "B", memoryMB: 40 }] },
    { t: 2000, total: 300, count: 3, tabs: [{ videoId: "a", title: "A", memoryMB: 200 }, { videoId: "c", title: "C", memoryMB: 100 }] }
  ];
  const summary = core.summarizeHistory(samples);
  assert.equal(summary.count, 2);
  assert.equal(summary.avgMB, 200);
  assert.equal(summary.peakMB, 300);
  assert.equal(summary.lastMB, 300);

  const offenders = core.topOffenders(samples, 3);
  assert.equal(offenders[0].videoId, "a");
  assert.equal(offenders[0].peakMB, 200);
  assert.equal(offenders[0].appearances, 2);
});

test("downsample preserves the requested point count and peak", () => {
  const samples = Array.from({ length: 1000 }, (_value, index) => ({
    t: index * 1000,
    total: index,
    count: index % 5
  }));
  const points = core.downsample(samples, 50);
  assert.equal(points.length, 50);
  assert.equal(points[49].peak, 999);
  assert.ok(points[49].t > points[0].t);
  assert.equal(core.downsample([{ t: 5, total: 10, count: 1 }], 20).length, 1);
});

test("labels and resume heuristics", () => {
  assert.equal(core.reasonLabel("inactive"), "Auto-closed after inactivity");
  assert.equal(core.reasonLabel("manual"), "Closed manually");
  assert.equal(core.reasonLabel("unknown"), "Saved");
  assert.equal(core.videoStillWorthResuming(10, 100), true);
  assert.equal(core.videoStillWorthResuming(4, 100), false);
  assert.equal(core.videoStillWorthResuming(99, 100), false);
});

test("canAutoClose enforces inactivity and protection rules", () => {
  const now = 10 * 60 * 60 * 1000;
  const base = {
    tabId: 1,
    lastActive: now - 31 * 60 * 1000,
    status: "complete",
    active: false,
    pinned: false,
    audible: false,
    playing: false,
    discarded: false
  };
  const settings = core.normalizeSettings({ inactivityMinutes: 30 });

  assert.equal(core.canAutoClose(base, settings, now), true);
  assert.equal(core.canAutoClose({ ...base, lastActive: now - 60 * 1000 }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, active: true }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, incognito: true }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, pinned: true }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, pinned: true }, core.normalizeSettings({ skipPinned: false }), now), true);
  assert.equal(core.canAutoClose({ ...base, audible: true }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, audible: true }, core.normalizeSettings({ skipAudible: false }), now), true);
  assert.equal(core.canAutoClose({ ...base, playing: true }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, playing: true }, core.normalizeSettings({ skipPlaying: false }), now), true);

  assert.equal(core.canAutoClose({ ...base, status: "loading" }, settings, now), false);
  assert.equal(core.canAutoClose({ ...base, status: "loading", discarded: true }, settings, now), true);
  assert.equal(core.canAutoClose({ ...base, status: undefined }, settings, now), true);

  /* The threshold is clamped to the 5 minute minimum. */
  assert.equal(core.canAutoClose({ ...base, lastActive: now - 6 * 60 * 1000 }, core.normalizeSettings({ inactivityMinutes: 5 }), now), true);
  assert.equal(core.canAutoClose({ ...base, lastActive: now - 4 * 60 * 1000 }, core.applySettings(settings, { inactivityMinutes: 1 }).settings, now), false);
  assert.equal(core.canAutoClose(null, settings, now), false);
});

test("background listener keeps the message channel open synchronously", () => {
  const source = readFileSync(join(root, "src", "background.js"), "utf8");
  assert.doesNotMatch(source, /return\s+handleMessage\s*\(/);
  assert.match(source, /handlePageMessage\(message\)\s*\.then\(\(response\) => sendResponse\(response\)\)/);
  assert.match(source, /PAGE_ACTIONS\.has\(message\.type\) && !isExtensionPage\(sender\)/);
  assert.match(source, /isYouTubeContentSender\(sender\)/);
  assert.match(source, /return true;\s*\n\}\);/);
  assert.doesNotMatch(source, /\*:\/\/\*\.youtube\.com/);
});

test("open tab count is queried live and pushed to open UI pages", () => {
  const source = readFileSync(join(root, "src", "background.js"), "utf8");
  assert.match(source, /function countOpenTabs\(tabs\)/);
  assert.match(source, /const ids = new Set\(\)/);
  assert.match(source, /async function queryOpenTabs\(\)/);
  assert.match(source, /api\.tabs\.query\(\{\}\)/);
  assert.match(source, /browserTabCount = countOpenTabs\(await queryOpenTabs\(\)\)/);
  assert.match(source, /api\.tabs\.onCreated\.addListener\(scheduleTabCountRefresh\)/);
  assert.match(source, /api\.tabs\.onRemoved\.addListener/);
  assert.match(source, /api\.tabs\.onAttached\.addListener\(scheduleTabCountRefresh\)/);
  assert.match(source, /api\.tabs\.onDetached\.addListener\(scheduleTabCountRefresh\)/);
  assert.match(source, /type: "STATE_CHANGED"/);
  assert.match(source, /function detectBrowser\(\)/);
  assert.match(source, /browser: detectBrowser\(\)/);

  const popup = readFileSync(join(root, "src", "ui", "popup.js"), "utf8");
  assert.match(popup, /Number\(totals\.browserTabCount\)/);
  assert.match(popup, /ui\.browserLabel\(capabilities\.browser\)/);

  const dashboard = readFileSync(join(root, "src", "ui", "dashboard.js"), "utf8");
  assert.match(dashboard, /Number\(totals\.browserTabCount\)/);
  assert.match(dashboard, /els\.statTabs\.textContent = String\(browserCount\)/);
  assert.doesNotMatch(dashboard, /els\.statTabs\.textContent = String\(tabs\.length\)/);

  const common = readFileSync(join(root, "src", "ui", "common.js"), "utf8");
  assert.match(common, /function browserLabel\(value\)/);
});

test("player settings defaults and resizing cleanup", () => {
  const defaults = core.normalizeSettings({});
  assert.equal(defaults.playerResize, false);
  assert.equal(defaults.customControls, true);
  assert.equal(defaults.playerAutoSkip, false);
  assert.equal(defaults.playerRememberPlayback, true);
  assert.equal(defaults.playerKeyboard, true);

  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  const fit = layout.slice(layout.indexOf("function posterThumbUrl"), layout.indexOf("function observePrimary"));
  assert.match(fit, /function clearPlayerBox\(\)/);
  assert.match(fit, /removeProperty\("--ytd-watch-flexy-player-width"\)/);
  assert.match(fit, /removeProperty\("--ytd-watch-flexy-player-height"\)/);
  assert.match(fit, /classList\.add\("tabyt-player-fit"\)/);
  assert.match(fit, /availH/);
  assert.match(fit, /targetH = availH/);
  assert.doesNotMatch(fit, /video\.videoWidth/);
  assert.match(fit, /function updatePlayerPoster\(\)/);
  assert.match(fit, /function enforceVideoFill\(video\)/);
  assert.doesNotMatch(fit, /video\.videoWidth/);
  assert.doesNotMatch(fit, /if \(!settings\.playerResize\)/);

  const player = readFileSync(join(root, "src", "player.js"), "utf8");
  assert.match(player, /core\.normalizeSettings\(raw\)/);
});

test("ambient background layers behind a cover-filled video", () => {
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /#tabyt-ambient\s*\{[^}]*position:\s*fixed\s*!important/s);
  assert.match(css, /#tabyt-ambient\s*\{[^}]*z-index:\s*0\s*!important/s);
  assert.match(css, /#tabyt-ambient canvas\s*\{[^}]*object-fit:\s*cover\s*!important/s);
  assert.match(css, /#tabyt-ambient canvas\s*\{[^}]*filter:\s*none\s*!important/s);
  /* The page glow is invisible unless YouTube's opaque boxes are made transparent. */
  assert.match(css, /tabyt-ambient ytd-watch-flexy #player[^}]*background:\s*transparent\s*!important/s);
  assert.match(css, /video\.html5-main-video\s*\{[^}]*object-fit:\s*cover\s*!important/s);
  assert.match(css, /#tabyt-player-poster/);
  assert.match(css, /tabyt-player-poster:not\(\.tabyt-player-ready\)/);
  assert.match(css, /\.html5-video-player\s*\{[^}]*padding-top:\s*0\s*!important/s);
  assert.match(css, /img,\s*\nhtml\.tabyt-layout-on\.tabyt-ambient ytd-thumbnail/);
  assert.match(css, /-webkit-mask-image:\s*radial-gradient/);
  assert.match(css, /border-radius:\s*var\(--tabyt-player-radius, 16px\)\s*!important/);
  assert.doesNotMatch(css, /rgba\(15,\s*15,\s*15,\s*0\.78\)/);

  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function persistSide\(px\)/);
  assert.match(layout, /rememberLayoutSize/);
  assert.match(css, /engagement-panel-comments-section/);
  assert.match(layout, /ytd-comments#comments/);
  assert.match(layout, /function mountCommentDock\(panel\)/);
  assert.doesNotMatch(layout, /slot\(engagement/);
  assert.match(layout, /ytp-time-display\.ytp-live \.ytp-live-badge/);
  assert.match(layout, /layoutDiscussion === "live"/);
  assert.match(layout, /tabyt-chapter-thumb/);
  assert.match(layout, /function syncGlow\(\)/);
  assert.match(layout, /classList\.remove\("tabyt-ambient"\)/);
  assert.doesNotMatch(layout, /function placeAmbientOrigin\(\)/);
  assert.doesNotMatch(layout, /placeGlowCanvas\(\)/);
});

test("layout boots before first paint without waiting for storage", () => {
  for (const name of ["chrome", "firefox"]) {
    const manifest = JSON.parse(readFileSync(join(root, "manifests", name + ".json"), "utf8"));
    assert.equal(manifest.content_scripts[0].run_at, "document_start");
    const memory = manifest.content_scripts.find(
      (entry) => !entry.world && entry.js && entry.js.includes("watch-loader.js")
    );
    assert.ok(memory.js.includes("watch-loader.js"), name + " memory bundle includes watch-loader");
    assert.ok(!memory.js.includes("layout.js"), name + " layout is not in the always-on bundle");
    assert.ok(!memory.css, name + " layout.css is not injected on non-watch pages");
    const watch = manifest.content_scripts.find(
      (entry) => !entry.world && entry.js && entry.js.includes("layout.js")
    );
    assert.ok(watch, name + " watch bundle content_scripts entry exists");
    assert.ok(watch.matches.some((pattern) => pattern.includes("/watch")), name + " watch matches watch URLs");
    assert.ok(watch.css && watch.css.includes("layout.css"), name + " watch entry injects layout.css");
    const watchCoreAt = watch.js.indexOf("lib/core.js");
    const layoutAt = watch.js.indexOf("layout.js");
    assert.ok(watchCoreAt >= 0 && layoutAt > watchCoreAt, name + " watch bundle loads core before layout");
  }

  const loader = readFileSync(join(root, "src", "watch-loader.js"), "utf8");
  assert.match(loader, /runBootGuard/);
  assert.match(loader, /TabYTLayout\.boot/);
  assert.match(loader, /INJECT_WATCH_BUNDLE/);
  assert.doesNotMatch(loader, /yt-navigate-finish/);
  assert.match(loader, /onRouteChanged/);
  const background = readFileSync(join(root, "src", "background.js"), "utf8");
  assert.match(background, /injectWatchBundle/);
  assert.match(background, /onHistoryStateUpdated/);
  assert.match(background, /ROUTE_CHANGED/);
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.doesNotMatch(layout, /yt-navigate-finish/);
  assert.match(layout, /TabYTLayout.*boot/);
  assert.match(layout, /TabYTCore not ready/);

  assert.equal(typeof core.readEarlySettings, "function");
  assert.equal(typeof core.writeEarlySettings, "function");
  assert.equal(typeof core.applyEarlyClasses, "function");

  const beforeStart = layout.slice(0, layout.indexOf("function start()"));
  assert.match(beforeStart, /core\.applyEarlyClasses\(settings\)/);
  assert.match(layout, /Build the rail from the cached snapshot/);

  const player = readFileSync(join(root, "src", "player.js"), "utf8");
  const startAt = player.indexOf("function start()");
  const startEnd = player.indexOf("window.TabYTPlayer", startAt);
  const startBody = player.slice(startAt, startEnd > startAt ? startEnd : player.length);
  assert.match(startBody, /core\.applyEarlyClasses/);
  assert.match(player, /function syncNativeChrome\(\)/);
  assert.match(player, /if \(customControls\) hideNativeControls\(true\)/);
  assert.match(player, /else hideNativeControls\(false\)/);
  assert.doesNotMatch(startBody, /scheduleInjection[\s\S]{0,220}hideNativeControls\(true\)/);
  assert.match(startBody, /syncNativeChrome\(\)/);
  assert.match(player, /function syncBarTimer\(\)/);
  assert.match(startBody, /syncBarTimer\(\)/);
  assert.doesNotMatch(startBody, /uiTimer = setInterval/);
});

test("resize setting disables the handle and every drag interaction", () => {
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  const divider = layout.slice(layout.indexOf("function ensureDivider"), layout.indexOf("function restoreAll"));
  assert.match(divider, /if \(!settings\.playerResize\)/);
  assert.match(divider, /existing\.remove\(\)/);
  assert.match(divider, /cancelDrag\(\)/);
  assert.match(divider, /if \(!settings\.playerResize\) return;/);

  const drag = layout.slice(layout.indexOf("function startDrag"), layout.indexOf("function ensureDivider"));
  assert.match(drag, /if \(!settings\.playerResize \|\| event\.button !== 0\) return;/);
  assert.match(layout, /function cancelDrag\(\)/);
  assert.match(layout, /cancelDrag\(\);\s*\n\s*const parked/);

  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /#tabyt-divider\s*\{[^}]*display:\s*none\s*!important[^}]*pointer-events:\s*none\s*!important/s);
  assert.match(css, /tabyt-player-resize:not\(\.tabyt-fullscreen\) #tabyt-divider/);
});

test("injection survives video replacement and avoids duplicates", () => {
  const player = readFileSync(join(root, "src", "player.js"), "utf8");
  assert.match(player, /function barIsHealthy\(\)/);
  assert.match(player, /bar\.isConnected/);
  assert.match(player, /function ensureInjection\(\)/);
  assert.match(player, /function removeDuplicateBars\(\)/);
  assert.match(player, /\["loadstart", "emptied", "loadedmetadata", "canplay"\]/);
  assert.match(player, /addEventListener\(type, scheduleInjection, true\)/);
  assert.match(player, /if \(!barIsHealthy\(\)\) ensureInjection\(\);/);
  assert.match(player, /let budget = 24/);
  assert.doesNotMatch(player, /gatherShadowScopes/);

  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function reinjectAmbient\(\)/);
  assert.match(layout, /function syncGlow\(\)/);
  assert.doesNotMatch(layout, /function ambientHealthy\(\)/);
  assert.match(layout, /COMMENT_DOCK_TICK_MS/);
  assert.match(layout, /function syncCommentDockTimer\(\)/);
  assert.match(layout, /commentsPanelActive\(\)/);
  assert.match(layout, /panelsRendered/);
  assert.match(layout, /function tagCreatorComments\(/);
  assert.match(layout, /tabyt-creator-comment/);
  assert.match(layout, /TabYTPlayer\.on\("ready", reinjectAmbient\)/);
});

test("Info tab renders plain text with show more and no moved YouTube DOM", () => {
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function renderInfoPanel\(info,/);
  assert.match(layout, /className = "tabyt-info-hub"/);
  assert.match(layout, /className = "tabyt-info-views"/);
  assert.match(layout, /className = "tabyt-info-date"/);
  assert.match(layout, /function renderSkipList\(stack, info\)/);
  assert.match(layout, /function renderTranscriptSection\(stack, info, meta, videoKey\)/);
  assert.match(layout, /function renderInfoDescription\(stack, meta, chapters, info, videoKey\)/);
  assert.doesNotMatch(layout, /transplantNativeNode/);
  assert.doesNotMatch(layout, /renderNativeTranscriptSection/);
  assert.match(layout, /function normalizeHubViews/);
  assert.match(layout, /function progressBarTargets\(\)/);
  assert.match(layout, /paintSkipMarks\(\)/);
  assert.doesNotMatch(layout, /className = "tabyt-info-title"/);
  assert.match(layout, /className = "tabyt-info-more"/);
  assert.match(layout, /bindInfoMoreToggle\(body, more, info\)/);
  assert.match(layout, /info\.__descExpanded = false/);
  assert.doesNotMatch(layout, /proseFromDomFallback/);
  assert.match(layout, /function infoDescriptionStatus\(videoKey\)/);
  assert.match(layout, /function infoDescriptionDomText\(\)/);
  assert.match(layout, /function ensureInfoDescriptionObserver\(videoKey, info\)/);
  assert.match(layout, /function repaintInfoPanelIfDescriptionReady\(videoKey\)/);
  assert.match(layout, /INFO_DESCRIPTION_SELECTORS/);
  assert.match(layout, /#description-inline-expander #expanded yt-attributed-string/);
  assert.doesNotMatch(layout, /INFO_DESCRIPTION.*TIMEOUT|descriptionTimedOut|setTimeout\([^)]*infoDescription/i);
  assert.doesNotMatch(layout, /\(meta\.description \|\| ""\)\.trim\(\)/);
  assert.doesNotMatch(layout, /mountStructuredCards/);
  assert.doesNotMatch(layout, /appendDescriptionImages/);
  assert.doesNotMatch(layout, /mountDomDescription/);
  assert.match(layout, /function deepFind\(root, selector\)/);
  assert.match(layout, /TabYTDom/);
  assert.match(layout, /commentFeedScrolling/);
  assert.match(layout, /commentDockHealthy/);
  assert.match(layout, /function connectLayoutObservers\(\)/);
  assert.match(layout, /function partitionRelatedItems\(items, current\)/);
  assert.match(layout, /className = "tabyt-related-heading"/);
  assert.match(layout, /More from /);
  assert.match(layout, /Similar to /);

  const authors = readFileSync(join(root, "src", "authors.js"), "utf8");
  assert.match(authors, /setInteractionPaused/);

  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /tabyt-rail-info[^\n]*ytd-video-view-count-renderer/);
  assert.match(css, /tabyt-chapter:not\(:has\(\.tabyt-chapter-thumb\)\)[\s\S]*display:\s*contents/);
  assert.match(css, /\.tabyt-info-body\.is-collapsed/);
  assert.match(css, /ytp-progress-bar/);
  assert.match(css, /#description-inline-expander\s*\{[^}]*display:\s*none\s*!important/s);
  assert.doesNotMatch(css, /tabyt-rail-info[^\{]*#title\s*,/);
  assert.match(css, /#primary\s*\{[^}]*order:\s*0/s);
  assert.match(css, /#secondary\s*\{[^}]*order:\s*2/s);
  assert.doesNotMatch(css, /#secondary\s*\{[^}]*order:\s*-1/s);
});

test("watch JSON supplies the description and clickable chapters", () => {
  const meta = core.extractWatchMeta({
    videoDetails: {
      videoId: "abc12345678",
      shortDescription: "Full text\n0:12 Intro",
      viewCount: "1200043"
    },
    engagementPanels: [{
      engagementPanelSectionListRenderer: {
        panelIdentifier: "engagement-panel-macro-markers-description-chapters",
        content: {
          macroMarkersListRenderer: {
            contents: [
              { macroMarkersListItemRenderer: { title: { simpleText: "Later" }, onTap: { watchEndpoint: { startTimeSeconds: 90 } }, thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/abc/hqdefault.jpg", width: 168 }, { url: "https://i.ytimg.com/vi/abc/hqdefault_2.jpg", width: 336 }] } } },
              { macroMarkersListItemRenderer: { title: { simpleText: "Intro" }, onTap: { watchEndpoint: { startTimeSeconds: 0 } }, thumbnail: { thumbnails: [{ url: "javascript:alert(1)", width: 999 }] } } }
            ]
          }
        }
      }
    }]
  }, {
    microformat: { playerMicroformatRenderer: { publishDate: "2024-06-15T00:00:00+00:00" } }
  });
  assert.equal(meta.videoId, "abc12345678");
  assert.equal(meta.description, "Full text\n0:12 Intro");
  assert.equal(meta.viewCount, "1,200,043 views");
  assert.match(meta.publishedAt, /2024/);
  assert.deepEqual(meta.chapters, [
    { title: "Intro", seconds: 0, image: "" },
    { title: "Later", seconds: 90, image: "https://i.ytimg.com/vi/abc/hqdefault_2.jpg" }
  ]);

  const fromMarkers = core.extractWatchMeta({
    videoDetails: { videoId: "xyz98765432", shortDescription: "" },
    playerOverlays: {
      playerOverlayRenderer: {
        decoratedPlayerBarRenderer: {
          decoratedPlayerBarRenderer: {
            playerBar: {
              multiMarkersPlayerBarRenderer: {
                markersMap: [{
                  value: {
                    chapters: [{ chapterRenderer: { title: { simpleText: "Start" }, timeRangeStartMillis: 1500 } }]
                  }
                }]
              }
            }
          }
        }
      }
    }
  }, {});
  assert.deepEqual(fromMarkers.chapters, [{ title: "Start", seconds: 2, image: "" }]);

  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function renderInfoPanel\(info,/);
  assert.match(layout, /function seekVideo\(seconds\)/);
  assert.match(layout, /video\.currentTime = time/);
  assert.match(layout, /closest\("\[data-seconds\]"\)/);
  assert.match(layout, /data-tabyt-meta/);

  const page = readFileSync(join(root, "src", "page-data.js"), "utf8");
  assert.match(page, /extractWatchMeta/);
  assert.match(page, /ytInitialPlayerResponse/);
  assert.match(page, /setAttribute\("data-tabyt-meta"/);
  assert.doesNotMatch(page, /fetch\s*\(/);

  for (const name of ["chrome", "firefox"]) {
    const manifest = JSON.parse(readFileSync(join(root, "manifests", name + ".json"), "utf8"));
    const main = manifest.content_scripts.find((entry) => entry.world === "MAIN");
    assert.ok(main);
    assert.equal(main.run_at, "document_start");
    assert.ok(main.js.includes("page-data.js"));
    assert.equal(main.all_frames, false);
    const isolated = manifest.content_scripts.find((entry) => !entry.world);
    assert.ok(isolated.js.indexOf("lib/dom.js") > isolated.js.indexOf("lib/core.js"));
  }
});

test("skip segments are shown from SponsorBlock without copying its code", () => {
  const sponsor = readFileSync(join(root, "src", "sponsor.js"), "utf8");
  assert.match(sponsor, /SPONSOR_SKIP_SEGMENTS/);
  assert.doesNotMatch(sponsor, /\bfetch\s*\(/);
  assert.match(sponsor, /crypto\.subtle\.digest\("SHA-256"/);
  assert.match(sponsor, /slice\(0, 4\)/);
  assert.match(sponsor, /actionType !== "skip"/);
  assert.doesNotMatch(sponsor, /XMLHttpRequest/);

  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function renderSkipList\(stack, info\)/);
  assert.match(layout, /function paintSkipMarks\(\)/);
  assert.match(layout, /function progressBarTargets\(\)/);
  assert.match(layout, /data-tabyt-skips/);
  assert.doesNotMatch(layout, /mountStructuredCards/);
  assert.match(layout, /Ranges from /);
  assert.match(layout, /CAPTION_VTT/);
  assert.doesNotMatch(layout, /\bfetch\s*\(/);

  const background = readFileSync(join(root, "src", "background.js"), "utf8");
  assert.match(background, /SPONSOR_SKIP_SEGMENTS/);
  assert.match(background, /CAPTION_VTT/);

  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /ytp-progress-bar/);
  assert.match(css, /\.tabyt-skip-mark\s*\{[^}]*background:\s*#00d400/s);
});

test("comment author pill shows the name, subscriber count, and video count", () => {
  const authors = readFileSync(join(root, "src", "authors.js"), "utf8");
  assert.match(authors, /CHANNEL_STATS/);
  assert.doesNotMatch(authors, /\bfetch\s*\(/);
  assert.match(authors, /className = "tabyt-author-meta"/);
  assert.match(authors, /function appendPillStats\(meta, subs, videos\)/);
  assert.match(authors, /function countForPill\(value\)/);
  assert.match(authors, /stat\(subsText, "subs"\)/);
  assert.match(authors, /stat\(videosText, "videos"\)/);
  assert.match(authors, /className = "tabyt-author-sep"/);
  assert.match(authors, /sep\.textContent = "\|"/);
  assert.match(authors, /tabyt-author-ready/);
  assert.match(authors, /MAX_PATHS_PER_SCAN = 24/);
  assert.match(authors, /scheduleRescan/);
  assert.match(authors, /#contents > ytd-comment-thread-renderer, ytd-comment-replies-renderer > ytd-comment-view-model/);
  assert.match(authors, /tabyt-author-pending/);
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /tabyt-comments-panel/);
  assert.match(layout, /function dedupeCommentDock\(dock\)/);
  assert.match(layout, /tabyt-comment-compose-zone/);
  assert.match(layout, /tabyt-comment-feed-zone/);
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /\.tabyt-panel\.tabyt-comments-panel[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.tabyt-comment-feed-zone[^}]*overflow-y:\s*auto/s);
  assert.doesNotMatch(css, /\.tabyt-comment-compose-zone[^}]*position:\s*sticky/s);
  assert.match(css, /ytd-comment-thread-renderer/);
  assert.match(css, /ytd-comments#comments ytd-comments-header-renderer/);
  assert.doesNotMatch(css, /ytd-comments#comments #header\s*\{[^}]*display:\s*none/s);
});

test("top-level comments use a hairline edge without scroll background flashes", () => {
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.doesNotMatch(css, /\.tabyt-feed-scrolling[^}]*background:/s);
  assert.match(css, /tabyt-creator-comment/);
  const thread = css.slice(
    css.indexOf("html.tabyt-layout-on #tabyt-rail ytd-comments#comments #contents > ytd-comment-thread-renderer"),
    css.indexOf("html.tabyt-layout-on #tabyt-rail ytd-comment-replies-renderer ytd-comment-thread-renderer")
  );
  assert.match(thread, /background:\s*transparent\s*!important/);
  assert.match(thread, /border:\s*1px solid color-mix/);
  assert.match(css, /ytd-comment-replies-renderer ytd-comment-thread-renderer[^}]*border:\s*0/s);
});

test("glow and blur do not run", () => {
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function syncGlow\(\)/);
  assert.match(layout, /classList\.remove\("tabyt-ambient"\)/);
  assert.match(layout, /getElementById\("tabyt-ambient"\)/);
  assert.doesNotMatch(layout, /function createFrameGlow/);
  assert.doesNotMatch(layout, /requestVideoFrameCallback/);
  assert.doesNotMatch(layout, /drawImage/);
  assert.doesNotMatch(layout, /blur\(/);
  assert.doesNotMatch(layout, /getImageData/);
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.doesNotMatch(css, /blur\(/);
  assert.match(css, /#tabyt-ambient\s*\{[^}]*display:\s*none\s*!important/s);
  const dash = readFileSync(join(root, "src", "ui", "dashboard.css"), "utf8");
  const common = readFileSync(join(root, "src", "ui", "common.css"), "utf8");
  assert.doesNotMatch(dash, /blur\(/);
  assert.doesNotMatch(common, /blur\(/);
});

test("hidden tabs skip layout and the document observer ignores the player", () => {
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /\.tabyt-panel:not\(\.is-active\)\s*\{[^}]*content-visibility:\s*hidden/s);
  assert.match(css, /contain-intrinsic-size:\s*auto 480px/);
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function mutationMatters\(records\)/);
  assert.match(layout, /#player, #movie_player/);
  assert.match(layout, /ytd-comment-thread-renderer/);
  assert.match(layout, /attributeFilter:\s*\["data-tabyt-meta", "data-tabyt-skips"\]/);
  const fit = layout.slice(layout.indexOf("function observePrimary"));
  assert.match(fit, /new ResizeObserver\(\(\) => scheduleFitPlayer\(\)\)/);
  assert.match(layout, /function scheduleFitPlayer\(\)/);
});

test("Info tab chapters come from page JSON rows", () => {
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function renderChapterRows\(parent, chapters\)/);
  assert.match(layout, /renderChapterRows\(chapters, meta\.chapters\)/);
  assert.match(layout, /function proseWithoutChapterDump\(text, chapters\)/);
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /\.tabyt-chapter-list\s*\{/);
});

test("remembered volume applies before metadata, not only on loadedmetadata", () => {
  const player = readFileSync(join(root, "src", "player.js"), "utf8");
  const bind = player.slice(player.indexOf("function bindVideo"), player.indexOf("function rebind()"));
  assert.match(bind, /applyPlaybackPrefs\(video\)/);
  assert.match(bind, /loadstart: \(\) => applyPlaybackPrefs\(video\)/);
  assert.match(player, /function writePlaybackPrefsSession\(payload\)/);
  assert.match(player, /sessionStorage\.setItem\(PLAYBACK_PREFS_KEY/);
  assert.match(player, /primePlaybackPrefs\(\)/);
  assert.match(player, /C\.extensionAlive\(api\)/);
  assert.match(player, /function retireIfExtensionGone\(\)/);
  assert.match(player, /storage\.local\.set\(\{ \[PLAYBACK_PREFS_KEY\]: payload \}\)\.catch/);
});

test("control bar auto-hides and wakes on mouse movement", () => {
  const player = readFileSync(join(root, "src", "player.js"), "utf8");
  assert.match(player, /BAR_IDLE_MS\s*=\s*3000/);
  assert.match(player, /function armBarIdle\(\)/);
  assert.match(player, /function wakeBar\(\)/);
  assert.match(player, /function pointerOnPlayer\(event\)/);
  assert.match(player, /bar\.classList\.add\("tabyt-bar-hidden"\)/);
  assert.match(player, /bar\.classList\.remove\("tabyt-bar-hidden"\)/);
  assert.match(player, /addEventListener\("mousemove", pointerOnPlayer, true\)/);
  assert.match(player, /function onPlaybackTick\(\)/);
  assert.match(player, /function onPlayerKeydown\(event\)/);
  assert.match(player, /playerAutoSkip/);

  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  assert.match(layout, /function paintChapterMarks\(\)/);
  assert.match(player, /armBarIdle\(\);[\s\S]*updateBar\(\);|updateBar\(\);[\s\S]*armBarIdle\(\);/);
  assert.match(player, /clearTimeout\(barIdleTimer\)/);

  const css = readFileSync(join(root, "src", "layout.css"), "utf8");
  assert.match(css, /\.tabyt-player-controls\.tabyt-bar-hidden\s*\{[^}]*opacity:\s*0[^}]*pointer-events:\s*none/s);
});

test("layout gate classes are retried until the document element exists", () => {
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");

  /* Retry loop + MutationObserver watching the document while it loads. */
  assert.match(layout, /function applyEarlyClassesSafe\(\)/);
  assert.match(layout, /earlyRetryTimer = setTimeout\(applyEarlyClassesSafe, 10\)/);
  assert.match(layout, /earlyObserver\.observe\(document, \{ childList: true \}\)/);

  /* Applied at document_start and again in start() before the first sync. */
  assert.match(layout, /^\s*applyEarlyClassesSafe\(\);/m);
  const startBody = layout.slice(layout.indexOf("function start()"));
  assert.match(startBody, /applySavedSide\(\);\s*applyEarlyClassesSafe\(\);[\s\S]*sync\(\);/);

  /* Fresh-load syncs must not count as "booted", so they stay near-immediate. */
  const earlyReturn = layout.match(/if \(!settings\.layoutEnabled \|\| !onWatchPage\(\)\) \{[^}]*\}/);
  assert.ok(earlyReturn);
  assert.doesNotMatch(earlyReturn[0], /booted = true/);
  assert.match(layout, /function armWatchTransition\(\)/);
  assert.match(layout, /function queueWatchShellRetry\(\)/);
  assert.match(layout, /tabyt-watch-pending/);
  assert.match(layout, /markRailReady\(\)/);
});

test("content script syncs data while the page is still loading", () => {
  const content = readFileSync(join(root, "src", "content.js"), "utf8");
  assert.match(
    content,
    /Sync data with the background as early as the page starts loading[\s\S]*markActivity\(true\);\s*\n\s*if \(document\.readyState === "loading"\)/
  );
});

test("watch-page design is native and transitions are smooth", () => {
  const layout = readFileSync(join(root, "src", "layout.js"), "utf8");
  const css = readFileSync(join(root, "src", "layout.css"), "utf8");

  /* No extra brand chrome: the rail stays native to YouTube. */
  assert.doesNotMatch(layout, /tabyt-rail-header/);
  assert.doesNotMatch(css, /tabyt-rail-header/);

  /* Native chrome: the details column is transparent like YouTube's, no border. */
  const rail = css.slice(css.indexOf("html.tabyt-layout-on #tabyt-rail {"));
  assert.match(rail, /background:\s*transparent/);
  assert.match(rail, /border-left:\s*0\b/);

  /* Long ease-out on tabs and the rest of the watch page. */
  assert.match(css, /--tabyt-ease:\s*cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
  assert.match(css, /--tabyt-transition:\s*520ms var\(--tabyt-ease\)/);
  assert.match(css, /#tabyt-rail \.tabyt-tab\s*\{[^}]*transition: color var\(--tabyt-transition\)[^}]*transform/s);
  assert.match(css, /@keyframes tabyt-panel-in/);
  assert.match(layout, /function placeTabIndicator\(rail, button\)/);

  /* fitPlayer bails out when the size is unchanged before writing CSS variables. */
  const fit = layout.slice(layout.indexOf("function fitPlayer()"));
  const unchanged = fit.indexOf("if (lastTargetW === targetW && lastTargetH === targetH)");
  const write = fit.indexOf('setProperty("--tabyt-player-width"');
  assert.ok(unchanged !== -1 && write > unchanged);
  assert.doesNotMatch(fit, /gatherOverflowNodes|overflowTargets/);
});
