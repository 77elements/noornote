/**
 * registerCoreAddons — wires all bundled addons into the AddonLoader.
 *
 * Called once from App.ts during initialization, BEFORE AddonLoader.bootstrap().
 * Registration is cheap: it stores a `load:` factory (a dynamic `import()`
 * closure) and subscribes to the `<id>:addon-toggle` event. The heavy addon
 * module is not loaded until the flag is verified ON.
 *
 * Bookmarks and Tribes are intentionally NOT registered here. They remain
 * UI-gated through the existing flag-import pattern to avoid touching the
 * lists sync architecture (see docs/todos/addons-true-lazy-loading.md).
 */

import { AddonLoader } from './AddonLoader';
import { isWalletBalanceEnabled } from './wallet-balance/index';
import { isBtcPriceEnabled } from './btc-price/index';
import { isTrendingEnabled } from './trending/index';
import { isProfileRecognitionEnabled } from './profile-recognition/index';
import {
  isLiveStreamsEnabled,
  isLiveStreamsSidebarWidget,
  hasLiveStreamsBackgroundPin,
} from './live-streams/index';
import { isHashtagSubscriptionsEnabled } from './hashtag-subscriptions/index';
import {
  isContentWordFilterEnabled,
  isWordFilterAutoLoaded,
} from './content-word-filter/index';
import { isCustomEmojisEnabled } from './custom-emojis/index';
import { isMarketplaceEnabled } from './marketplace/index';
import { isFollowPacksEnabled } from './follow-packs/index';
import { isFollowerNotificationEnabled } from './follower-notification/index';
import { isFeedbackBoardEnabled } from './feedback-board/index';
import { isScheduledPostsEnabled } from './scheduled-posts/index';
import { isBadgesEnabled } from './badges/index';
import {
  isNoteTakingEnabled,
  isNoteTakingAutoLoaded,
} from './note-taking/index';
import { isBulkDeleteEnabled } from './bulk-delete/index';
import {
  isNostrMajlisEnabled,
  isNostrMajlisAutoLoaded,
} from './nostr-majlis/index';
import { isGroupChatsEnabled, isArmadaEnabled } from './group-chats/index';
import { isAnalyticsEnabled } from './analytics/index';
import { isCalendarEnabled } from './calendar/index';

export function registerCoreAddons(): void {
  const loader = AddonLoader.getInstance();

  loader.register({
    id: 'wallet-balance',
    isEnabled: isWalletBalanceEnabled,
    load: () => import('./wallet-balance/runtime').then(m => m.default),
  });

  loader.register({
    id: 'btc-price',
    isEnabled: isBtcPriceEnabled,
    load: () => import('./btc-price/runtime').then(m => m.default),
  });

  loader.register({
    id: 'trending',
    isEnabled: isTrendingEnabled,
    // Widget-backed, no background jobs: on-demand in the focus machinery,
    // widget-gated at boot (BOOT_WIDGET_ADDON_IDS — the widget ensure-load
    // is the always-on reason). The view + widget fetch TTL-cached.
    load: () => import('./trending/runtime').then(m => m.default),
  });

  loader.register({
    id: 'profile-recognition',
    isEnabled: isProfileRecognitionEnabled,
    load: () => import('./profile-recognition/runtime').then(m => m.default),
  });

  loader.register({
    id: 'live-streams',
    isEnabled: isLiveStreamsEnabled,
    // The runtime loads at login only while an always-on reason is active
    // (sidebar widget shown, background stream pinned). The TV renders
    // embedded players via dynamic import, which does not need the runtime.
    bootLoad: () =>
      isLiveStreamsSidebarWidget() || hasLiveStreamsBackgroundPin(),
    load: () => import('./live-streams/runtime').then(m => m.default),
  });

  loader.register({
    id: 'hashtag-subscriptions',
    isEnabled: isHashtagSubscriptionsEnabled,
    load: () => import('./hashtag-subscriptions/runtime').then(m => m.default),
  });

  loader.register({
    id: 'follower-notification',
    isEnabled: isFollowerNotificationEnabled,
    // Always-on whenever user-enabled — ON means the follower scan keeps
    // running while the object is closed (the switch is the preference).
    bootLoad: () => isFollowerNotificationEnabled(),
    load: () => import('./follower-notification/runtime').then(m => m.default),
  });

  loader.register({
    id: 'feedback-board',
    isEnabled: isFeedbackBoardEnabled,
    // Visibility-entitled (BASE_VISIBLE_ADDON_DOMAINS): the watcher polls
    // the public board while the object is VISIBLE — notifications must
    // arrive with the board closed. The board view itself stays on-demand.
    load: () => import('./feedback-board/runtime').then(m => m.default),
  });

  // Note: registry id is 'wordfilter' (matches ADDON_REGISTRY and App.ts route)
  loader.register({
    id: 'wordfilter',
    isEnabled: isContentWordFilterEnabled,
    // Boot-load only with at least one word configured — that is the
    // addon's always-on reason (the filter must keep suppressing feed
    // posts). Without words it is pure on-demand (the FV object).
    bootLoad: () => isWordFilterAutoLoaded(),
    load: () => import('./content-word-filter/runtime').then(m => m.default),
  });

  loader.register({
    id: 'custom-emojis',
    isEnabled: isCustomEmojisEnabled,
    load: () => import('./custom-emojis/runtime').then(m => m.default),
  });

  loader.register({
    id: 'marketplace',
    isEnabled: isMarketplaceEnabled,
    load: () => import('./marketplace/runtime').then(m => m.default),
  });

  loader.register({
    id: 'follow-packs',
    isEnabled: isFollowPacksEnabled,
    load: () => import('./follow-packs/runtime').then(m => m.default),
  });

  loader.register({
    id: 'scheduled-posts',
    isEnabled: isScheduledPostsEnabled,
    load: () => import('./scheduled-posts/runtime').then(m => m.default),
  });

  loader.register({
    id: 'badges',
    isEnabled: isBadgesEnabled,
    // Pure on-demand — the runtime has no background jobs, and the core
    // consumers (profile badges, notification items) import BadgeService
    // directly.
    load: () => import('./badges/runtime').then(m => m.default),
  });

  loader.register({
    id: 'note-taking',
    isEnabled: isNoteTakingEnabled,
    // Always-on while a note's reminder still lies in the future — the
    // reminder scheduler must stay alive to fire it (isNoteTakingAutoLoaded;
    // a past due time self-expires the reason). Otherwise pure on-demand.
    bootLoad: () => isNoteTakingAutoLoaded(),
    load: () => import('./note-taking/runtime').then(m => m.default),
  });

  loader.register({
    id: 'bulk-delete',
    isEnabled: isBulkDeleteEnabled,
    // Pure on-demand: a tool has no always-on reason, and entering the
    // object IS enabling (no switch).
    load: () => import('./bulk-delete/runtime').then(m => m.default),
  });

  loader.register({
    id: 'nostr-majlis',
    isEnabled: isNostrMajlisEnabled,
    // On-demand in the Focus UI: loaded only when the object is entered
    // (or a widget is active — the always-on reasons, see
    // isNostrMajlisAutoLoaded). The v2 object releases it on leave.
    bootLoad: () => isNostrMajlisAutoLoaded(),
    load: () => import('./nostr-majlis/runtime').then(m => m.default),
  });

  loader.register({
    id: 'group-chats',
    isEnabled: isGroupChatsEnabled,
    // Always-on whenever Nostrord or Armada is user-enabled — ON means the
    // community polling keeps running while the object is closed.
    bootLoad: () => isGroupChatsEnabled() || isArmadaEnabled(),
    load: () => import('./group-chats/runtime').then(m => m.default),
  });

  loader.register({
    id: 'analytics',
    isEnabled: isAnalyticsEnabled,
    // Pure on-demand: analytics is visit-driven (relay sweeps only run
    // while the user looks at the page — by design), and entering the
    // object IS enabling (no switch).
    load: () => import('./analytics/runtime').then(m => m.default),
  });

  loader.register({
    id: 'calendar',
    isEnabled: isCalendarEnabled,
    load: () => import('./calendar/runtime').then(m => m.default),
  });

  // Out of scope (list-adjacent, deferred — separate decision):
  //   list-settings, extended-follows, bookmarks, tribes
}
