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
 * go OFF (runtime destroyed via <id>:addon-toggle), newly unhidden ones
 * go ON (fresh lazy load).
 */
export function applyDomainShutdown(
  previousHidden: readonly string[],
  nextHidden: readonly string[]
): void {
  const newlyHidden = nextHidden.filter(id => !previousHidden.includes(id));
  const newlyShown = previousHidden.filter(id => !nextHidden.includes(id));
  for (const [id, newly] of [
    ...newlyHidden.map(id => [id, false] as const),
    ...newlyShown.map(id => [id, true] as const),
  ]) {
    const addon = DOMAIN_ADDONS[id];
    if (!addon) {
      const moduleId = SERVICE_DOMAINS[id];
      if (!moduleId) continue;
      applyServiceState(id, moduleId, newly);
      continue;
    }
    applyAddonState(addon, newly);
  }
}

/**
 * Boot-time alignment (v2): the persisted hidden set is the single
 * source of truth — every addon flag that drifted from it is corrected
 * (the machinery must be ON for every visible circle, OFF for every
 * hidden one). This is what makes a FRESH profile work at all: v2
 * initially shows every circle, so every master flag goes ON — without
 * the reconcile, a fresh profile shows objects whose machinery never
 * started ("Enable Bookmarks in Settings." on the SV). The stage calls
 * it right after loading the hidden set; delta-free domains are
 * untouched (no event, no write).
 */
export function reconcileDomainShutdown(hidden: readonly string[]): void {
  for (const [id, addon] of Object.entries(DOMAIN_ADDONS)) {
    const desired = !hidden.includes(id);
    if (addon.isEnabled() === desired) continue;
    applyAddonState(addon, desired);
  }
  // Service domains: a hidden messages/notifications object must not run
  // its live machinery (the DM opt-out survives reloads). A visible one
  // is left alone — its login-time start behavior is unchanged.
  for (const [id, moduleId] of Object.entries(SERVICE_DOMAINS)) {
    if (hidden.includes(id)) applyServiceState(id, moduleId, false);
  }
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
