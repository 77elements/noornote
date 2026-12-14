/**
 * Dev-only load guard — the committed "expected outcome" contract.
 *
 * Every feature that starts a timer, a relay subscription, or an addon at
 * login MUST declare its expected outcome here (budget += 1, a pattern in
 * `knownIntervalOrigins`, an on-demand id, …) — WITH a reason. The guard
 * compares a live `DevLoadSnapshot` (from DevLoadMonitor, dev builds only)
 * against this file and reports every undeclared deviation as a violation.
 *
 * Rule of engagement:
 *   - Guard FAILS  → either fix the leak, or update this file in the same
 *     commit with a justification comment. Raising a budget to silence a
 *     failure without a reason is not a fix.
 *   - Guard WARNS  → the deviation is legitimate while the gated surface is
 *     visible (widget on stage), cannot be verified programmatically — human
 *     eyes confirm or adjust the run.
 *
 * Imported ONLY by DevLoadMonitor (itself dev-only, dynamically imported
 * under `import.meta.env.DEV`) and its tests — production bundles never
 * ship this module.
 *
 * @see .opencode/skills/load-guard/SKILL.md (the /build-validate step that runs it)
 */

import type { DevLoadSnapshot } from './DevLoadMonitor';
import { HIDDEN_ADDON_DOMAINS } from '../shell/hiddenAddonDomains';

/**
 * Why an interval / subscription / addon is allowed to exist under the v2
 * (Focus UI) shell. Documented in the entry, echoed by the guard on failure.
 */
export interface ExpectationReason {
  /** Machine-readable pattern (substring of the stack origin / id). */
  pattern: string;
  /** WHY this is running — feature + classification (always-on vs on-demand). */
  reason: string;
  /** Maximum concurrent instances of this pattern (default 0 = unknown). */
  max?: number;
}

export interface DevLoadExpectations {
  /**
   * The guard is meaningful only while the v2 shell is the APPLIED interface.
   * With v1 active the classic machinery is allowed to run — a guard run on a
   * v1 surface reports the mismatch instead of false-positive violations.
   */
  requiresFocusUi: true;

  /** Total concurrent intervals at clean v2 boot (v1-off baseline). */
  maxIntervals: number;
  /** Expected interval origins with per-pattern caps — deviation = violation. */
  knownIntervalOrigins: ExpectationReason[];
  /**
   * Content-scoped / transient origins — they count against their OWN cap,
   * not against `maxIntervals` (their number depends on rendered content and
   * in-flight fetches, not on boot machinery). Cap exceeded = violation.
   * Measured on the reference account (v2, /-route and restored-/profile):
   * rendering timers (ContentProcessor, NoteStructureBuilder, …) stay
   * constant with content; fetch-timeout timers (fetchCore,
   * FeedOrchestrator.poll bursts, BookingService) self-clear after EOSE.
   */
  transientIntervalOrigins: ExpectationReason[];
  /** v1 machinery that must never schedule an interval under v2. */
  forbiddenIntervalOrigins: ExpectationReason[];

  /** Addons that may load at login under v2 (always-on / boot reasons). */
  maxAddons: number;
  /** On-demand addons — loaded at boot under v2 = violation. */
  onDemandAddonIds: string[];
  /** Widget-gated addons — loaded without their widget visible = warning. */
  widgetGatedAddonIds: string[];
  /**
   * Visibility-entitled addons (like the widget-gated ones, but their SV
   * affordance is the OBJECT CIRCLE, not a widget): the machinery rides
   * boot by VISIBILITY (Inventory Principle — base-visible addon domains
   * in shell/domainShutdown.ts). A HIDDEN one loading anyway is already a
   * hiddenAddonIds violation.
   */
  visibleInventoryAddonIds?: string[];

  /** Relay subscriptions that are part of the always-on diodes. */
  allowedRelaySubscriptionIds: string[];
  /** Widget-gated subscriptions — without the widget visible = warning. */
  widgetGatedRelaySubscriptionIds: string[];

  /** v1 primary content must not mount children while v2 is active. */
  maxPrimaryContentChildren: number;

  /**
   * Hidden-state deltas (Phase 6, hidden objects): the addon registry ids
   * of the user's HIDDEN addon objects. A hidden addon loaded anyway = a
   * RAM-principle violation (its machinery must be switched off —
   * shell/domainShutdown.ts does exactly that on hide).
   */
  hiddenAddonIds?: string[];
}

/**
 * The four visible sidebar-widget addons (Inventory Principle 2026-11-30):
 * their widgets ARE SV content, so their runtimes + pollers are
 * boot-entitled by VISIBILITY. They load via the stage's widget
 * ensure-load (widgetFor) — widget-gated (warning + +1 budget), NOT
 * on-demand, and a HIDDEN widget domain still kills them via
 * hiddenAddonIds (loaded hidden runtime = leak).
 */
const BOOT_WIDGET_ADDON_IDS: readonly string[] = [
  'live-streams',
  'nostr-majlis',
  'btc-price',
  'wallet-balance',
  'trending',
];

/**
 * Visibility-entitled ADDON runtimes (Inventory Principle, user decision
 * 2026-12 "sichtbar in SV = läuft"): the follower-change detection is a
 * 3h-cadence scheduler — load-on-focus would never see a check complete
 * (first check after 3 min, silent seed), so its machinery rides boot by
 * VISIBILITY exactly like the diode trio (base-visible addon domains,
 * shell/domainShutdown.ts). Hidden = silent (hiddenAddonIds covers it).
 */
const VISIBLE_INVENTORY_ADDON_IDS: readonly string[] = [
  'follower-notification',
  // Feedback Board watcher: 60-min public-board poll; notifications must
  // arrive with the board closed (same visibility rationale as the
  // follower scheduler above).
  'feedback-board',
];

/**
 * THE CONTRACT — maintained per feature, measured on the reference account
 * (clean v2 boot, ~18 s after login). Update with justification only.
 */
export const DEV_LOAD_EXPECTATIONS: DevLoadExpectations = {
  requiresFocusUi: true,

  // Focus-scoped machinery (2026-11-30, Inventory Principle): the boot
  // surface (SV) keeps its VISIBLE INVENTORY active — user decision
  // 2026-11-30 ("the widgets ARE SV content — stay active at boot").
  // Boot-entitled by VISIBILITY (never by focus):
  // - the five sidebar-widget addon runtimes + their pollers (btc-price,
  //   wallet-balance, live-streams, nostr-majlis reminder + sidebar,
  //   trending — no poller, TTL-cached fetch on mount),
  //   loaded via the stage's widget ensure-load (widgetFor),
  // - the diode trio (bookmarks/messages/notifications): poller intervals
  //   (BookmarkReadStateService, DMService, NotificationsOrchestrator)
  //   and live subs (dm-subscription, notifications-ptag/etag) — they
  //   drive the unread dots on the SV + every FV sidebar,
  // - NDK per-relay connection watchdogs: wsStateMonitor (5 s) +
  //   sleepDetector (10 s) — TWO intervals per CONNECTED relay
  //   (NDKRelayConnectivity), created inside the boot connect chain and
  //   therefore attributed to the NostrTransport caller frame, plus the
  //   single pool prune (12 s). Count tracks the connected pool, cleared
  //   on disconnect.
  // - main.ts boot timers ×2, DiagnosticLogger flush/rotation ×2,
  // - RelayConfig consent interval arms on the FIRST focus-enter, not at
  //   login (cap 1 keeps a focused scene unaccounted-free).
  // Everything else (non-widget addon jobs, domain surfaces) starts when
  // its object is ENTERED (shell/domainShutdown.ts applyFocusMachinery)
  // and belongs to that object's dependency chain. Total boot intervals
  // track the relay pool size — the budget is an upper bound; the real
  // leak detectors are the per-pattern caps.
  // 2026-12-03: raised 100 → 130. Live guard run measured 117 active
  // intervals with ~58 connected relays (2 × pool + prune): the watchdog
  // cap assumed ≤ 50 connected relays, but real-world accounts sit above
  // that. Watchdogs are cleared on relay disconnect (not a leak); the
  // per-pattern cap tracks the same scaling.
  // 2026-12-06: login adds ONE one-shot relay fetch (SusSpamService
  // registry pull, PostLoginService) — user decision: the diode trio is
  // active from boot in every view while its focus objects are visible in
  // the SV (Inventory Principle), so replies/DMs are classified at any
  // moment; the whitelist ("Not spam") must be on board by then. The pull
  // is VISIBILITY-GATED: notifications AND messages both hidden → silent
  // (RAM principle). No persistent machinery: no interval, no
  // subscription, no addon; the fetch-timeout timer is transient
  // (fetchCore, self-clears after EOSE) and gone well before the ~18 s
  // measurement snapshot.
  maxIntervals: 132,
  knownIntervalOrigins: [
    {
      pattern: 'AutoSyncService',
      reason:
        'Easy-Mode list auto-sync (restored under v2, 2026-12-12): ' +
        'startup sync (10 s after login, one-shot) + periodic poller ' +
        '(5 min; 15 min under Data Saver) + back-online catch-up. ' +
        'Multi-device divergence root cause: devices paused the pull ' +
        'machinery, stayed stale for days, then blind-pushed their ' +
        'full state over other devices\u2019 relay changes ' +
        '(docs/features/lists.md 2026-12-12). One interval.',
      max: 1,
    },
    {
      pattern: 'SoundEventsService',
      reason:
        'Sound-events feature (docs/todos/sound-events.md): the ocean-drone ' +
        'subscription poll (8 s) while the sidebar sound toggle is ON. ' +
        'Armed on toggle AND at boot when stored ON (arms only — first tick ' +
        'after 8 s, no transport access before login). When OFF no interval ' +
        'exists. Layers: drone = live relay subs; write-crackle, fetch-blip, ' +
        'publish-tick and the notification/DM arrival blip ride events ' +
        '(storage:written, relay:fetch, relay:publish, notifications:new, ' +
        'dm:new-message — no timer). Zap thunder rides zap:paid (success ' +
        'toast sync).',
      max: 1,
    },
    {
      pattern: 'main.ts',
      reason: 'App boot timers (sync list, interface switch observer)',
      max: 2,
    },
    {
      pattern: 'DiagnosticLogger',
      reason:
        'Log flush/rotation (local IndexedDB ring) — the monitor layer itself',
      max: 2,
    },
    {
      pattern: 'NostrTransport.ts',
      reason:
        'NDK per-relay connection watchdogs (wsStateMonitor 5 s + ' +
        'sleepDetector 10 s, 2× per CONNECTED relay in ' +
        'NDKRelayConnectivity) + the single pool prune (12 s, ' +
        'singleton-guarded). Created inside the boot connect chain → ' +
        'attributed to the app caller frame; cleared on relay disconnect. ' +
        'Cap ≈ 2 × pool (≤ 60 connected) + prune — scaled with the ' +
        'global budget on 2026-12-03 (live run: 117 active, ~58 relays).',
      max: 130,
    },
    {
      pattern: 'BtcPriceSidebarWidget',
      reason: 'Visible sidebar widget — price poller (SV content)',
      max: 1,
    },
    {
      pattern: 'WalletBalanceDisplay',
      reason: 'Visible sidebar widget — balance poller (SV content)',
      max: 1,
    },
    {
      pattern: 'LiveStreamsSidebarWidget',
      reason: 'Visible sidebar widget — live-events poller (SV content)',
      max: 1,
    },
    {
      pattern: 'NostrMajlisReminderService',
      reason: 'Visible sidebar widget — dhikr reminder (SV content)',
      max: 1,
    },
    {
      pattern: 'NostrMajlisSidebarWidget',
      reason: 'Visible sidebar widget — dhikr state poller (SV content)',
      max: 1,
    },
    {
      pattern: 'BookmarkReadStateService',
      reason:
        'Visible diode trio — bookmarks read-marker sync feeds the ' +
        'bookmarks unread dot (Inventory Principle 2026-11-30: diodes ' +
        'ride boot by VISIBILITY)',
      max: 1,
    },
    {
      pattern: 'DMService',
      reason:
        'Visible diode trio — messages pollers (unread dots on the SV + ' +
        'FV sidebars, boot-entitled by visibility)',
      max: 2,
    },
    {
      pattern: 'NotificationsOrchestrator',
      reason:
        'Visible diode trio — notifications poller (unread dots, ' +
        'boot-entitled by visibility)',
      max: 1,
    },
    {
      pattern: 'FollowerNotificationService',
      reason:
        'Visible-inventory addon — follower-change scheduler (3 min seed ' +
        '+ 3 h cadence; boot-entitled by VISIBILITY, user decision ' +
        '2026-12 "sichtbar in SV = läuft" — the detection can never ' +
        'complete within a single object visit)',
      max: 1,
    },
    {
      pattern: 'RelayConfig.ts',
      reason:
        'Relay-list consent check (30 min): armed on the FIRST focus-enter ' +
        '(focus-scoped: silent at pure boot). The published NIP-65/NIP-17 ' +
        'lists must be re-checked while relays are in use so changes from ' +
        'other clients/devices surface the consent dialog instead of ' +
        'silently overwriting — user decision 2026-11-28. Single interval, ' +
        'cleared on logout.',
      max: 1,
    },
    {
      pattern: 'relayRedundancy/index.ts',
      reason:
        'Relay guard LIVE check (30 min): open-only reachability probe of ' +
        'the configured + pool relays (user decision 2026-12-09, toggle in ' +
        'Relay Settings default ON). Runs only logged-in (user:login arms ' +
        'it — counted at boot-with-login, not silent like the consent ' +
        'check); feeds the add/replace prompts + 7-day dead counters; ' +
        'stopped on logout and facade destroy.',
      max: 1,
    },
  ],
  transientIntervalOrigins: [
    {
      pattern: 'ContentProcessor',
      reason: 'Content-scoped timers per rendered note (references/embeds)',
      max: 6,
    },
    {
      pattern: 'NoteStructureBuilder',
      reason: 'Media fallback timers per rendered note structure',
      max: 6,
    },
    {
      pattern: 'QuotedNoteRenderer',
      reason: 'Quote-box timers per rendered quote',
      max: 3,
    },
    {
      pattern: 'UserProfileService',
      reason: 'Profile-fetch timers per rendered author',
      max: 4,
    },
    {
      pattern: 'focusStage',
      reason: 'v2 shell timers for mounted surfaces',
      max: 3,
    },
    {
      pattern: 'setTimeout.wrapped',
      reason: 'Deferred setup timers (setTimeout cb that installs an interval)',
      max: 6,
    },
    {
      pattern: 'fetchCore',
      reason:
        'NDK fetch timeouts — transient, self-clear after response. Also ' +
        'carries the list first publish for all four lists (focus side ' +
        'tasks in shell/domainShutdown.ts): one single-relay REQ per write ' +
        'relay (follows kind:3, mutes kind:10000, tribes kind:30000+5, ' +
        'bookmarks kind:30003+5), at most 4 at a time, once per session — ' +
        'follows/mutes/tribes on the first focus of their closure, ' +
        'bookmarks like its sibling side task via the visible-object ' +
        'trio (an empty local list never fetches)',
      max: 8,
    },
    {
      pattern: 'FeedOrchestrator.poll',
      reason: 'Poll burst (per-source fetch timeouts during one poll cycle)',
      max: 10,
    },
    {
      pattern: 'BookingService',
      reason: 'Calendar booking-config fetch timeouts (self-clear)',
      max: 8,
    },
    {
      pattern: 'FollowerCountService',
      reason: 'Followers pagination fetch timers (self-clear)',
      max: 4,
    },
    {
      pattern: 'QuoteOrchestrator',
      reason: 'Quote fetch timeouts (self-clear)',
      max: 4,
    },
    {
      pattern: 'ndk-cache-dexie',
      reason:
        'Upstream NDK cache dump timer from NDKCacheAdapterDexie.processFilter, self-clearing; stable x4 on the reference account (6 relays, active subscriptions), no growth across guard runs',
      max: 4,
    },
    {
      pattern: 'deps/dist-',
      reason:
        'Upstream NDK bundle timers with anonymous frames (deps re-bundle ' +
        'strips the function name the ndk-cache-dexie pattern matched on) ' +
        '— same x4 cache-adapter timers, self-clearing; overflow surfaces ' +
        'as a transient-cap violation, not a silent pass',
      max: 4,
    },
  ],
  forbiddenIntervalOrigins: [
    {
      pattern: 'ArticleNotificationService',
      reason: 'v1 article notifications — stopped under v2',
    },
    // NOTE: there is deliberately NO forbidden pattern for loadListManagers:
    // the v1 sidebar managers themselves create no intervals, and the ONLY
    // interval reachable through that chain is the BookmarkReadStateService
    // diode (started at login, whitelisted above, deliberately NOT stopped
    // by teardownClassicListManagers — see MainLayout). A pattern on the
    // chain's function name could only ever fire via raw stack-frame
    // attribution (dev quirk) and flagged exactly that whitelisted diode.
    // Any real future leak in that chain surfaces as an unaccounted origin
    // in the interval-budget check instead.
    {
      pattern: 'profileBlinking',
      reason:
        'Blink timers self-destroy on detach — running ones here = leak regression',
    },
  ],

  // Focus-scoped machinery (2026-11-30): ZERO non-widget addons at boot.
  // The five sidebar-widget addons (BOOT_WIDGET_ADDON_IDS) are the ONLY
  // legitimate boot loads — their widgets ARE the SV content (user
  // decision). Everything else loads when its circle is entered
  // (on-demand pair) — any other boot load is a violation, so every other
  // registry id is on-demand here.
  maxAddons: 5,
  onDemandAddonIds: Object.values(HIDDEN_ADDON_DOMAINS).filter(
    id =>
      !BOOT_WIDGET_ADDON_IDS.includes(id) &&
      !VISIBLE_INVENTORY_ADDON_IDS.includes(id)
  ),
  widgetGatedAddonIds: [...BOOT_WIDGET_ADDON_IDS],
  visibleInventoryAddonIds: [...VISIBLE_INVENTORY_ADDON_IDS],

  // Focus-scoped: no live subscriptions at boot EXCEPT the majlis dhikr
  // trio (visible majlis widget — SV content) and the diode trio's subs
  // (the unread dots ride boot by VISIBILITY — Inventory Principle
  // 2026-11-30). Hidden messages/notifications shed their subs via
  // SERVICE_HIDDEN_SUBS below.
  allowedRelaySubscriptionIds: [
    'nostr-majlis-dhikr-rounds',
    'nostr-majlis-dhikr-commits',
    'nostr-majlis-dhikr-moderation',
    'dm-subscription',
    'notifications-ptag',
    'notifications-etag',
  ],
  widgetGatedRelaySubscriptionIds: [],

  maxPrimaryContentChildren: 0,
};

export interface LoadGuardResult {
  ok: boolean;
  violations: string[];
  warnings: string[];
}

function violationsForIntervals(
  snapshot: DevLoadSnapshot,
  e: DevLoadExpectations
): string[] {
  const out: string[] = [];
  // Known (whitelisted) origins win over forbidden patterns: origin
  // attribution can layer caller context into one string (dev stack quirks),
  // and an explicitly justified diode timer must never be flagged by a
  // forbidden pattern matching that layered context.
  const knownPatterns = e.knownIntervalOrigins.map(k => k.pattern);
  const isKnown = (origin: string): boolean =>
    knownPatterns.some(p => origin.includes(p));
  for (const f of e.forbiddenIntervalOrigins) {
    const hits = snapshot.intervals.filter(
      i => i.origin.includes(f.pattern) && !isKnown(i.origin)
    );
    if (hits.length > 0) {
      out.push(
        `forbidden interval "${f.pattern}" running under v2 (${hits.length}×): ${f.reason}`
      );
    }
  }
  for (const k of e.knownIntervalOrigins) {
    const hits = snapshot.intervals.filter(i => i.origin.includes(k.pattern));
    const cap = k.max ?? 0;
    if (hits.length > cap) {
      out.push(
        `interval origin "${k.pattern}" over budget: ${hits.length} active, expected ≤ ${cap} — ${k.reason}`
      );
    }
  }
  for (const t of e.transientIntervalOrigins) {
    const hits = snapshot.intervals.filter(i => i.origin.includes(t.pattern));
    const cap = t.max ?? 0;
    if (hits.length > cap) {
      out.push(
        `transient interval "${t.pattern}" over its cap: ${hits.length} active, expected ≤ ${cap} — ${t.reason}`
      );
    }
  }
  // The budget covers non-transient intervals: boot machinery + diodes +
  // anything unaccounted. Content-scoped/transient origins have their own
  // caps above.
  const transientPatterns = e.transientIntervalOrigins.map(t => t.pattern);
  const budgeted = snapshot.intervals.filter(
    i => !transientPatterns.some(p => i.origin.includes(p))
  );
  if (budgeted.length > e.maxIntervals) {
    const known = e.knownIntervalOrigins.map(k => k.pattern);
    const unknown = budgeted.filter(
      i => !known.some(p => i.origin.includes(p))
    );
    out.push(
      `interval budget exceeded: ${budgeted.length} active (excl. transient), ` +
        `expected ≤ ${e.maxIntervals}${
          unknown.length
            ? ` — new/unaccounted origins (${unknown.length}):\n${unknown
                .map(i => `  · ${i.origin} (age ${i.ageMin} min)`)
                .join('\n')}`
            : ''
        }`
    );
  }
  return out;
}

function violationsForAddons(
  snapshot: DevLoadSnapshot,
  e: DevLoadExpectations
): string[] {
  const out: string[] = [];
  const loaded = snapshot.addons.loaded;
  const visibleInventory = e.visibleInventoryAddonIds ?? [];
  for (const id of e.onDemandAddonIds) {
    if (loaded.includes(id)) {
      out.push(
        `on-demand addon "${id}" loaded at boot — must load only while its object is open`
      );
    }
  }
  // Widget-gated / visibility-entitled addons are legitimately on top of
  // the clean-boot budget (each one is +1 while its widget/circle is on
  // the SV).
  const extraLoaded = loaded.filter(
    id => e.widgetGatedAddonIds.includes(id) || visibleInventory.includes(id)
  ).length;
  if (loaded.length > e.maxAddons + extraLoaded) {
    out.push(
      `addon load budget exceeded: ${loaded.length} loaded, expected ≤ ` +
        `${e.maxAddons + extraLoaded} ` +
        `(new additions need a boot-load reason or on-demand loading)`
    );
  }
  return out;
}

function checkRelaySubscriptions(
  snapshot: DevLoadSnapshot,
  e: DevLoadExpectations
): { violations: string[]; warnings: string[] } {
  const violations: string[] = [];
  const warnings: string[] = [];
  for (const sub of snapshot.relaySubscriptions) {
    if (e.allowedRelaySubscriptionIds.includes(sub.subId)) continue;
    if (e.widgetGatedRelaySubscriptionIds.includes(sub.subId)) {
      warnings.push(
        `widget-gated relay subscription "${sub.subId}" active — confirm its widget is actually on stage`
      );
    } else {
      violations.push(
        `unknown relay subscription "${sub.subId}" (${sub.kinds}) — declare it in DevLoadExpectations with a reason`
      );
    }
  }
  return { violations, warnings };
}

/**
 * Hidden-state resolution (Phase 6, hidden objects): the base contract is
 * the clean-boot REFERENCE (everything visible). Hidden objects reduce the
 * budgets — hidden = stilllegung (RAM principle), the hidden machinery
 * must NOT be running:
 *
 * - maxAddons derives from the LIVE registry size (registered − on-demand
 *   − widget-gated) minus the hidden always-on addons — provable: their
 *   runtimes are switched off via `<id>:addon-toggle`
 *   (shell/domainShutdown.ts), the loaded count drops by exactly one per
 *   hidden always-on addon. On-demand and widget-gated addons are never
 *   part of the boot baseline.
 * - GroupChatsService.tick cap → 0 when group-chats is hidden (the addon
 *   poller stops with the runtime; a lingering tick = violation).
 * - BookmarkReadStateService cap → 0 when bookmarks is hidden (2026-11-23
 *   flag sync): the read-marker sync exists only to feed the bookmarks
 *   diode. The service is login-started CORE machinery, not runtime-
 *   scoped — the addon shutdown alone would leave its interval running;
 *   the service's focus:objects-hidden-changed stop() kills it and this
 *   cap proves it (lingering interval = violation).
 * - hiddenAddonIds → evaluateLoadGuard reports a loaded hidden addon as
 *   VIOLATION (not just a lower budget — explicit enforcement).
 *
 * Deliberately NOT reduced: interval caps that are upper bounds on
 * machinery whose per-addon timer share we cannot attribute (AddonLoader
 * runInit ×6 across 12 addons, anonymous module-layer timers) — hidden
 * machinery stopping can only LOWER the count, never break an upper
 * bound; a shrunk-but-wrong cap would create false FAILs. See
 * hidden-objects.md Phase 6 rationale.
 * Pure: the base contract object is never mutated.
 */
/** Live relay-subscription ids a hidden service-backed domain must shed. */
const SERVICE_HIDDEN_SUBS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    messages: ['dm-subscription'],
    notifications: ['notifications-ptag', 'notifications-etag'],
  });

export function resolveExpectationsForHiddenState(
  hiddenIds: readonly string[],
  /** Unused under the focus-scoped contract (boot budget is zero) — kept
   * for call-site compatibility. */
  _registeredAddons?: number
): DevLoadExpectations {
  const e: DevLoadExpectations = {
    ...DEV_LOAD_EXPECTATIONS,
    knownIntervalOrigins: DEV_LOAD_EXPECTATIONS.knownIntervalOrigins.map(k => ({
      ...k,
    })),
    hiddenAddonIds: [],
  };
  for (const id of hiddenIds) {
    const addonId = HIDDEN_ADDON_DOMAINS[id];
    if (!addonId) {
      // Service-backed domain: a hidden messages/notifications domain
      // must not hold its live subscriptions — a lingering one is a
      // violation (same philosophy as hiddenAddonIds).
      const subs = SERVICE_HIDDEN_SUBS[id];
      if (subs) {
        e.allowedRelaySubscriptionIds = e.allowedRelaySubscriptionIds.filter(
          s => !subs.includes(s)
        );
      }
      continue; // non-addon domain (mutes/follows: no addon, graph-locked)
    }
    e.hiddenAddonIds?.push(addonId);
  }
  // Focus-scoped machinery (2026-11-30): the boot budget is the FIVE
  // widget-backed addons (visible sidebar widgets = SV content) —
  // nothing else auto-loads; machinery follows the focus. The hidden set
  // only tightens hiddenAddonIds enforcement (loaded hidden runtime =
  // leak). Focused scenes legitimately exceed the boot contract; the
  // guard's clean-boot run measures the SV.
  e.maxAddons = 5;
  return e;
}

/**
 * Pure evaluation: a live snapshot vs. the committed expectations.
 * `ok === false` only on violations; warnings are advisory.
 */
export function evaluateLoadGuard(
  snapshot: DevLoadSnapshot,
  expectations: DevLoadExpectations
): LoadGuardResult {
  const violations: string[] = [];
  const warnings: string[] = [];

  if (snapshot.focusUiActive !== expectations.requiresFocusUi) {
    return {
      ok: false,
      warnings,
      violations: [
        'Focus UI is not the active interface — run the guard on a clean v2 surface (?focusui=1 or the v1 sidebar switch)',
      ],
    };
  }

  violations.push(...violationsForIntervals(snapshot, expectations));
  violations.push(...violationsForAddons(snapshot, expectations));
  // Hidden objects (Phase 6): a hidden addon's runtime must be OFF —
  // loaded anyway = the stilllegung did not reach this addon (RAM leak).
  for (const id of expectations.hiddenAddonIds ?? []) {
    if (snapshot.addons.loaded.includes(id)) {
      violations.push(
        `hidden object's addon "${id}" is loaded — hiding must switch the ` +
          'runtime off (shell/domainShutdown.ts); unhide to restore it'
      );
    }
  }

  const subs = checkRelaySubscriptions(snapshot, expectations);
  violations.push(...subs.violations);
  warnings.push(...subs.warnings);
  for (const id of expectations.widgetGatedAddonIds) {
    if (snapshot.addons.loaded.includes(id)) {
      warnings.push(
        `widget-gated addon "${id}" loaded — confirm its widget is actually on stage`
      );
    }
  }

  if (
    snapshot.v1.primaryContentChildren > expectations.maxPrimaryContentChildren
  ) {
    violations.push(
      `v1 primary content mounted while v2 is active: ${snapshot.v1.primaryContentChildren} children ` +
        '(MainLayout did not unmount — double-betrieb)'
    );
  }

  return { ok: violations.length === 0, violations, warnings };
}
