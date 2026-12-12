/**
 * Machinery Gate — the Inventory/Focus Principle as a hard build gate
 * (AGENTS.md "Two fundamental machinery principles", Phase 2 of
 * docs/todos/v2/inventory-principle-enforcement.md).
 *
 * Machinery (addon runtime loads, service timers) may start ONLY through
 * the two entitlements: the FOCUS chain (driver: domainShutdown.ts) and
 * the VISIBLE INVENTORY (stage widget path: focusStage.ts widgetFor /
 * re-arm) — plus documented on-demand call sites. This gate scans the
 * machinery layers for start calls outside the allowlist and fails the
 * build otherwise, so a rogue start or a missing re-arm is a RED BUILD
 * instead of a silent drift that the live load guard has to diagnose
 * later (2026-11-30 lesson).
 *
 * Scanned APIs:
 * 1. `ensureLoaded(` — addon runtime loads. Allowed: the machinery driver,
 *    the stage's widget path, and each addon's own files (an addon loading
 *    its own runtime when its view opens IS the on-demand pair).
 * 2. `setInterval(` — service/shell/module/addon timers. Allowed only in
 *    allowlisted files WITH a one-line rationale (same discipline as
 *    DevLoadExpectations.ts). Component render timers are deliberately
 *    NOT scanned — they are content-scoped transient machinery and belong
 *    to the live load guard's transientIntervalOrigins contract.
 *
 * Co-change rule (AGENTS.md): a commit that adds a call site here must
 * carry the matching DevLoadExpectations.ts entry in the SAME commit.
 */
import { existsSync, readdirSync } from "fs";
import { join } from "node:path";

/** Machinery layers scanned for interval starts (+ the boot entry). */
const SCAN_PREFIXES = [
  "src/services/",
  "src/shell/",
  "src/modules/",
  "src/addons/",
  "src/main.ts",
];

/** Files allowed to call `ensureLoaded(` with a one-line rationale. */
const ENSURE_LOADED_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/shell/domainShutdown.ts":
    "THE focus-machinery driver — loads runtimes for the focused chain ∪ visible inventory",
  "src/shell/focusStage.ts":
    "Stage widget path (widgetFor ensure-load on miss) — the visible inventory's loader",
  "src/addons/AddonLoader.ts":
    "The loader itself (definition + internal init) — not a caller",
};

/** Files allowed to call `setInterval(` with a one-line rationale. */
const INTERVAL_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/services/SoundEventsService.ts":
    "Sound-events drone poll (8 s) — only while the sidebar sound toggle is ON (docs/todos/sound-events.md)",
  "src/main.ts": "App boot timers (sync list, interface switch observer)",
  "src/services/DiagnosticLogger.ts":
    "Log flush/rotation (local IndexedDB ring) — the monitor layer itself",
  "src/services/transport/NostrTransport.ts":
    "Relay pool prune (12 s, singleton-guarded) + NDK per-relay watchdogs",
  "src/services/RelayConfig.ts":
    "Relay-list consent re-check (30 min, arms on first focus-enter, cleared on logout)",
  "src/services/WebUpdateCheck.ts": "Web update check (noornote.app version poll)",
  "src/services/BookmarkReadStateService.ts":
    "Diode trio — bookmarks read-marker sync (visible diode, rides boot)",
  "src/services/dm/DMService.ts":
    "Diode trio — messages pollers (unread dots, ride boot by visibility)",
  "src/services/orchestration/NotificationsOrchestrator.ts":
    "Diode trio — notifications poller (unread dots, rides boot by visibility)",
  "src/services/orchestration/FeedOrchestrator.ts":
    "Timeline poll bursts + refresh (focus-scoped: runs only while a timeline is open)",
  "src/services/orchestration/ReactionsOrchestrator.ts":
    "Reactions pulse for the focused object (focus-scoped)",
  "src/services/managers/KeySignerConnectionManager.ts":
    "NoorSigner keepalive/reconnect (desktop signer connection)",
  "src/services/relayRedundancy/index.ts":
    "Relay guard live check (30 min: reachability of configured + pool relays, user-toggleable, logged-in only, stopped on logout/destroy)",
  "src/services/AutoSyncService.ts":
    "Easy-Mode list auto-sync (restored under v2, 2026-12-12): startup sync + 5-min poller + back-online catch-up — multi-device divergence fix",
  "src/services/ArticleNotificationService.ts":
    "v1-only article notifications — the live load guard FORBIDS it under the Focus UI",
  "src/shell/focusHideFlight.ts": "FLIP flight timers (transient, animation-scoped)",
  "src/shell/loadHud.ts": "Dev load HUD refresh (dev-only surface)",
  "src/addons/btc-price/BtcPriceSidebarWidget.ts":
    "Widget price poller (visible inventory / runtime-scoped)",
  "src/addons/live-streams/LiveStreamsSidebarWidget.ts":
    "Widget live-events poller (visible inventory / runtime-scoped)",
  "src/addons/nostr-majlis/NostrMajlisReminderService.ts":
    "Dhikr reminder scheduler (visible widget content)",
  "src/addons/nostr-majlis/NostrMajlisSidebarWidget.ts":
    "Dhikr state poller (visible widget content)",
  "src/addons/calendar/CalendarReminderService.ts":
    "Reminder scheduler (runtime-scoped, dies with the addon)",
  "src/addons/follower-notification/FollowerNotificationService.ts":
    "Follower polling (runtime-scoped)",
  "src/addons/feedback-board/FeedbackBoardWatcher.ts":
    "Board notification poll (60 min, visibility-entitled addon machinery)",
  "src/addons/group-chats/GroupChatsService.ts":
    "Group chat tick (runtime-scoped; hidden → cap 0 in the guard)",
  "src/addons/group-chats/armada/ArmadaService.ts":
    "Armada poll (runtime-scoped)",
  "src/addons/hashtag-subscriptions/HashtagNotificationService.ts":
    "Hashtag poll (runtime-scoped)",
  "src/addons/note-taking/NoteTakingReminderService.ts":
    "Reminder scheduler (runtime-scoped)",
  "src/addons/profile-recognition/profileBlinking.ts":
    "Blink timers self-destroy on detach — the guard treats running ones as leak regression",
};

// Filesystem walk, NOT `git ls-files`: a brand-new untracked file with
// machinery starts must fail the gate IMMEDIATELY (the negative test
// proved ls-files silently skips it until commit).
const collect = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? collect(path) : [path];
  });

const files = SCAN_PREFIXES.flatMap(prefix =>
  prefix.endsWith(".ts")
    ? existsSync(prefix)
      ? [prefix]
      : []
    : collect(prefix)
).filter(
  file =>
    /\.tsx?$/.test(file) && !file.endsWith(".test.ts") && existsSync(file)
);

const ENSURE_LOADED = /\bensureLoaded\(/;
const SET_INTERVAL = /\bsetInterval\(/;
const isComment = (line: string): boolean => {
  const t = line.trimStart();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
};

const rogueLoads: string[] = [];
const rogueIntervals: string[] = [];

for (const file of files) {
  const lines = (await Bun.file(file).text()).split("\n");
  lines.forEach((line, index) => {
    if (isComment(line)) return;
    const trimmed = line.trim();
    const at = `${file}:${index + 1}: ${trimmed.slice(0, 140)}`;
    if (ENSURE_LOADED.test(line)) {
      const allowed =
        file.startsWith("src/addons/") ||
        file in ENSURE_LOADED_ALLOWLIST;
      if (!allowed) rogueLoads.push(at);
    }
    if (SET_INTERVAL.test(line)) {
      if (!(file in INTERVAL_ALLOWLIST)) rogueIntervals.push(at);
    }
  });
}

let failed = false;
if (rogueLoads.length > 0) {
  failed = true;
  console.error(
    `❌ MACHINERY GATE — ${rogueLoads.length} ensureLoaded() call(s) outside the focus driver (domainShutdown.ts), the stage widget path (focusStage.ts) or the addon's own files. Machinery loads ONLY via the focus chain ∪ visible inventory (AGENTS.md); a new site needs an allowlist line WITH a rationale here AND its DevLoadExpectations entry in the same commit:`
  );
  for (const hit of rogueLoads.slice(0, 30)) console.error("  " + hit);
  if (rogueLoads.length > 30) console.error(`  … and ${rogueLoads.length - 30} more`);
}
if (rogueIntervals.length > 0) {
  failed = true;
  console.error(
    `❌ MACHINERY GATE — ${rogueIntervals.length} setInterval() call(s) in machinery layers outside the allowlist (scripts/machinery-gate.ts INTERVAL_ALLOWLIST). Add one line WITH a one-line rationale — same discipline as DevLoadExpectations.ts — and its contract entry in the same commit:`
  );
  for (const hit of rogueIntervals.slice(0, 30)) console.error("  " + hit);
  if (rogueIntervals.length > 30) console.error(`  … and ${rogueIntervals.length - 30} more`);
}

// Allowlist hygiene: entries must point at existing files (stale entries
// would silently mask renames).
const staleEntries = Object.keys(INTERVAL_ALLOWLIST).filter(
  file => !existsSync(file)
);
if (staleEntries.length > 0) {
  failed = true;
  console.error(
    `❌ MACHINERY GATE — ${staleEntries.length} stale INTERVAL_ALLOWLIST entr(ies) pointing at missing files (fix or remove):`
  );
  for (const hit of staleEntries) console.error("  " + hit);
}

if (failed) process.exit(1);
console.log(
  "machinery-gate: passed (ensureLoaded only in driver/stage/addon files, intervals only in allowlisted machinery files)"
);
