/**
 * Hidden-domain shutdown (v2) — the RAM principle applied to hidden
 * objects (docs/todos/hidden-objects.md, Phase 4).
 *
 * Hiding an addon-backed domain must not just remove the circle: the
 * addon's machinery (background polling, relay subscriptions, runtime
 * memory) is switched OFF entirely — the same code path the classic
 * Settings toggle uses, so every gate (ISL icons, NoteMenu entries,
 * widget availability) reacts identically. Unhide reverses it: the addon
 * is re-enabled and reloads lazily.
 *
 * Domain → addon mapping (ids where they differ): majlis → nostr-majlis,
 * word-filter → wordfilter. bookmarks + tribes joined 2026-11-23: their
 * hide flips the master flag like every addon domain (v1 addon switch
 * reads the same flag — user-verified sync). mutes has no addon (no
 * flag) and is practically locked (`social` requires it).
 *
 * Two more entry points keep the v2 contract "circle visible on the SV
 * ⟺ machinery on" true in EVERY situation (2026-11-24):
 *
 * - reconcileDomainShutdown(): boot-time alignment — the stage calls it
 *   with the persisted hidden set; every drifted flag is corrected. The
 *   stored hidden set is the single source of truth in v2.
 * - migrateV1AddonsToHiddenStore(): the one-time v1 → v2 migration path.
 *   The addon flags are the v1 user's decisions; the raw per-account
 *   value maps them into the hidden set (explicit OFF → circle lands in
 *   the hidden drawer, explicit ON / never-touched → visible circle).
 *   Core objects have no v1 switch at all — they are not part of the
 *   mapping and are always visible circles.
 */

import { TypedEventBus } from '../core/TypedEventBus';
import type { AppEventName } from '../core/events';
import { ModuleLoader } from '../core/ModuleLoader';
import { HIDDEN_ADDON_DOMAINS } from './hiddenAddonDomains';
import { loadHiddenObjectIds, saveHiddenObjectIds } from './hiddenObjectsStore';
import { FOCUS_DOMAIN_REQUIRES } from './focusDependencyGraph';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';
import { diagLog } from '../services/DiagnosticLogger';
import type { DMsModuleApi } from '../modules/dms/contracts';
import type { NotificationsModuleApi } from '../modules/notifications/contracts';
import {
  isAnalyticsEnabled,
  setAnalyticsEnabled,
} from '../addons/analytics/index';
import { isBadgesEnabled, setBadgesEnabled } from '../addons/badges/index';
import {
  isBookmarksEnabled,
  setBookmarksEnabled,
} from '../addons/bookmarks/index';
import {
  isBulkDeleteEnabled,
  setBulkDeleteEnabled,
} from '../addons/bulk-delete/index';
import {
  isCalendarEnabled,
  setCalendarEnabled,
} from '../addons/calendar/index';
import {
  isContentWordFilterEnabled,
  setContentWordFilterEnabled,
} from '../addons/content-word-filter/index';
import {
  isCustomEmojisEnabled,
  setCustomEmojisEnabled,
} from '../addons/custom-emojis/index';
import {
  isFeedbackBoardEnabled,
  setFeedbackBoardEnabled,
} from '../addons/feedback-board/index';
import {
  isFollowPacksEnabled,
  setFollowPacksEnabled,
} from '../addons/follow-packs/index';
import {
  isFollowerNotificationEnabled,
  setFollowerNotificationEnabled,
} from '../addons/follower-notification/index';
import {
  isGroupChatsEnabled,
  setGroupChatsEnabled,
} from '../addons/group-chats/index';
import {
  isHashtagSubscriptionsEnabled,
  setHashtagSubscriptionsEnabled,
} from '../addons/hashtag-subscriptions/index';
import {
  isLiveStreamsEnabled,
  setLiveStreamsEnabled,
} from '../addons/live-streams/index';
import {
  isMarketplaceEnabled,
  setMarketplaceEnabled,
} from '../addons/marketplace/index';
import {
  isNostrMajlisEnabled,
  setNostrMajlisEnabled,
} from '../addons/nostr-majlis/index';
import {
  isNoteTakingEnabled,
  setNoteTakingEnabled,
} from '../addons/note-taking/index';
import {
  isProfileRecognitionEnabled,
  setProfileRecognitionEnabled,
} from '../addons/profile-recognition/index';
import {
  isScheduledPostsEnabled,
  setScheduledPostsEnabled,
} from '../addons/scheduled-posts/index';
import { isTribesEnabled, setTribesEnabled } from '../addons/tribes/index';
import {
  isWalletBalanceEnabled,
  setWalletBalanceEnabled,
} from '../addons/wallet-balance/index';
import {
  isBtcPriceEnabled,
  setBtcPriceEnabled,
} from '../addons/btc-price/index';
import {
  isTrendingEnabled,
  setTrendingEnabled,
} from '../addons/trending/index';

interface DomainAddon {
  /** AddonLoader registry id (differs from the domain id for majlis). */
  addonId: string;
  /** The addon's raw per-account master flag — null = v1 never decided. */
  storageKey: (typeof StorageKeys)[keyof typeof StorageKeys];
  /** Effective master flag (per-account value, flat-storage fallback). */
  isEnabled(): boolean;
  /** Writes the master flag (per-account + flat fallback, in sync). */
  setEnabled(enabled: boolean): void;
}

/** Addon-backed focus domains. mutes is absent (no addon — see header). */
const DOMAIN_ADDONS: Record<string, DomainAddon> = {
  analytics: {
    addonId: 'analytics',
    storageKey: StorageKeys.ANALYTICS_ENABLED,
    isEnabled: isAnalyticsEnabled,
    setEnabled: setAnalyticsEnabled,
  },
  badges: {
    addonId: 'badges',
    storageKey: StorageKeys.BADGES_ENABLED,
    isEnabled: isBadgesEnabled,
    setEnabled: setBadgesEnabled,
  },
  bookmarks: {
    addonId: 'bookmarks',
    storageKey: StorageKeys.BOOKMARKS_ADDON_ENABLED,
    isEnabled: isBookmarksEnabled,
    setEnabled: setBookmarksEnabled,
  },
  'bulk-delete': {
    addonId: 'bulk-delete',
    storageKey: StorageKeys.BULK_DELETE_ENABLED,
    isEnabled: isBulkDeleteEnabled,
    setEnabled: setBulkDeleteEnabled,
  },
  calendar: {
    addonId: 'calendar',
    storageKey: StorageKeys.CALENDAR_ENABLED,
    isEnabled: isCalendarEnabled,
    setEnabled: setCalendarEnabled,
  },
  'word-filter': {
    addonId: 'wordfilter',
    storageKey: StorageKeys.CONTENT_WORD_FILTER_ENABLED,
    isEnabled: isContentWordFilterEnabled,
    setEnabled: setContentWordFilterEnabled,
  },
  'custom-emojis': {
    addonId: 'custom-emojis',
    storageKey: StorageKeys.CUSTOM_EMOJIS_ENABLED,
    isEnabled: isCustomEmojisEnabled,
    setEnabled: setCustomEmojisEnabled,
  },
  'feedback-board': {
    addonId: 'feedback-board',
    storageKey: StorageKeys.FEEDBACK_BOARD_ENABLED,
    isEnabled: isFeedbackBoardEnabled,
    setEnabled: setFeedbackBoardEnabled,
  },
  'follow-packs': {
    addonId: 'follow-packs',
    storageKey: StorageKeys.FOLLOW_PACKS_ENABLED,
    isEnabled: isFollowPacksEnabled,
    setEnabled: setFollowPacksEnabled,
  },
  'follower-notification': {
    addonId: 'follower-notification',
    storageKey: StorageKeys.FOLLOWER_NOTIFICATION_ENABLED,
    isEnabled: isFollowerNotificationEnabled,
    setEnabled: setFollowerNotificationEnabled,
  },
  'group-chats': {
    addonId: 'group-chats',
    storageKey: StorageKeys.GROUP_CHATS_ENABLED,
    isEnabled: isGroupChatsEnabled,
    setEnabled: setGroupChatsEnabled,
  },
  'hashtag-subscriptions': {
    addonId: 'hashtag-subscriptions',
    storageKey: StorageKeys.HASHTAG_SUBSCRIPTIONS_ENABLED,
    isEnabled: isHashtagSubscriptionsEnabled,
    setEnabled: setHashtagSubscriptionsEnabled,
  },
  'live-streams': {
    addonId: 'live-streams',
    storageKey: StorageKeys.LIVE_STREAMS_ENABLED,
    isEnabled: isLiveStreamsEnabled,
    setEnabled: setLiveStreamsEnabled,
  },
  marketplace: {
    addonId: 'marketplace',
    storageKey: StorageKeys.MARKETPLACE_ENABLED,
    isEnabled: isMarketplaceEnabled,
    setEnabled: setMarketplaceEnabled,
  },
  majlis: {
    addonId: 'nostr-majlis',
    storageKey: StorageKeys.NOSTR_MAJLIS_ENABLED,
    isEnabled: isNostrMajlisEnabled,
    setEnabled: setNostrMajlisEnabled,
  },
  'note-taking': {
    addonId: 'note-taking',
    storageKey: StorageKeys.NOTE_TAKING_ENABLED,
    isEnabled: isNoteTakingEnabled,
    setEnabled: setNoteTakingEnabled,
  },
  faces: {
    addonId: 'profile-recognition',
    // NOT a boolean: the recognition WINDOW (days, 0 = disabled). Hide
    // writes 0, unhide resets to the 90-day default — the v1 settings
    // switch semantics (ProfileRecognitionSettings.saveWindow).
    storageKey: StorageKeys.PROFILE_RECOGNITION_WINDOW,
    isEnabled: isProfileRecognitionEnabled,
    setEnabled: setProfileRecognitionEnabled,
  },
  'scheduled-posts': {
    addonId: 'scheduled-posts',
    storageKey: StorageKeys.SCHEDULED_POSTS_ENABLED,
    isEnabled: isScheduledPostsEnabled,
    setEnabled: setScheduledPostsEnabled,
  },
  tribes: {
    addonId: 'tribes',
    storageKey: StorageKeys.TRIBES_ADDON_ENABLED,
    isEnabled: isTribesEnabled,
    setEnabled: setTribesEnabled,
  },
  'wallet-balance': {
    addonId: 'wallet-balance',
    storageKey: StorageKeys.WALLET_BALANCE_ADDON_ENABLED,
    isEnabled: isWalletBalanceEnabled,
    setEnabled: setWalletBalanceEnabled,
  },
  'btc-price': {
    addonId: 'btc-price',
    storageKey: StorageKeys.BTC_PRICE_ENABLED,
    isEnabled: isBtcPriceEnabled,
    setEnabled: setBtcPriceEnabled,
  },
  trending: {
    addonId: 'trending',
    storageKey: StorageKeys.TRENDING_ENABLED,
    isEnabled: isTrendingEnabled,
    setEnabled: setTrendingEnabled,
  },
};

/**
 * Service-backed focus domains (Phase 4.5 "Live-Sub-Stilllegung"):
 * messages + notifications are not addon-backed — their machinery is
 * the dms / notifications module API (start/stop). Hide = stop(): the
 * service unsubscribes its live subs (dm-subscription, notifications-
 * ptag/etag) and clears its timers. Unhide = fresh start(): both
 * services self-guard (no user → no-op), and the module runtimes init
 * at login (activation: 'login'), so getApi() is available post-login;
 * ensure() covers the pre-login edge.
 */
const SERVICE_DOMAINS: Readonly<Record<string, string>> = Object.freeze({
  messages: 'dms',
  notifications: 'notifications',
});

/**
 * Consistency guard: the setter map's id pairs must match the pure leaf
 * map (hiddenAddonDomains.ts) — a drift breaks the load-guard budget
 * math silently.
 */
if (import.meta.env?.DEV) {
  for (const [id, addonId] of Object.entries(HIDDEN_ADDON_DOMAINS)) {
    const entry = DOMAIN_ADDONS[id];
    if (!entry || entry.addonId !== addonId) {
      console.error(
        `[domainShutdown] id map drift for "${id}": ` +
          `expected addon "${addonId}", got "${entry?.addonId ?? 'missing'}"`
      );
    }
  }
}

/**
 * Flip ONE addon domain to the desired state: master flag first (the
 * loaders' activate() checks isEnabled() and would otherwise skip the
 * load), then the same event the classic settings toggle emits — the
 * AddonLoader loads/destroys the single addon (dynamic event name,
 * declared in events.ts — cast like AddonToggleView does).
 */
function applyAddonState(addon: DomainAddon, enabled: boolean): void {
  addon.setEnabled(enabled);
  diagLog('addons', enabled ? 'addons_toggle_on' : 'addons_toggle_off', {
    id: addon.addonId,
    reason: 'hidden-objects',
  });
  TypedEventBus.getInstance().emit(
    `${addon.addonId}:addon-toggle` as AppEventName,
    {
      enabled,
    }
  );
}

/** Start (unhide) / stop (hide) one service-backed domain's machinery. */
function applyServiceState(
  id: string,
  moduleId: string,
  enabled: boolean
): void {
  const loader = ModuleLoader.getInstance();
  if (enabled) {
    // Fresh start. ensure() covers the edge where the module runtime is
    // not initialized yet; both services self-guard (no logged-in user
    // → no-op).
    void loader
      .ensure(moduleId)
      .then(api => {
        if (moduleId === 'dms') void (api as DMsModuleApi | null)?.start();
        else void (api as NotificationsModuleApi | null)?.start();
      })
      .catch(() => {}); // module load failure — nothing to start
  } else {
    // Stop the machinery (live subs closed, timers cleared).
    if (moduleId === 'dms') loader.getApi<DMsModuleApi>(moduleId)?.stop();
    else loader.getApi<NotificationsModuleApi>(moduleId)?.stop();
  }
  diagLog('system', enabled ? 'domain_service_start' : 'domain_service_stop', {
    domain: id,
    moduleId,
    reason: 'hidden-objects',
  });
}

/**
 * Apply the hidden-set delta to the addons: newly hidden addon domains
 * go OFF (runtime destroyed via <id>:addon-toggle). Focus-scoped
 * machinery (2026-11-30): newly UNhidden domains get only their master
 * flag back — the CIRCLE returns, its machinery does NOT. Machinery
 * follows the focus, not visibility: entering the object starts
 * everything (applyFocusMachinery), so no addon-toggle ON event (the
 * loader would load the runtime) and no service start here.
 */
export function applyDomainShutdown(
  previousHidden: readonly string[],
  nextHidden: readonly string[]
): void {
  const newlyHidden = nextHidden.filter(id => !previousHidden.includes(id));
  const newlyShown = previousHidden.filter(id => !nextHidden.includes(id));
  for (const id of newlyHidden) {
    const addon = DOMAIN_ADDONS[id];
    if (addon) {
      applyAddonState(addon, false);
      continue;
    }
    const moduleId = SERVICE_DOMAINS[id];
    if (moduleId) applyServiceState(id, moduleId, false);
  }
  for (const id of newlyShown) {
    const addon = DOMAIN_ADDONS[id];
    // Flag only — availability gate for affordances. Service domains
    // need no restore: the machinery driver starts them fresh.
    if (addon) addon.setEnabled(true);
  }
  // Re-sync the machinery with the new visibility (a newly shown trio
  // domain starts its diode machinery; a newly hidden one is already
  // stopped above — the delta recomputes the desired state idempotently).
  void applyFocusMachinery(focusedDomainIdRef());
}

/**
 * Boot-time alignment (v2, focus-scoped): the persisted hidden set stays
 * the single source of truth for VISIBILITY — every addon flag that
 * drifted from it is corrected (fresh profile: flags go ON so
 * affordances are available). Machinery is NOT started here: the boot
 * surface (SV) is absolutely silent — no timers, no subscriptions, no
 * sockets, no addon runtimes. Runtimes and live services start when a
 * circle is ENTERED (applyFocusMachinery); hidden domains are stopped
 * defensively in case anything drifted.
 */
export function reconcileDomainShutdown(hidden: readonly string[]): void {
  for (const [id, addon] of Object.entries(DOMAIN_ADDONS)) {
    const desired = !hidden.includes(id);
    if (addon.isEnabled() === desired) continue;
    applyAddonState(addon, desired);
  }
  // Service domains: boot silence — the machinery driver decides the
  // actual desired state (diode trio) right after this via
  // applyFocusMachinery(null) from the stage mount.
  for (const [id, moduleId] of Object.entries(SERVICE_DOMAINS)) {
    applyServiceState(id, moduleId, false);
  }
  // Reset the delta baseline: the boot call re-derives the desired set
  // (trio-visible domains) from scratch instead of diffing against a
  // stale pre-reload state.
  appliedDomains = null;
}

// ============================================================================
// Focus-scoped machinery — "only the focus lives"
// ============================================================================
// The release contract (user, 2026-11-30): logging in lands on the SV and
// NOTHING fires — no timers, no subscriptions, no relay sockets, no addon
// runtimes, diodes and widgets included. Machinery exists ONLY while a
// domain is focused, and only for the focused object plus its transitive
// dependency chain (FOCUS_DOMAIN_REQUIRES). Leaving the focus (or
// switching objects) silences everything the new focus does not need.
//
// Visibility (the hidden set) keeps its meaning: the user's circle
// preference, gating affordances. It no longer starts machinery.
//
// Addon runtimes load/unload through AddonLoader's on-demand pair
// (ensureLoaded / deactivateOnDemand) — the user's master flags are NOT
// touched, so Settings-era semantics (availability) stay intact.

/**
 * Addons whose runtimes are shared surface infrastructure: they render
 * content or affordances inside OTHER objects' surfaces (emoji text,
 * content filtering, the ISL bookmark action). Loaded whenever ANY
 * focus is active, unloaded with the last one. Ids are ADDON registry
 * ids (a domain id works too when the addonId is identical — resolved
 * at use site).
 */
const CONTENT_INFRA_ADDONS: readonly string[] = Object.freeze([
  'bookmarks',
  'custom-emojis',
  'content-word-filter',
  'wordfilter',
]);

/**
 * One-shot relay fetches that a focus closure needs before its surfaces
 * render (per login session — re-armed on every login/logout). Key =
 * domain id, value = the fetches its closure-enter triggers.
 */
type FocusSideTask = () => Promise<void>;

async function loadFollowListSideTask(): Promise<void> {
  const { AuthService } = await import('../services/AuthService');
  const pubkey = AuthService.getInstance().getCurrentUser()?.pubkey;
  if (!pubkey) return;
  const { UserService } = await import('../services/UserService');
  const followingPubkeys =
    await UserService.getInstance().getUserFollowing(pubkey);
  const { AppState } = await import('../services/AppState');
  AppState.getInstance().setState('user', { followingPubkeys });
}

async function syncPetnamesSideTask(): Promise<void> {
  const { PetnameService } = await import('../services/PetnameService');
  await PetnameService.getInstance()
    .syncFromRelays()
    .catch(() => {});
}

/**
 * A fresh account's lists only exist locally (onboarding follow packs,
 * automatic mutes from DM spam / sus classification, bookmarks, tribes);
 * v2 has no event-driven push, so their first relay event is never
 * published. One-shot per session: publish a list when no write relay
 * holds it yet (AutoSyncService proves the absence first).
 *
 * The four tasks share ONE memoized import: they run in the same tick and
 * concurrent dynamic imports of the same specifier race in the mock
 * registry — the losing import never resolves.
 */
type ListFirstPublishApi = typeof import('../services/AutoSyncService');
let firstPublishApi: Promise<ListFirstPublishApi> | null = null;
function firstPublishApiOnce(): Promise<ListFirstPublishApi> {
  firstPublishApi ??= import('../services/AutoSyncService');
  return firstPublishApi;
}

const firstPublishListSideTask =
  (listType: 'follows' | 'mutes' | 'tribes' | 'bookmarks') =>
  async (): Promise<void> => {
    const { AutoSyncService } = await firstPublishApiOnce();
    await AutoSyncService.getInstance().publishListIfAbsent(listType);
  };

async function syncSoftMutesSideTask(): Promise<void> {
  const { SoftMuteService } = await import('../services/SoftMuteService');
  await SoftMuteService.getInstance()
    .syncFromRelays()
    .catch(() => {});
}

async function syncSusSpamSideTask(): Promise<void> {
  const { SusSpamService } = await import('../services/SusSpamService');
  await SusSpamService.getInstance()
    .syncFromRelays()
    .catch(() => {});
}

async function syncBookmarkReadStateSideTask(): Promise<void> {
  const { BookmarkReadStateService } = await import(
    '../services/BookmarkReadStateService'
  );
  await BookmarkReadStateService.getInstance().start();
}

async function initDmToastNotifierSideTask(): Promise<void> {
  const { DMToastNotifier } = await import('../services/dm/DMToastNotifier');
  DMToastNotifier.getInstance();
}

/**
 * Addons backing VISIBLE sidebar widgets (user decision 2026-11-30: the
 * widgets ARE SV content — they stay active at boot). The focus driver
 * must never unload them, otherwise leaving a focus ping-pongs with the
 * stage's widget ensure-load. Ids = ADDON registry ids.
 */
async function visibleWidgetAddonIds(): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const [{ isBtcPriceEnabled, isBtcPriceSidebarWidget }, tw, lw, ws, mj] =
      await Promise.all([
        import('../addons/btc-price/index'),
        import('../addons/trending/index'),
        import('../addons/live-streams/index'),
        import('../addons/wallet-balance/index'),
        import('../addons/nostr-majlis/index'),
      ]);
    if (isBtcPriceEnabled() && isBtcPriceSidebarWidget()) out.add('btc-price');
    if (tw.isTrendingEnabled() && tw.isTrendingSidebarWidget()) {
      out.add('trending');
    }
    if (ws.isWalletBalanceEnabled()) out.add('wallet-balance');
    if (lw.isLiveStreamsEnabled() && lw.isLiveStreamsSidebarWidget()) {
      out.add('live-streams');
    }
    const majlis = mj.getNostrMajlisSettings();
    if (majlis.sidebarWidget || majlis.quranDaily) out.add('nostr-majlis');
  } catch {
    // Registry unavailable — nothing widget-backed to protect.
  }
  return out;
}

const FOCUS_SIDE_TASKS: Readonly<Record<string, readonly FocusSideTask[]>> =
  Object.freeze({
    follows: [
      loadFollowListSideTask,
      syncPetnamesSideTask,
      firstPublishListSideTask('follows'),
    ],
    // Muted sits in social's closure — the first Timeline focus also runs
    // the mute-list first publish (automatic sus/DM mutes leave the device).
    muted: [firstPublishListSideTask('mutes')],
    tribes: [firstPublishListSideTask('tribes')],
    bookmarks: [
      syncBookmarkReadStateSideTask,
      firstPublishListSideTask('bookmarks'),
    ],
    social: [syncSusSpamSideTask],
    notifications: [syncSoftMutesSideTask],
    messages: [initDmToastNotifierSideTask],
  });

let focusedDomainId: string | null = null;
/** The domain set whose machinery is currently APPLIED (delta baseline —
 * survives idempotent re-runs, hidden-set changes and focus switches). */
let appliedDomains: Set<string> | null = null;
const sideTasksDone = new Set<string>();

/** Diode-base trio: these three drive the unread diodes on the SV and in
 * every FV sidebar — their machinery runs while the object is VISIBLE
 * (not hidden), independent of the focus (user contract 2026-11-30). */
const BASE_DIODE_DOMAINS: readonly string[] = Object.freeze([
  'notifications',
  'messages',
  'bookmarks',
]);

/** Addon domains with the SAME visibility entitlement as the diode trio
 * (machinery runs while the object is VISIBLE, independent of the focus):
 * the follower-change detection is a 3h-cadence scheduler — its result
 * can NEVER arrive within a single object visit (first check after 3
 * minutes, seed is silent), so load-on-focus would make the feature
 * dead code under the focus machinery (user decision 2026-12:
 * "sichtbar in SV = läuft"). Unlike the trio these are ADDON domains —
 * the addon delta below does the load/unload work. */
const BASE_VISIBLE_ADDON_DOMAINS: readonly string[] = Object.freeze([
  'follower-notification',
  // Feedback Board watcher: 60-min poll of the public board events — its
  // notifications must arrive while the board is closed, so load-on-focus
  // would make the watcher blind. Same visibility entitlement
  // ("sichtbar in SV = läuft", user decision 2026-12).
  'feedback-board',
]);

/** Is the domain's machinery currently applied? (badge-manager seam —
 * the diode mirrors this state: active ⟺ diode may show). */
export function isFocusMachineryActive(domainId: string): boolean {
  return appliedDomains?.has(domainId) ?? false;
}

/** The focused id without triggering an apply (applyDomainShutdown's
 * re-sync must keep the current focus). */
function focusedDomainIdRef(): string | null {
  return focusedDomainId;
}
let sessionResetBound = false;

function bindSessionReset(): void {
  if (sessionResetBound) return;
  sessionResetBound = true;
  const bus = TypedEventBus.getInstance();
  const reset = (): void => {
    sideTasksDone.clear();
  };
  bus.on('user:login', reset);
  bus.on('user:logout', reset);
}

/** Transitive dependency closure of a domain (including itself). */
function focusClosure(id: string): Set<string> {
  const out = new Set<string>();
  const visit = (cur: string): void => {
    if (out.has(cur)) return;
    out.add(cur);
    for (const dep of FOCUS_DOMAIN_REQUIRES[cur] ?? []) visit(dep);
  };
  visit(id);
  return out;
}

/**
 * The ONE focus machinery driver. Called by the stage on focus enter
 * (domain id), object switch (next domain id) and focus leave (null).
 * Service domains start/stop via the module APIs; addon runtimes
 * load/unload via the on-demand pair — flags untouched. Settles when
 * every ADDON/SERVICE load completed, so the surface mounts with its
 * machinery live. The one-shot side tasks (data prefetches) run
 * DETACHED — callers that need them settled (tests asserting the
 * prefetches) await the returned promise.
 */
export interface FocusMachineryApply {
  /** Detached one-shot side-task batch (resolves immediately when empty). */
  sideTasks: Promise<void>;
}

export async function applyFocusMachinery(
  nextFocused: string | null
): Promise<FocusMachineryApply> {
  bindSessionReset();
  // Capture BEFORE the reassignment: the prev-addons delta must be
  // computed under the focus the prev state was applied WITH — using the
  // new focus here made focus-leave see "no focus before" and skip the
  // content-infra unload (they never unloaded once loaded).
  const prevFocus = focusedDomainId;
  focusedDomainId = nextFocused;
  TypedEventBus.getInstance().emit('focus:domain-focused', {
    id: nextFocused,
  });

  // Desired state: the focus closure UNION the diode-base trio UNION the
  // visibility-entitled addon domains. The trio (notifications, messages,
  // bookmarks) drives the unread diodes on the SV and in every FV
  // sidebar — its machinery runs while the object is VISIBLE (not
  // hidden), regardless of focus (user contract 2026-11-30: diode ⟺
  // object loaded; hidden = silent). Same visibility entitlement for the
  // BASE_VISIBLE_ADDON_DOMAINS schedulers. Everything else exists only
  // inside the focus closure.
  const hidden = new Set(loadHiddenObjectIds());
  const desiredDomains = new Set<string>(
    nextFocused ? focusClosure(nextFocused) : []
  );
  for (const id of BASE_DIODE_DOMAINS) {
    if (!hidden.has(id)) desiredDomains.add(id);
  }
  for (const id of BASE_VISIBLE_ADDON_DOMAINS) {
    if (!hidden.has(id)) desiredDomains.add(id);
  }

  // Delta against the last applied state — idempotent across focus
  // switches AND hidden-set changes (applyDomainShutdown re-syncs).
  const prevDomains = appliedDomains ?? new Set<string>();
  const isFirstApply = appliedDomains === null;
  appliedDomains = desiredDomains;

  // Addon runtimes: delta of the desired domains (+ content infra,
  // which rides any focus at all) (+ visible sidebar widgets, which stay
  // active at boot — user decision 2026-11-30).
  const widgetAddons = await visibleWidgetAddonIds();
  const addonIdOf = (id: string): string | undefined =>
    DOMAIN_ADDONS[id]?.addonId;
  const addonIdsFor = (
    domains: Set<string>,
    anyFocus: boolean
  ): Set<string> => {
    const ids = new Set<string>();
    for (const id of domains) {
      const addonId = addonIdOf(id);
      if (addonId) ids.add(addonId);
    }
    if (anyFocus) {
      for (const infraId of CONTENT_INFRA_ADDONS) {
        const addonId = DOMAIN_ADDONS[infraId]?.addonId ?? infraId;
        ids.add(addonId);
      }
    }
    for (const addonId of widgetAddons) {
      ids.add(DOMAIN_ADDONS[addonId]?.addonId ?? addonId);
    }
    return ids;
  };
  const prevAddons = addonIdsFor(prevDomains, !isFirstApply && !!prevFocus);
  const nextAddons = addonIdsFor(desiredDomains, !!nextFocused);

  const loads: Promise<void>[] = [];
  const { AddonLoader } = await import('../addons/AddonLoader');
  const loader = AddonLoader.getInstance();
  for (const [id, addon] of Object.entries(DOMAIN_ADDONS)) {
    const was = prevAddons.has(addon.addonId);
    const now = nextAddons.has(addon.addonId);
    if (was === now) continue;
    if (now) loads.push(loader.ensureLoaded(addon.addonId));
    else void loader.deactivateOnDemand(addon.addonId);
    diagLog('system', now ? 'focus_machinery_start' : 'focus_machinery_stop', {
      domain: id,
      addon: addon.addonId,
      focus: nextFocused,
    });
  }

  // Service domains (messages/notifications): start/stop on the desired
  // delta (trio-visible counts too, not only the closure).
  for (const [id, moduleId] of Object.entries(SERVICE_DOMAINS)) {
    const was = prevDomains.has(id);
    const now = desiredDomains.has(id);
    if (was === now) continue;
    applyServiceState(id, moduleId, now);
    if (id === 'messages' && !now) {
      void import('../services/dm/DMToastNotifier').then(m =>
        m.DMToastNotifier.reset()
      );
    }
  }

  // One-shot side tasks for everything in the desired state. They are
  // data prefetches (follow list, petnames, mutes, …) — the focus-enter
  // must not pay their relay latency: surfaces render from cache and
  // stream the rest in (one relay answering is enough to show notes;
  // the rest arrives and re-sorts chronologically). So they START here
  // (the ledger is marked synchronously) but run DETACHED — only the
  // addon/service loads block the caller.
  const tasks: Promise<void>[] = [];
  for (const id of desiredDomains) {
    const list = FOCUS_SIDE_TASKS[id] ?? [];
    list.forEach((task, i) => {
      const key = `${id}#${i}`;
      if (sideTasksDone.has(key)) return;
      sideTasksDone.add(key);
      tasks.push(task().catch(() => {}));
    });
  }

  await Promise.all(loads);
  // Each task already swallows its own rejection — the batch cannot
  // reject; hand it to callers that need the prefetches settled.
  return { sideTasks: Promise.all(tasks).then(() => {}) };
}

/**
 * Re-arm the CURRENT focus after a session boundary (logout destroyed
 * every runtime; login re- establishes the account). Re-runs the driver
 * for the still-focused domain: everything in its closure starts fresh,
 * one-shot side tasks re-run (new pubkey → new lists).
 */
export async function reapplyFocusMachinery(): Promise<FocusMachineryApply> {
  appliedDomains = null;
  return applyFocusMachinery(focusedDomainId);
}

/**
 * The one-time v1 → v2 migration: the addon flags ARE the v1 user's
 * decisions, so they map into the hidden set — an explicit v1 OFF lands
 * the circle in the hidden drawer, an explicit ON (or a never-touched
 * flag: v2's initial state is "every circle visible and running") stays
 * a visible circle. Core objects have no v1 switch and are not mapped.
 * Marker-guarded: runs exactly once per account, on the first v2 boot —
 * from then on the hidden set is the single source of truth.
 */
export function migrateV1AddonsToHiddenStore(): void {
  const per = PerAccountLocalStorage.getInstance();
  if (per.get<boolean>(StorageKeys.FOCUS_UI_ADDON_MIGRATION_DONE, false)) {
    return;
  }
  const hidden = loadHiddenObjectIds();
  for (const [id, addon] of Object.entries(DOMAIN_ADDONS)) {
    // Raw value, typed loose on purpose: most flags are booleans, but
    // faces stores the recognition WINDOW (number). Only an EXPLICIT
    // v1 OFF hides a circle — a number (any window) and null both stay
    // visible (never-decided → v2's "every circle visible and running").
    const v1Decision = per.get<boolean | number | null>(addon.storageKey, null);
    if (v1Decision === false && !hidden.includes(id)) hidden.push(id);
  }
  saveHiddenObjectIds(hidden);
  per.set(StorageKeys.FOCUS_UI_ADDON_MIGRATION_DONE, true);
  diagLog('system', 'focus_ui_addon_migration', { hidden });
}
