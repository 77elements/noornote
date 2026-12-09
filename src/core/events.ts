import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { RelayHealthMetrics } from '../services/RelayHealthMonitor';
import type { RelayInfo } from '../services/RelayConfig';
import type { NotificationEvent } from '../services/orchestration/NotificationsOrchestrator';
import type { ArticleNotification } from '../services/ArticleNotificationService';
import type { DMMessage } from '../services/dm/DMStore';
import type { PersonalEmoji } from '../addons/custom-emojis/EmojiService';
import type { UploadStatus } from '../services/media/compression-types';

// Event-name constant for the media-upload status bus event (typed below as
// 'media-upload:status'). Lives here in neutral core/ so both MediaUploadService
// (emitter, services/) and UploadProgressOverlay (listener, components/) can import
// it without a services→components layer inversion.
export const UPLOAD_STATUS_EVENT = 'media-upload:status' as const;

// ── Auth / User ──────────────────────────────────────────────

export interface UserLoginPayload {
  npub: string;
  pubkey: string;
}

// ── DMs ──────────────────────────────────────────────────────

export interface DMNewMessagePayload {
  message: DMMessage;
  conversationWith: string;
  /**
   * Whether DMStore.saveMessage actually counted this message as unread
   * (read-anchor check passed). False = re-ingested already-read history
   * (relay replay / post-eviction backlog) — consumers must not present it
   * as a new unread arrival. Optional because older emit sites predate it;
   * treat undefined as "unknown, assume unread" for compatibility.
   */
  wasUnread?: boolean;
}

export interface DMFetchProgressPayload {
  current: number;
  total: number;
}

// ── Notifications ────────────────────────────────────────────

export interface NotificationsNewPayload {
  notification: NotificationEvent;
}

// ── Notes / Content ──────────────────────────────────────────

export interface NoteDeletedPayload {
  eventId: string;
}

/**
 * Fired by NoteService.registerNote() whenever ANY note enters the LRU cache —
 * whether from a feed subscription, an orchestrator fetch, or a one-off lookup.
 * Subscribers (e.g. QuotedNoteRenderer's failed-quote recovery) use this to
 * re-render when a previously-missing note finally arrives via any path,
 * instead of freezing on a "Note not found" box.
 */
export interface NoteCachedPayload {
  eventId: string;
}

export interface ZapAddedPayload {
  noteId: string;
}

/**
 * Own interaction events (kind 7/6/16) removed via NIP-09 by the user
 * (un-like / un-repost). Emitted after the deletion request is out and the
 * stats cache was updated — consumers (e.g. SNV likes list) re-render from
 * the cache so the emoji disappears without waiting for a relay round-trip.
 */
export interface ReactionsRemovedPayload {
  noteId: string;
  /** Deleted interaction event ids (kind 7 for likes, 6/16 for reposts). */
  eventIds: string[];
}

/**
 * Own top-level interaction published (kind 7 like on the note itself — not a
 * reaction-on-reaction). Emitted by ReactionService after the stats cache was
 * optimistically updated with the signed event — consumers (e.g. SNV likes
 * list) re-render from the cache so the pill count updates without waiting
 * for the relay echo.
 */
export interface ReactionsAddedPayload {
  noteId: string;
  /** The published interaction event id(s) (kind 7 for likes). */
  eventIds: string[];
}

/**
 * Zap payment lifecycle (wallet-side success criterion: "the sats left the
 * wallet"). Emitted by ZapService; consumed by the SNV zaps list (unified
 * renderer) and the ISL count — one bus, synchronized.
 */
export interface ZapLifecyclePayload {
  noteId: string;
  /** bolt11 invoice — the stable link between payment and UI state */
  invoice: string;
  amount: number;
}

import type { PollResults } from '../services/orchestration/PollOrchestrator';

export interface PollVotedPayload {
  pollEventId: string;
  results: PollResults;
}

// ── Relay ────────────────────────────────────────────────────

export interface RelayConnectedPayload {
  url: string;
  latency?: number;
}

export interface RelayErrorPayload {
  url: string;
}

export interface RelayHealthUpdatedPayload {
  url: string;
  metrics: RelayHealthMetrics;
}

// ── Profile ──────────────────────────────────────────────────

export interface ProfileUpdatedPayload {
  pubkey: string;
}

export interface ProfileMountsChangedPayload {
  mounts: string[];
}

// ── Layout / Settings ────────────────────────────────────────

/** Data Saver EFFECTIVE state flipped — payload: { enabled }. Fired by the
 *  switch toggle AND by breakpoint tier crossings (the tier gate in
 *  DataSaverService vetoes the stored flag above the phone tier). Consumers
 *  re-apply: media placeholder ↔ media swap, poll/refresh timers. */
export interface DataSaverChangedPayload {
  enabled: boolean;
}

/** Breakpoint tier crossing (the html::after sentinel truth): fired on
 * EVERY screen-size tier change — even when the effective layout mode
 * stayed the same. Components that render mobile/desktop DOM variants
 * re-evaluate here (a platform-static decision must never survive a
 * breakpoint crossing). */
export interface ScreenSizeChangedPayload {
  screenSize: 'phone' | 'tablet' | 'desktop';
  previousScreenSize: 'phone' | 'tablet' | 'desktop';
}

export interface FontSizeChangedPayload {
  scale: string;
}

export interface ConnectivityStatusPayload {
  online: boolean;
}

// ── Search ───────────────────────────────────────────────────

export interface SearchStartPayload {
  query: string;
  /** True = search ONLY local caches (no relay/Primal request — private). */
  localOnly?: boolean;
}

export interface HashtagSearchStartPayload {
  hashtag: string;
}

export interface ProfileSearchCompletePayload {
  query: string;
  results: NostrEvent[];
  meta: string;
}

// ── Lists ────────────────────────────────────────────────────

export interface ListOpenPayload {
  listType: string;
  pubkey?: string;
}

export interface ListSyncModeChangedPayload {
  mode: string;
}

export interface MuteThreadUpdatedPayload {
  eventId: string;
}

// ── Mutual Changes ───────────────────────────────────────────

export interface MutualChangesDetectedPayload {
  unfollowCount: number;
  newMutualCount: number;
}

export interface MutualNotificationNewPayload {
  event: NostrEvent;
  type: 'mutual_unfollow' | 'mutual_new';
}

// ── Follower Changes ─────────────────────────────────────────

export interface FollowerChangesDetectedPayload {
  newFollowerCount: number;
}

export interface FollowerNotificationNewPayload {
  event: NostrEvent;
  type: 'follower_new';
}

// ── Community Dhikr (nostr-majlis) ────────────────────────────

export interface DhikrNotificationNewPayload {
  event: NostrEvent;
  type: 'dhikr_round' | 'dhikr_commit' | 'dhikr_complete';
}

// ── Nostrord (NIP-29 group activity) ─────────────────────────

export interface NostrordNotificationNewPayload {
  event: NostrEvent;
  groupName: string;
  /** True when the fresh activity was authored solely by the logged-in user (own-post heads-up). */
  mine?: boolean;
  /** Bare host of the group's relay (e.g. "groups.0xchat.com") for the Nostrord web-client link. */
  groupRelay?: string;
  /** True when the window contained a p tag on the user or a reply to one of their posts. */
  mention?: boolean;
  /** How many mention/reply events the window contained (for count phrasing). */
  mentionCount?: number;
}

// ── Feedback Board ─────────────────────────────────────────────

export interface FeedbackNotificationNewPayload {
  /** Synthetic carrier event (nostrord pattern — no real author, anonymous
   * by design; the ticket title travels in meta). */
  event: NostrEvent;
  /** What happened on the board — drives the notification phrasing. */
  kind: 'ticket' | 'comment' | 'status' | 'archive';
  /** Ticket title (from the card's title tag). */
  title: string;
  /** Comment text head (comments only) for the notification body. */
  snippet?: string;
  /** New status (status changes only). */
  status?: string;
}

// ── Armada (Concord encrypted-community activity) ────────────

export interface ArmadaNotificationNewPayload {
  event: NostrEvent;
  groupName: string;
  /** True when the fresh activity was authored solely by the logged-in user. */
  mine?: boolean;
  /**
   * armada.buzz community URL (`/c/<communityId>/<channelId>/…`) for the
   * notification click-through. Opens the group directly in Armada — the
   * invite link only works while the invite is still live, so it is NOT
   * used for deep links.
   */
  communityUrl?: string;
  /** How many fresh gift wraps were observed in this poll window. */
  count?: number;
}

// ── Hashtag ──────────────────────────────────────────────────

export interface HashtagSubscriptionUpdatedPayload {
  hashtag: string;
  subscribed?: boolean;
  includeWithoutHash?: boolean;
}

export interface HashtagNewPostsPayload {
  hashtag: string;
  count: number;
  latestEvent: NostrEvent;
}

// ── Emojis ───────────────────────────────────────────────────

export interface EmojisUpdatedPayload {
  emojis: PersonalEmoji[];
}

// ── Article Notifications ────────────────────────────────────

export interface ArticleNotificationUpdatedPayload {
  pubkey: string;
  subscribed: boolean;
}

// ── Marketplace ──────────────────────────────────────────────

// ── Addon Toggle (shared shape) ──────────────────────────────

export interface AddonTogglePayload {
  enabled: boolean;
}

export interface CalendarSystemChangedPayload {
  system: string;
}

export interface LanguageChangedPayload {
  locale: string;
}

export interface PostTruncationChangedPayload {
  enabled: boolean;
}

export interface SccExcerptLimitChangedPayload {
  limit: number;
}

export interface ArticleFoafDegreeChangedPayload {
  /** Which surface the changed setting applies to. */
  variant: 'main' | 'scc';
  /** New FOAF degree (1, 2, or 3). */
  degree: number;
}

export interface HideSelfRepostsChangedPayload {
  hidden: boolean;
}

export interface HideHighlightsChangedPayload {
  hidden: boolean;
}

export interface BackBarChangedPayload {
  enabled: boolean;
}

export interface PublishFailedAllPayload {
  event: NostrEvent;
  /** The relay set the publish originally targeted. */
  relays: string[];
}

export interface PublishQueueDrainedPayload {
  delivered: number;
  stillPending: number;
}

// ═════════════════════════════════════════════════════════════
//  Central Event Registry — ALL EventBus events in one place.
//  New events MUST be added here. build-validate enforces this.
// ═════════════════════════════════════════════════════════════

/** One published relay list (kind + its relays + event timestamp). */
export interface RelayListSnapshot {
  relays: RelayInfo[];
  timestamp: number;
}

/**
 * A published relay list (NIP-65 kind 10002 / NIP-17 kind 10050) is
 * newer than the local one AND differs in content — the user decides
 * (adopt / keep / merge); no silent overwrite ever.
 */
export interface RelayConsentPayload {
  relayList?: RelayListSnapshot;
  inboxList?: RelayListSnapshot;
}

/**
 * One suggested relay of the Relay-Redundancy Guard (docs/todos/
 * relay-redundancy-guard.md). roles = which deficient sets this relay
 * would fill (write and/or DM inbox).
 * kind 'promote' = an ALREADY-CONFIGURED relay gains the roles (the
 * preferred suggestion — the user chose that relay, no new dependency);
 * kind 'add' = a new relay from the curated top list.
 */
export interface RelayRedundancySuggestion {
  url: string;
  name?: string;
  /** Roles the apply will set. write/inbox = the guarded gap; read is
   *  ALWAYS included by default (user decision 2026-12-07: a suggested
   *  relay must also be usable as a read source), unless the target
   *  relay already has it (promote path omits it then). */
  roles: Array<'read' | 'write' | 'inbox'>;
  kind: 'add' | 'promote';
  /** For promote: the relay's types before the change. */
  currentTypes?: string[];
}

/**
 * Payload of 'relays:redundancy-issue': the Relay-Redundancy Guard found
 * a state where core functionality (publish persistence and/or DM
 * reachability) depends on fewer than 2 relays. Read side is
 * intentionally NOT guarded (aggregator coverage — see the plan, §2.3).
 */
export interface RelayRedundancyPayload {
  writeIssue: boolean;
  inboxIssue: boolean;
  configWriteCount: number;
  /** Configured inbox relays — drives the modal text when the last
   *  seen 10050 is unknown (config-only inbox issue). */
  configInboxCount: number;
  publishedWriteCount: number;
  publishedInboxCount: number;
  suggestions: RelayRedundancySuggestion[];
  /** True when this payload follows a failed apply — the modal shows
   *  a failure note and the failed candidates are excluded below. */
  retryAfterFailure?: boolean;
  /** True when the local set already meets the minimum and ONLY the
   *  published copy is thin (config ≥ MIN, published < MIN): the fix is
   *  republishing the unchanged local lists, not adding relays. The
   *  modal offers Republish instead of the "no suggestion" dead end
   *  (2026-12-09 user report). */
  republishOnly?: boolean;
}

export interface RelayReachabilityAddPayload {
  kind: 'add';
  /** Reachable write/inbox counts at check time (live-decline baseline). */
  reachableWriteCount: number;
  reachableInboxCount: number;
  /** Reachable pool relays covering the deficit (0 reachable → 2). */
  suggestions: RelayRedundancySuggestion[];
  /** Configured relays that did NOT answer this probe, with their
   *  guarded roles (write/inbox) — the modal names them instead of the
   *  vague "one of your relays" (2026-12-09 user report). */
  unreachable: Array<{ url: string; roles: string[] }>;
}

export interface RelayReachabilityReplacePayload {
  kind: 'replace';
  /** Relay unreachable for ≥ 7 consecutive verified days. */
  url: string;
  days: number;
  /** The dead relay's guarded roles the replacement must cover. */
  roles: string[];
  /** Reachable pool relay covering those roles. */
  suggestion: RelayRedundancySuggestion;
}

export type RelayReachabilityPayload =
  | RelayReachabilityAddPayload
  | RelayReachabilityReplacePayload;

export interface AppEvents {
  // ── Auth ───────────────────────────────────
  'user:login': UserLoginPayload;
  'user:logout': void;

  // ── Follow / Mute / Bookmark / Tribe ───────
  'follow:updated': void;
  'mute:updated': void;
  'mute:thread:updated': MuteThreadUpdatedPayload;
  // Soft mute = notification-only suppression (does NOT hide posts).
  // Emitted on every local mutation; listeners: NotificationsOrchestrator
  // (re-filters notification cache), ProfileView (refreshes button label).
  'soft-mute:updated': void;
  // Sus-spam registry changed (classify result, "Not spam", expiry prune,
  // relay sync). Listeners: NotificationsOrchestrator (refresh sus set +
  // sus tab count), NotificationsView (tab label count).
  'sus-spam:changed': void;
  'bookmark:updated': void;
  'bookmark:order-changed': void;
  /** A bookmark's read-state changed. id = single card marked read (click);
   *  all = bulk "mark as read" or reset; neither = NIP-78 sync merge. */
  'bookmark:read': { id?: string; all?: boolean };
  'tribe:updated': void;
  'list:open': ListOpenPayload;
  'list-sync-mode:changed': ListSyncModeChangedPayload;
  /** The /lists overview tile grid is mounted and in the DOM. Emitted from
   *  ListsOverviewView.resume() — AFTER router:view-changed, which fires
   *  before the async view factory appends the fresh tiles. Consumers that
   *  paint into the overview (ListsCountManager's bookmark unread diode)
   *  must re-sync on this event, not on router:view-changed. */
  'lists:overview-mounted': void;

  // ── Notifications ──────────────────────────
  'notifications:badge-update': void;
  'notifications:new': NotificationsNewPayload;
  'notifications:filtered': void;
  'notifications:priorities-changed': void;
  'article-notification:new': ArticleNotification;
  'article-notification:updated': ArticleNotificationUpdatedPayload;

  // ── DMs ────────────────────────────────────
  'dm:badge-update': void;
  'dm:new-message': DMNewMessagePayload;
  'dm:fetch-progress': DMFetchProgressPayload;
  'dm:fetch-complete': void;
  'dm:unsupported': void;
  'dm:read': { partnerPubkey: string };
  'dm:all-read': void;
  /** One or more messages in a conversation expired and were locally deleted. */
  'dm:messages-expired': { partnerPubkey: string; count: number };
  /** Per-conversation disappearing setting changed (off / 7d / 30d / 1y / undecided). */
  'dm:disappearing-changed': {
    partnerPubkey: string;
    seconds: number | undefined;
  };
  /** Incoming message carried an `expiration` tag while our setting was still undecided. */
  'dm:disappearing-request': { partnerPubkey: string };

  // ── Notes / Content ────────────────────────
  'note:deleted': NoteDeletedPayload;
  'note:cached': NoteCachedPayload;
  'reply:created': NostrEvent;
  'poll:voted': PollVotedPayload;

  // ── Publish queue (offline retry) ──────────
  /** A signed event failed on ALL target relays — PublishQueueService persists it. */
  'publish:failed-all': PublishFailedAllPayload;
  /** Previously-queued events were delivered on a retry pass. */
  'publish:queue-drained': PublishQueueDrainedPayload;

  // ── Zaps ───────────────────────────────────
  'zap:added': ZapAddedPayload;
  'zap:pending': ZapLifecyclePayload;
  'zap:succeeded': ZapLifecyclePayload;
  'zap:failed': ZapLifecyclePayload;
  /** Payment settled and the success toast is up — sound-events layer 6
   * (docs/todos/sound-events.md): the thunder plays in sync with the
   * "%s sats zapped" toast, not with the internal payment state. Fired
   * for every successful zap, with or without noteId (unlike
   * zap:succeeded, which the lifecycle tracking skips). */
  'zap:paid': { amount: number };
  'zapstats:loaded': void;

  // ── Reactions ──────────────────────────────
  'reactions:added': ReactionsAddedPayload;
  'reactions:removed': ReactionsRemovedPayload;

  // ── Profile ────────────────────────────────
  'profile:updated': ProfileUpdatedPayload;
  'profileMounts:changed': ProfileMountsChangedPayload;
  'pin:updated': { pubkey: string };
  /** Private petname notes (NIP-78) changed locally: the feature toggle
   *  flipped or a note was set/cleared (local mutation or relay sync).
   *  Listeners re-evaluate the note icon / avatar ring visibility. */
  'petname-notes:changed': void;

  // ── Relay ──────────────────────────────────
  'relay:connected': RelayConnectedPayload;
  'relay:error': RelayErrorPayload;
  'relay:health:updated': RelayHealthUpdatedPayload;
  'relays:loaded': void;
  'relays:updated': void;

  // ── Relay-List-Consent ──────────────────────
  'relays:consent-required': RelayConsentPayload;

  // ── Relay-Redundancy-Guard (Rißleinen) ─────
  /** One RelayConfig sync pass finished (login settle / 30-min / manual) —
   *  the moment the Guard's picture of config + remote state is freshest. */
  'relays:sync-settled': void;
  /** Guard found a <2-relay dependency for write or DM-inbox reachability. */
  'relays:redundancy-issue': RelayRedundancyPayload;
  /** Guard live check found reachable set < 2 ('add') or a relay dead
   *  for 7 consecutive verified days ('replace'). */
  'relays:reachability-issue': RelayReachabilityPayload;

  // ── Connectivity ───────────────────────────
  'connectivity:status': ConnectivityStatusPayload;
  'connectivity:prolonged-offline': void;

  // ── Layout / Settings ──────────────────────
  /** Breakpoint tier crossing (phone <768 | tablet <1024 | desktop) — fired on EVERY tier change, see ScreenSizeChangedPayload. */
  'layout:screen-size': ScreenSizeChangedPayload;
  'font-size:changed': FontSizeChangedPayload;
  'settings:calendar-system-changed': CalendarSystemChangedPayload;
  'settings:language-changed': LanguageChangedPayload;
  'settings:post-truncation-changed': PostTruncationChangedPayload;
  'settings:scc-excerpt-limit-changed': SccExcerptLimitChangedPayload;
  'settings:article-foaf-degree-changed': ArticleFoafDegreeChangedPayload;
  'settings:hide-self-reposts-changed': HideSelfRepostsChangedPayload;
  'settings:hide-highlights-changed': HideHighlightsChangedPayload;
  /** Show-reactions setting flipped (global switch or per-user PV checkbox) — payload: { shown: boolean; pubkey?: string }. */
  'settings:show-reactions-changed': { shown: boolean; pubkey?: string };
  /** Data Saver effective state flipped (switch toggle or tier crossing) — payload: { enabled } (effective, tier-gated). */
  'data-saver:changed': DataSaverChangedPayload;
  /** Classic-Menu switch flipped — payload: { classic: boolean }. */
  'settings:nav-mode-changed': { classic: boolean };
  /** A per-account localStorage write landed (PerAccountLocalStorage
   * set/remove) — sound-events layer 2 (docs/todos/sound-events.md).
   * Fired AFTER the write; the sound service rate-limits the tick. */
  'storage:written': { key: string };
  /** A one-shot relay fetch started (NostrTransport.trackFetchStart —
   * fetch/fetchWithMeta/fetchDirect/fetchDirectPaged) — sound-events
   * layer 3 (docs/todos/sound-events.md). Payload: the transport's
   * caller label ("FeedOrch", "ProfileView", …). The sound service
   * rate-limits the blip. */
  'relay:fetch': { caller: string };
  /** A relay publish started (NostrTransport.publish — the choke point
   * of publish/publishEverywhere/publishWithHints/publishToInbox) —
   * sound-events layer 4, passive publish tick (docs/todos/
   * sound-events.md). Payload: the event kind, so a later ACTIVE-sound
   * layer can suppress the passive tick for social actions (likes,
   * reposts, zaps). The sound service rate-limits the tick. */
  'relay:publish': { kind: number };
  /** Back-Bar switch flipped — payload: { enabled: boolean }. */
  'settings:back-bar-changed': BackBarChangedPayload;
  /** Focus-UI switch flipped — payload: { enabled: boolean }. */
  'settings:focus-ui-changed': { enabled: boolean };
  /** Hidden FS objects changed — payload: { hidden: string[] } (domain ids). */
  'focus:objects-hidden-changed': { hidden: string[] };
  /** A view asks for the GLOBAL settings panel in the ED-b (e.g. the
   *  wallet object's "Open Zap Settings" link) — optional in-panel
   *  scroll target (CSS selector, e.g. the NWC string field). */
  'focus:global-settings-open': { scrollTo?: string };
  /** A surface view finished (re)mounting its refresh controls (e.g. the
   * timeline's refresh pill / look-for-notes link after a rebuild). The
   * focus stage re-portals them into the FV header's tools row — the
   * MutationObserver path misses rebuilds, so this is the deterministic
   * ping. No payload: the stage syncs the ACTIVE surface's controls. */
  'focus:surface-controls-mounted': void;
  /** The focus machinery driver applied a new focus state (focus-scoped
   * machinery, 2026-11-30). id = the focused domain, null = back on the
   * SV (everything silent). Infrastructure that must ride relay ACTIVITY
   * (e.g. the relay-list resync schedule) arms on the first non-null. */
  'focus:domain-focused': { id: string | null };

  // ── Media Upload ────────────────────────────
  'media-upload:status': UploadStatus;

  // ── Timeline ───────────────────────────────
  'timeline:pull-refresh': void;

  // ── Search ─────────────────────────────────
  'globalSearch:start': SearchStartPayload;
  'hashtagSearch:start': HashtagSearchStartPayload;
  'profileSearch:complete': ProfileSearchCompletePayload;

  // ── Mutual Changes ─────────────────────────
  'mutual-changes:detected': MutualChangesDetectedPayload;
  'mutual-changes:seen': void;
  'mutual-notification:new': MutualNotificationNewPayload;

  // ── Follower Changes ───────────────────────
  'follower-changes:detected': FollowerChangesDetectedPayload;
  'follower-changes:seen': void;
  'follower-notification:new': FollowerNotificationNewPayload;
  'dhikr-notification:new': DhikrNotificationNewPayload;
  'nostrord-notification:new': NostrordNotificationNewPayload;
  'armada-notification:new': ArmadaNotificationNewPayload;
  'armada:addon-toggle': { enabled: boolean };

  // ── Feedback Board ─────────────────────────
  /** The board watcher classified fresh PUBLIC board activity as relevant
   * for the logged-in user (dev: new tickets/comments; ticket author:
   * replies/status on own tickets). Synthetic event, nostrord pattern. */
  'feedback-notification:new': FeedbackNotificationNewPayload;
  /** The board's unread state flipped (new relevant activity OR the board
   * was opened) — drives the SV object's diode. */
  'feedback-unread-changed': { unread: boolean };

  // ── Hashtag Subscriptions ──────────────────
  'hashtag-subscription:updated': HashtagSubscriptionUpdatedPayload;
  'hashtag:new-posts': HashtagNewPostsPayload;

  // ── Emojis ─────────────────────────────────
  'emojis:updated': EmojisUpdatedPayload;

  // ── Scheduled Posts ────────────────────────
  'scheduled-posts:changed': void;

  // ── Nostr-Majlis ───────────────────────────
  'nostr-majlis:settings-changed': void;
  'nostr-majlis:dhikr-changed': void;

  // ── Marketplace ────────────────────────────
  'marketplace:toggle': AddonTogglePayload;
  'marketplace:timeline-toggle': AddonTogglePayload;

  // ── Analytics Addon ────────────────────────
  /** A metric run has started (firstRun = initial full run). */
  'analytics:run-started': { firstRun: boolean };
  /** One collector finished — the view fills its row/tiles. */
  'analytics:section-ready': {
    collectorId: string;
    metrics: Record<string, number>;
    fetchedAt: number;
  };
  /** Run finished (ok = false when at least one collector failed). */
  'analytics:run-finished': { firstRun: boolean; ok: boolean };
  /** Progressive follower count (per relay batch, PV semantics — `N+` while sweeping). */
  'analytics:followers-progress': { count: number };

  // ── Calendar ─────────────────────────────
  /** Emitted after a successful relay fetch of the user's calendar data. */
  'calendar:data-refreshed': Record<string, never>;
  /** Emitted when a single event is saved/unsaved via "Add to my cal". */
  'calendar:saved-changed': Record<string, never>;
  /** Emitted when the booking page switch flips (instant local persistence). */
  'calendar:booking-page-changed': { enabled: boolean };

  // ── Addon Toggles ─────────────────────────
  'analytics:addon-toggle': AddonTogglePayload;
  'badges:addon-toggle': AddonTogglePayload;
  'bookmarks:addon-toggle': AddonTogglePayload;
  'btc-price:addon-toggle': AddonTogglePayload;
  'bulk-delete:addon-toggle': AddonTogglePayload;
  'calendar:addon-toggle': AddonTogglePayload;
  'content-word-filter:toggle': AddonTogglePayload;
  'custom-emojis:addon-toggle': AddonTogglePayload;
  'follow-packs:addon-toggle': AddonTogglePayload;
  'follow-packs:toggle': AddonTogglePayload;
  'follower-notification:addon-toggle': AddonTogglePayload;
  'feedback-board:addon-toggle': AddonTogglePayload;
  'hashtag-subscriptions:addon-toggle': AddonTogglePayload;
  'live-streams:addon-toggle': AddonTogglePayload;
  'live-streams:widget-toggle': { enabled: boolean };
  'live-streams:background-player': { pinned: boolean };
  'btc-price:widget-toggle': { enabled: boolean };
  'whats-new:widget-dismiss': Record<string, never>;
  'marketplace:addon-toggle': AddonTogglePayload;
  'note-taking:addon-toggle': AddonTogglePayload;
  'nostr-majlis:addon-toggle': AddonTogglePayload;
  'group-chats:addon-toggle': AddonTogglePayload;
  'profile-recognition:addon-toggle': AddonTogglePayload;
  'scheduled-posts:addon-toggle': AddonTogglePayload;
  'tribes:addon-toggle': AddonTogglePayload;
  'wallet-balance:addon-toggle': AddonTogglePayload;
  'wordfilter:addon-toggle': AddonTogglePayload;

  // ── Addon Runtime Lifecycle ───────────────
  /** Emitted by AddonLoader after a runtime finished init for the current
   * account (boot, on-demand load, or account-switch re-init). Listeners
   * holding cross-references to runtime objects (e.g. FocusStage widget
   * hosts) must re-resolve: the re-init replaced every instance. */
  'addons:runtime-ready': { id: string };
}

export type AppEventName = keyof AppEvents;
