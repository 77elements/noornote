/**
 * NotificationsOrchestrator - Notifications Management
 * Handles mentions, reactions, reposts, zaps, and replies to user
 *
 * @orchestrator NotificationsOrchestrator
 * @purpose Subscribe to events where user is mentioned/tagged/replied to
 * @used-by NotificationsView
 *
 * Architecture:
 * - TWO subscriptions for full coverage (like Nostur):
 *   1. #p filter: Events that tag user directly
 *   2. #e filter: Replies/reactions to user's events
 * - Memory-only cache (no localStorage for notifications)
 * - localStorage only for: last_seen timestamp, user_event_ids
 * - InfiniteScroll support: fetch older with `until` parameter
 */

import type { NostrEvent, NDKFilter } from '@nostr-dev-kit/ndk';
import { Orchestrator } from './Orchestrator';
import { NostrTransport } from '../transport/NostrTransport';
import { MuteOrchestrator } from '../../lists/mutes';
import { MutualChangeStorage } from '../../lists/MutualChangeStorage';
import { FollowerSnapshotStorage } from '../../lists/FollowerSnapshotStorage';
import { SystemLogger } from '../SystemLogger';
import { AuthService } from '../AuthService';
import { TypedEventBus } from '../../core/TypedEventBus';
import { decodeNip19 } from '../NostrToolsAdapter';
import type { RelayConfig } from '../RelayConfig';
import { PerAccountLocalStorage, StorageKeys } from '../PerAccountLocalStorage';
import { NoteService } from '../NoteService';
import { SoftMuteService } from '../SoftMuteService';
import {
  SusSpamService,
  MUTE_RECYCLE_THRESHOLD,
  MUTE_RECYCLE_COUNT,
} from '../SusSpamService';
import { rebucketSusSpam } from './susSpamRebucket';
import { AuthGuard } from '../AuthGuard';
import { USER_CONTENT_KINDS } from '../../types/nostr';
import { getCacheSize } from '../../helpers/LRUCache';
import { isDataSaverEnabled } from '../DataSaverService';
import {
  isDirectCommentToOwnContent,
  isDirectReplyToOwnNote,
} from '../../helpers/notificationReplyClassification';
import { getNotificationPriorities } from '../NotificationPriorityConfig';
import { diagLog } from '../DiagnosticLogger';

export type NotificationType =
  | 'mention'
  | 'reply'
  | 'thread-reply'
  | 'quote'
  | 'repost'
  | 'reaction'
  | 'zap'
  | 'zap-reply'
  | 'reaction-reply'
  | 'article'
  | 'mutual_unfollow'
  | 'mutual_new'
  | 'follower_new'
  | 'hashtag'
  | 'poll_vote'
  | 'highlight'
  | 'badge-award'
  | 'dhikr_round'
  | 'dhikr_commit'
  | 'dhikr_complete'
  | 'nostrord'
  | 'armada'
  | 'feedback'
  | 'image-tag';

export interface NotificationEvent {
  event: NostrEvent;
  type: NotificationType;
  timestamp: number;
  meta?: {
    hashtag?: string;
    count?: number;
    groupName?: string;
    isOwn?: boolean;
    /** True when the group window contained a p tag on the user or a reply to their post. */
    isMention?: boolean;
    /** How many mention/reply events the window contained. */
    mentionCount?: number;
    groupRelay?: string;
    communityUrl?: string;
    /** Feedback Board — what happened ('ticket' | 'comment' | 'status' | 'archive'). */
    fbKind?: string;
    /** Feedback Board — ticket title. */
    fbTitle?: string;
    /** Feedback Board — comment text head (comments only). */
    fbSnippet?: string;
    /** Feedback Board — new status (status changes only). */
    fbStatus?: string;
  }; // hashtag + group-chats + armada + feedback-board notifications
}

export class NotificationsOrchestrator extends Orchestrator {
  private static instance: NotificationsOrchestrator;
  private transport: NostrTransport;
  private muteOrchestrator: ReturnType<typeof MuteOrchestrator.getInstance>;
  private systemLogger: SystemLogger;
  private authService: AuthService;
  private eventBus: TypedEventBus;
  private mutedPubkeys: Set<string> = new Set();
  // Soft-muted pubkeys — notification-only suppression (still appear in feeds/threads/PV).
  private softMutedPubkeys: Set<string> = new Set();
  // Sus-spam authors (auto-classified spam bots, 0 follows) — their direct
  // comments on own notes land in the dedicated sus bucket below.
  private susPubkeys: Set<string> = new Set();

  /** Sus-spam bucket (spam-bot replies) — NEVER counted by the diode/badge. */
  private susSpamNotifications: NotificationEvent[] = [];

  /**
   * Authors waiting for sus classification. Batched per microtask so a
   * 300-notification load produces a handful of throttled probes, not one
   * per event.
   */
  private classifyQueue: Set<string> = new Set();
  private classifyScheduled = false;

  private mutedEventIds: Set<string> = new Set(); // Thread muting (Hell Thread protection)

  /** Active subscription ID for #p filter */
  private ptagSubId: string | null = null;

  /** Active subscription ID for #e filter */
  private etagSubId: string | null = null;

  /** Current user's pubkey (hex) - used to filter out self-notifications */
  private userPubkey: string | null = null;

  /** Notifications cache (memory-only, sorted by timestamp) */
  private notifications: NotificationEvent[] = [];

  /** Callback for real-time updates */
  private onNewNotificationCallback:
    | ((notification: NotificationEvent) => void)
    | null = null;

  /** Per-account storage instance */
  private perAccountStorage: PerAccountLocalStorage;

  /** Map of user event ID -> ancestry (root/parent IDs) for muted thread checking */
  private userEventAncestry: Map<
    string,
    { rootId: string | null; parentId: string | null }
  > = new Map();

  /** Cached RelayConfig instance (lazy-loaded) */
  private relayConfig: RelayConfig | null = null;

  /** NoteService for caching kind 1 events */
  private noteService: NoteService;

  /** Refresh timer for periodic re-subscription (browser WebSocket connections go stale) */
  private refreshTimer: number | null = null;
  private isRefreshing: boolean = false;
  // Data Saver trades refresh cadence — read live: a flip (switch or tier
  // crossing) re-arms a running timer to the reload-at-new-state value.
  private get refreshInterval(): number {
    return isDataSaverEnabled() ? 60 * 60 * 1000 : 30 * 60 * 1000;
  }
  private readonly MAX_NOTIFICATIONS = getCacheSize(500, 300, 200);

  private constructor() {
    super('NotificationsOrchestrator');
    this.transport = NostrTransport.getInstance();
    this.muteOrchestrator = MuteOrchestrator.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.authService = AuthService.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    // Data Saver flip: re-arm a running refresh timer so the live cadence
    // matches a reload at the new state.
    this.eventBus.on('data-saver:changed', () => {
      if (this.refreshTimer !== null) this.startRefreshTimer();
    });
    this.perAccountStorage = PerAccountLocalStorage.getInstance();
    this.noteService = NoteService.getInstance();

    this.systemLogger.info(
      'NotificationsOrchestrator',
      '🔔 Notifications Orchestrator initialized'
    );
  }

  public static getInstance(): NotificationsOrchestrator {
    if (!NotificationsOrchestrator.instance) {
      NotificationsOrchestrator.instance = new NotificationsOrchestrator();
    }
    return NotificationsOrchestrator.instance;
  }

  /**
   * Start notifications subscriptions (called on login)
   * 1. Fetches user's recent events (for #e filter)
   * 2. Fetches last 100 notifications (initial load)
   * 3. Subscribes to new notifications (real-time)
   */
  public async start(): Promise<void> {
    const currentUser = this.authService.getCurrentUser();

    if (!currentUser) {
      this.systemLogger.warn(
        'NotificationsOrchestrator',
        'Cannot start - no user logged in'
      );
      return;
    }

    // Idempotency: If already started for this user, skip
    if (this.userPubkey === currentUser.pubkey && this.ptagSubId) {
      this.systemLogger.info(
        'NotificationsOrchestrator',
        'Already started for this user, skipping'
      );
      return;
    }

    // If user changed, stop old subscriptions first
    if (this.userPubkey && this.userPubkey !== currentUser.pubkey) {
      this.systemLogger.info(
        'NotificationsOrchestrator',
        'User changed, stopping old subscriptions'
      );
      this.stop();
    }

    // Set userPubkey for self-notification filtering
    this.userPubkey = currentUser.pubkey;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `🚀 Starting notifications for ${currentUser.npub.slice(0, 12)}...`
    );

    // Step 0: Load muted users
    this.loadMutedUsers(currentUser.pubkey);

    // Step 0.1: Load soft-muted pubkeys (notification-only suppression)
    this.loadSoftMutedUsers();

    // Step 0.2: Load sus-spam registry (spam-bot reply routing)
    this.loadSusSpamRegistry();

    // Step 0.5: Load user event ancestry from localStorage (for muted thread checking)
    this.loadUserEventAncestry();

    // Steps 1 + 2.5 + 2.6: the user-event relay fetch and the two storage
    // file inits are independent of each other — run them concurrently.
    // Step 2 (initial notifications) must stay AFTER Step 1: its #e filter
    // reads the user event ids that Step 1 stores.
    const mutualStorage = MutualChangeStorage.getInstance();
    const followerStorage = FollowerSnapshotStorage.getInstance();
    await Promise.all([
      this.fetchAndStoreUserEvents(currentUser.pubkey),
      mutualStorage.initFromFile(),
      followerStorage.initFromFile(),
    ]);

    // Step 2: Fetch initial notifications (last 100)
    await this.fetchInitialNotifications(currentUser.pubkey);

    // Step 2.5: Restore mutual change notifications from storage
    this.restoreMutualChangeNotifications(currentUser.pubkey);

    // Step 2.6: Restore follower change notifications from storage (follower-notification addon)
    this.restoreFollowerChangeNotifications(currentUser.pubkey);

    // Step 2.7: Restore feedback-board notifications from storage — the
    // synthetic watcher notifications are memory-only otherwise and would
    // vanish on every reload.
    this.restoreFeedbackNotifications();

    // Step 3: Subscribe to new notifications (real-time)
    await this.subscribeToLive();

    // Step 4: Start periodic refresh timer (browser WebSocket connections go stale)
    this.startRefreshTimer();

    // Listen for article notification events
    this.eventBus.on(
      'article-notification:new',
      (data: {
        pubkey: string;
        articleId: string;
        naddr: string;
        title: string;
        createdAt: number;
      }) => {
        void this.handleNewArticleNotification(data);
      }
    );

    // Listen for mutual change notification events
    this.eventBus.on(
      'mutual-notification:new',
      (data: { event: NostrEvent; type: 'mutual_unfollow' | 'mutual_new' }) => {
        this.handleMutualNotification(data);
      }
    );

    // Listen for follower change notification events (follower-notification addon)
    this.eventBus.on(
      'follower-notification:new',
      (data: { event: NostrEvent; type: 'follower_new' }) => {
        this.handleFollowerNotification(data);
      }
    );

    // Listen for community-dhikr notification events (nostr-majlis addon)
    this.eventBus.on(
      'dhikr-notification:new',
      (data: {
        event: NostrEvent;
        type: 'dhikr_round' | 'dhikr_commit' | 'dhikr_complete';
      }) => {
        this.handleDhikrNotification(data);
      }
    );

    // Listen for Nostrord NIP-29 group activity notifications (group-chats addon)
    this.eventBus.on(
      'nostrord-notification:new',
      (data: {
        event: NostrEvent;
        groupName: string;
        mine?: boolean;
        groupRelay?: string;
        mention?: boolean;
        mentionCount?: number;
      }) => {
        this.handleNostrordNotification(data);
      }
    );

    // Listen for Feedback Board activity notifications (feedback-board addon
    // watcher — public board events, no DM delivery chain)
    this.eventBus.on(
      'feedback-notification:new',
      (data: {
        event: NostrEvent;
        kind: 'ticket' | 'comment' | 'status' | 'archive';
        title: string;
        snippet?: string;
        status?: string;
      }) => {
        this.handleFeedbackNotification(data);
      }
    );

    // Listen for Armada (Concord) encrypted-community activity notifications    // (group-chats addon — Armada runs alongside NIP-29 under the same addon's
    // "Group Chats" umbrella). Sprint 4 emits these once the gift-wrap
    // polling pipeline is live; the handler exists now so the pipeline just
    // needs to fire the event.
    this.eventBus.on(
      'armada-notification:new',
      (data: {
        event: NostrEvent;
        groupName: string;
        mine?: boolean;
        communityUrl?: string;
        count?: number;
      }) => {
        this.handleArmadaNotification(data);
      }
    );

    // Listen for hashtag notification events
    this.eventBus.on(
      'hashtag:new-posts',
      (data: { hashtag: string; count: number; latestEvent: NostrEvent }) => {
        this.handleHashtagNotification(data);
      }
    );

    // Listen for user mute changes (refresh filter when user is muted/unmuted)
    this.eventBus.on('mute:updated', () => {
      void this.refreshMutedUsers();
    });

    // Listen for thread mute changes (Hell Thread protection)
    this.eventBus.on('mute:thread:updated', () => {
      void this.refreshMutedUsers();
    });

    // Listen for soft-mute changes (notification-only suppression)
    this.eventBus.on('soft-mute:updated', () => {
      void this.refreshMutedUsers();
    });

    // Listen for sus-spam registry changes (classification landed, "Not
    // spam", relay sync, expiry prune) — re-bucket cached notifications.
    this.eventBus.on('sus-spam:changed', () => {
      this.refreshSusSpam();
    });
  }

  /**
   * Subscribe to live notification events
   * Extracted from start() for reuse by refreshSubscriptions()
   */
  private async subscribeToLive(): Promise<void> {
    if (!this.userPubkey) return;

    const now = Math.floor(Date.now() / 1000);
    const relays = await this.getReadRelays();

    // Filter 1: Direct mentions/tags (#p filter)
    const ptagFilter: NDKFilter<number> = {
      '#p': [this.userPubkey],
      kinds: [1, 6, 7, 8, 16, 20, 21, 22, 1111, 9735, 9802],
      since: now,
    };

    this.ptagSubId = 'notifications-ptag';
    void this.transport.subscribeLive(
      relays,
      [ptagFilter],
      this.ptagSubId,
      (event: NostrEvent, _relay: string) => {
        this.onmessage(_relay, event);
      }
    );

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `✅ #p subscription active (${this.ptagSubId})`
    );

    // Filter 2: Replies to user's events (#e filter)
    const userEventIds = this.getUserEventIds();
    if (userEventIds.length > 0) {
      const etagFilter: NDKFilter<number> = {
        '#e': userEventIds,
        kinds: [1, 7, 20, 21, 22, 1018, 1111, 9735, 9802],
        since: now,
      };

      this.etagSubId = 'notifications-etag';
      void this.transport.subscribeLive(
        relays,
        [etagFilter],
        this.etagSubId,
        (event: NostrEvent, _relay: string) => {
          this.onmessage(_relay, event);
        }
      );

      this.systemLogger.info(
        'NotificationsOrchestrator',
        `✅ #e subscription active (${this.etagSubId}) - tracking ${userEventIds.length} events`
      );
    } else {
      this.systemLogger.warn(
        'NotificationsOrchestrator',
        '⚠️ No user event IDs found - #e filter skipped'
      );
    }
  }

  /**
   * Refresh subscriptions - closes stale ones and re-subscribes
   * Called periodically and on tab visibility change to recover from
   * silent WebSocket/relay disconnections (common in browsers)
   */
  public async refreshSubscriptions(): Promise<void> {
    if (!this.userPubkey || this.isRefreshing) return;

    this.isRefreshing = true;
    try {
      this.systemLogger.info(
        'NotificationsOrchestrator',
        '🔄 Refreshing subscriptions...'
      );

      // 1. Close existing subscriptions
      if (this.ptagSubId) {
        this.transport.unsubscribeLive(this.ptagSubId);
        this.ptagSubId = null;
      }
      if (this.etagSubId) {
        this.transport.unsubscribeLive(this.etagSubId);
        this.etagSubId = null;
      }

      // 2. Fetch missed notifications since latest known
      const latestTimestamp =
        this.notifications[0]?.timestamp ??
        Math.floor(Date.now() / 1000) - 1800;
      await this.fetchNewNotifications(latestTimestamp);

      // 3. Re-subscribe to live events
      await this.subscribeToLive();

      // 4. Reset timer so it counts from now (avoids redundant refresh after visibility change)
      this.startRefreshTimer();

      this.systemLogger.info(
        'NotificationsOrchestrator',
        '✅ Subscriptions refreshed'
      );
    } finally {
      this.isRefreshing = false;
    }
  }

  /** Start periodic refresh timer */
  private startRefreshTimer(): void {
    this.clearRefreshTimer();
    this.refreshTimer = window.setInterval(() => {
      void this.refreshSubscriptions();
    }, this.refreshInterval);
  }

  /** Clear periodic refresh timer */
  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Fetch initial notifications (last 100 from relays)
   * Always fetches fresh from relays (no localStorage cache)
   */
  private async fetchInitialNotifications(userPubkey: string): Promise<void> {
    try {
      const relays = await this.getReadRelays();
      this.systemLogger.info(
        'NotificationsOrchestrator',
        '📥 Fetching last 100 notifications from relays'
      );

      // Build filter for last 100 notifications
      const ptagFilter: NDKFilter<number> = {
        '#p': [userPubkey],
        kinds: [1, 6, 7, 8, 16, 20, 21, 22, 1111, 9735, 9802],
        limit: 100,
      };

      // skipCache: true — bypass NDK Dexie cache to always get fresh relay data
      const ptagNotifications = await this.transport.fetch(
        relays,
        [ptagFilter],
        5000,
        true,
        'NotifOrch'
      );

      this.systemLogger.info(
        'NotificationsOrchestrator',
        `✅ Fetched ${ptagNotifications.length} #p notifications`
      );

      // Fetch #e notifications
      const userEventIds = this.getUserEventIds();
      let etagNotifications: NostrEvent[] = [];
      if (userEventIds.length > 0) {
        const etagFilter: NDKFilter<number> = {
          '#e': userEventIds,
          kinds: [1, 7, 20, 21, 22, 1018, 1111, 9735, 9802],
          limit: 100,
        };

        etagNotifications = await this.transport.fetch(
          relays,
          [etagFilter],
          5000,
          true,
          'NotifOrch'
        );

        this.systemLogger.info(
          'NotificationsOrchestrator',
          `✅ Fetched ${etagNotifications.length} #e notifications`
        );
      }

      // Process all fetched notifications
      const allNotifications = [...ptagNotifications, ...etagNotifications];

      allNotifications.forEach(event => {
        this.processNotificationEvent(event);
      });

      this.systemLogger.info(
        'NotificationsOrchestrator',
        `📋 Total notifications loaded: ${this.notifications.length}`
      );

      this.eventBus.emit('notifications:badge-update');
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        'Failed to fetch initial notifications:',
        error
      );
    }
  }

  /**
   * Add cached notifications into orchestrator (for cache restoration)
   * @param events Array of NostrEvents from cache
   */
  public addCachedNotifications(events: NostrEvent[]): void {
    this.systemLogger.info(
      'NotificationsOrchestrator',
      `📥 Loading ${events.length} cached notifications`
    );

    events.forEach(event => {
      this.processNotificationEvent(event);
    });

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `✅ Loaded ${this.notifications.length} total notifications (including cache)`
    );
  }

  /**
   * Fetch new notifications since a timestamp
   * @param since Timestamp - fetch notifications newer than this
   * @returns Promise<void>
   */
  public async fetchNewNotifications(since: number): Promise<void> {
    try {
      const currentUser = this.authService.getCurrentUser();
      if (!currentUser) return;

      const relays = await this.getReadRelays();
      this.systemLogger.info(
        'NotificationsOrchestrator',
        `📥 Fetching new notifications (since: ${since})`
      );

      // Build filter for new notifications
      const ptagFilter: NDKFilter<number> = {
        '#p': [currentUser.pubkey],
        kinds: [1, 6, 7, 8, 16, 20, 21, 22, 1111, 9735, 9802],
        since,
      };

      // Fetch #p notifications (skipCache for fresh data)
      const ptagNotifications = await this.transport.fetch(
        relays,
        [ptagFilter],
        5000,
        true,
        'NotifOrch'
      );

      // Fetch #e notifications (skipCache for fresh data)
      const userEventIds = this.getUserEventIds();
      let etagNotifications: NostrEvent[] = [];
      if (userEventIds.length > 0) {
        const etagFilter: NDKFilter<number> = {
          '#e': userEventIds,
          kinds: [1, 7, 20, 21, 22, 1018, 1111, 9735, 9802],
          since,
        };

        etagNotifications = await this.transport.fetch(
          relays,
          [etagFilter],
          5000,
          true,
          'NotifOrch'
        );
      }

      // Process all fetched notifications
      const allNotifications = [...ptagNotifications, ...etagNotifications];

      allNotifications.forEach(event => {
        this.processNotificationEvent(event);
      });

      this.systemLogger.info(
        'NotificationsOrchestrator',
        `✅ Loaded ${allNotifications.length} new notifications`
      );

      this.eventBus.emit('notifications:badge-update');
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        'Failed to fetch new notifications:',
        error
      );
    }
  }

  /**
   * Get all notification events (raw NostrEvents) for caching
   * @returns Array of NostrEvents
   */
  public getAllNotificationEvents(): NostrEvent[] {
    // Exclude hashtag and mutual notifications from cache — they are transient.
    // Hashtags are regenerated by polling, mutuals from MutualChangeStorage.
    // Caching them loses the type info (kind 99001 falls back to 'mention').
    // Same for nostrord/armada: their synthetic events (pubkey '') would
    // re-classify as 'mention' on cache restore and render a phantom
    // "@npub…" author (hexToNpub of an empty pubkey).
    return this.notifications
      .filter(
        n =>
          n.type !== 'hashtag' &&
          n.type !== 'mutual_new' &&
          n.type !== 'mutual_unfollow' &&
          n.type !== 'follower_new' &&
          n.type !== 'dhikr_round' &&
          n.type !== 'dhikr_commit' &&
          n.type !== 'dhikr_complete' &&
          n.type !== 'nostrord' &&
          n.type !== 'armada'
      )
      .map(n => n.event);
  }

  /**
   * Fetch older notifications for InfiniteScroll
   * @param until Timestamp - fetch notifications older than this
   * @param limit Number of notifications to fetch (default: 50)
   * @returns Array of newly fetched notifications
   */
  public async fetchOlderNotifications(
    until: number,
    limit: number = 50
  ): Promise<NotificationEvent[]> {
    try {
      const currentUser = this.authService.getCurrentUser();
      if (!currentUser) return [];

      const relays = await this.getReadRelays();
      this.systemLogger.info(
        'NotificationsOrchestrator',
        `📥 Fetching ${limit} older notifications (until: ${until})`
      );

      // Build filter for older notifications
      const ptagFilter: NDKFilter<number> = {
        '#p': [currentUser.pubkey],
        kinds: [1, 6, 7, 8, 16, 20, 21, 22, 1111, 9735, 9802],
        until,
        limit,
      };

      // Fetch #p notifications
      const ptagNotifications = await this.transport.fetch(
        relays,
        [ptagFilter],
        5000,
        false,
        'NotifOrch'
      );

      // Fetch #e notifications
      const userEventIds = this.getUserEventIds();
      let etagNotifications: NostrEvent[] = [];
      if (userEventIds.length > 0) {
        const etagFilter: NDKFilter<number> = {
          '#e': userEventIds,
          kinds: [1, 7, 20, 21, 22, 1018, 1111, 9735, 9802],
          until,
          limit,
        };

        etagNotifications = await this.transport.fetch(
          relays,
          [etagFilter],
          5000,
          false,
          'NotifOrch'
        );
      }

      // Process all fetched notifications
      const allNotifications = [...ptagNotifications, ...etagNotifications];
      const newNotifications: NotificationEvent[] = [];

      allNotifications.forEach(event => {
        if (this.processNotificationEvent(event)) {
          const notification = this.notifications.find(
            n => n.event.id === event.id
          );
          if (notification) {
            newNotifications.push(notification);
          }
        }
      });

      this.systemLogger.info(
        'NotificationsOrchestrator',
        `✅ Loaded ${newNotifications.length} older notifications`
      );
      return newNotifications;
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        'Failed to fetch older notifications:',
        error
      );
      return [];
    }
  }

  /**
   * Process a notification event (add to cache + notifications list)
   */
  private processNotificationEvent(event: NostrEvent): boolean {
    // Skip events from the user themselves (don't show self-mentions, self-zaps, etc.)
    if (this.userPubkey && event.pubkey === this.userPubkey) {
      return false;
    }

    // Skip events from muted users (full mute OR soft mute — both suppress notifications)
    if (this.isAuthorMutedOrSoftMuted(event.pubkey)) {
      return false;
    }

    // Skip events from muted threads (Hell Thread protection)
    if (this.isEventInMutedThread(event)) {
      return false;
    }

    // Skip notifications about user's events within muted threads
    // (e.g., likes/replies to user's posts inside a muted hell thread)
    if (this.isNotificationTargetInMutedThread(event)) {
      return false;
    }

    // Owner-only filter for FollowPack (kind 39089) interactions.
    // Reactions/replies/zaps/reposts on a FollowPack we don't own are
    // uninteresting — a user can be p-tagged just because their pubkey
    // appears in the pack's member list.
    if (this.userPubkey) {
      const aTag = event.tags.find(t => t[0] === 'a');
      if (aTag?.[1]) {
        const parts = aTag[1].split(':');
        const targetKind = parseInt(parts[0] || '');
        const targetAuthor = parts[1];
        if (
          targetKind === 39089 &&
          targetAuthor &&
          targetAuthor !== this.userPubkey
        ) {
          return false;
        }
      }
    }

    // Skip reactions whose direct target is NOT the user's own event
    // NIP-25: last p-tag is the direct target (Jumble pattern). Some clients copy
    // root/parent thread p-tags, causing false "reacted to your note" notifications.
    // Zaps (9735) are NOT filtered here — their p-tag is set by the LNURL server,
    // so the #p subscription filter is authoritative.
    if (event.kind === 7 && this.userPubkey) {
      const pTags = event.tags.filter(t => t[0] === 'p');
      const eTags = event.tags.filter(t => t[0] === 'e');
      const eTagId = eTags[eTags.length - 1]?.[1];
      const userEventIds = this.getUserEventIds();
      const targetsUserEvent = !!(eTagId && userEventIds.includes(eTagId));
      const directTarget = pTags[pTags.length - 1]?.[1];
      const lastPtagIsUser = directTarget === this.userPubkey;

      if (!targetsUserEvent && !lastPtagIsUser) {
        return false;
      }
    }

    // Detect notification type
    const type = this.getNotificationType(event);

    // Create notification
    const notification: NotificationEvent = {
      event,
      type,
      timestamp: event.created_at,
    };

    // Sus-spam routing: direct comments on own notes from registry-flagged
    // spam bots go to the dedicated sus bucket — never into `notifications`,
    // so the diode/badge never counts them.
    if (type === 'reply' && this.susPubkeys.has(event.pubkey)) {
      return this.addSusSpamNotification(notification);
    }

    // Add to notifications (dedup + sort + trim handled by addNotification)
    // Return value is authoritative — at MAX_NOTIFICATIONS the array length
    // stays constant after trim, so length-based detection would miss this add.
    const added = this.addNotification(notification);
    if (added && event.kind === 1) {
      this.noteService.registerNote(event);
    }

    // Fire-and-forget sus classification for comment authors. Queued and
    // batched per microtask; SusSpamService throttles probes and memoizes
    // definitive verdicts. NOT gated on `added` — the backlog (cache +
    // initial load) must be classified too.
    if (type === 'reply' && !this.susPubkeys.has(event.pubkey)) {
      this.queueSusClassification(event.pubkey);
    }

    return added;
  }

  /** Queue one author for the next batched sus-classification round. */
  private queueSusClassification(pubkey: string): void {
    if (!pubkey) return;
    if (!SusSpamService.getInstance().needsClassification(pubkey)) return;
    this.classifyQueue.add(pubkey);
    if (this.classifyScheduled) return;
    this.classifyScheduled = true;
    queueMicrotask(() => {
      this.classifyScheduled = false;
      const batch = [...this.classifyQueue];
      this.classifyQueue.clear();
      if (batch.length > 0) {
        void SusSpamService.getInstance().classifyBatch(batch);
      }
    });
  }

  /**
   * Central method: add a notification with dedup, sort, and size limit.
   * Returns true if notification was added (not a duplicate).
   */
  private addNotification(
    notification: NotificationEvent,
    dedupKey?: string
  ): boolean {
    const key = dedupKey ?? notification.event.id;
    const exists = this.notifications.some(n => n.event.id === key);
    if (exists) return false;

    this.notifications.push(notification);
    this.notifications.sort((a, b) => b.timestamp - a.timestamp);

    // Trim to max size (oldest removed, can be re-fetched via loadMore)
    if (this.notifications.length > this.MAX_NOTIFICATIONS) {
      this.notifications.length = this.MAX_NOTIFICATIONS;
    }

    return true;
  }

  /**
   * Fetch user's recent events and store IDs for #e filter
   */
  private async fetchAndStoreUserEvents(userPubkey: string): Promise<void> {
    try {
      const relays = await this.getReadRelays();
      const userEvents = await this.transport.fetch(
        relays,
        [
          {
            authors: [userPubkey],
            kinds: USER_CONTENT_KINDS,
            limit: 50,
          },
        ],
        5000,
        false,
        'NotifOrch'
      );

      const eventIds = userEvents.map(e => e.id);
      this.perAccountStorage.set(StorageKeys.USER_EVENT_IDS, eventIds);

      // Store ancestry (root/parent) for each user event (for muted thread checking)
      const ancestryMap: Record<
        string,
        { rootId: string | null; parentId: string | null }
      > = {};
      for (const event of userEvents) {
        if (!event.id) continue;

        const eTags = event.tags.filter(t => t[0] === 'e');

        // Extract root ID (NIP-10: "root" marker or first e-tag if multiple)
        const rootTag = eTags.find(t => t[3] === 'root');
        const firstETag = eTags[0];
        const rootId =
          rootTag?.[1] ??
          (eTags.length > 1 && firstETag ? firstETag[1] : null) ??
          null;

        // Extract parent ID (NIP-10: "reply" marker or last e-tag)
        const replyTag = eTags.find(t => t[3] === 'reply');
        const lastETag = eTags[eTags.length - 1];
        const parentId =
          replyTag?.[1] ??
          (eTags.length > 0 && lastETag ? lastETag[1] : null) ??
          null;

        ancestryMap[event.id] = { rootId, parentId };
        this.userEventAncestry.set(event.id, { rootId, parentId });
      }
      this.perAccountStorage.set(StorageKeys.USER_EVENT_ANCESTRY, ancestryMap);

      this.systemLogger.info(
        'NotificationsOrchestrator',
        `📋 Stored ${eventIds.length} user event IDs with ancestry`
      );
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        'Failed to fetch user events:',
        error
      );
    }
  }

  /**
   * Fetch an event referenced by a notification (e-tag) for preview display.
   * Includes the hinted kind (from k-tag) so addressable events (e.g. follow
   * packs) resolve; kind 9 (NIP-29 group message) is always included since
   * reactions to group messages often carry no k-tag hint.
   */
  public async fetchReferencedEvent(
    noteId: string,
    kindHint?: number
  ): Promise<NostrEvent | null> {
    // Cache-first: notification previews frequently reference notes that are
    // already in NoteService (timeline, thread, earlier views) — a cache hit
    // costs zero REQs, and concurrent lookups for the same id share one fetch.
    const cached = NoteService.getInstance().getCachedNote(noteId);
    if (cached) return cached;

    try {
      const kinds =
        typeof kindHint === 'number' && !isNaN(kindHint)
          ? Array.from(new Set([...USER_CONTENT_KINDS, kindHint]))
          : [...USER_CONTENT_KINDS, 9];

      const events = await this.transport.fetch(
        this.transport.getReadRelays(),
        [{ ids: [noteId], kinds, limit: 1 }],
        5000,
        false,
        'NotifItem'
      );
      const event = events[0] || null;
      // Register successes so repeat lookups (re-render, other notifications
      // referencing the same note) never re-fetch.
      if (event) NoteService.getInstance().registerNote(event);
      return event;
    } catch (error) {
      console.debug(
        '[NotificationsOrchestrator] Failed to fetch referenced note:',
        error
      );
      return null;
    }
  }

  /**
   * Fetch an addressable event by a-tag coordinate (`kind:pubkey:d`) for
   * notification preview display.
   */
  public async fetchAddressableEventByCoordinate(
    coordinate: string
  ): Promise<NostrEvent | null> {
    try {
      const parts = coordinate.split(':');
      if (parts.length < 3) return null;

      const kind = parseInt(parts[0]!);
      const pubkey = parts[1]!;
      const identifier = parts[2]!;

      const events = await this.transport.fetch(
        this.transport.getReadRelays(),
        [{ kinds: [kind], authors: [pubkey], '#d': [identifier], limit: 1 }],
        5000,
        false,
        'NotifItem'
      );
      return events[0] || null;
    } catch (error) {
      console.debug(
        '[NotificationsOrchestrator] Failed to fetch addressable event:',
        error
      );
      return null;
    }
  }

  /**
   * Stop notifications subscriptions (called on logout)
   */
  public stop(): void {
    this.clearRefreshTimer();

    if (this.ptagSubId) {
      this.transport.unsubscribeLive(this.ptagSubId);
      this.ptagSubId = null;
    }

    if (this.etagSubId) {
      this.transport.unsubscribeLive(this.etagSubId);
      this.etagSubId = null;
    }

    this.userPubkey = null;
    this.notifications = [];
    this.susSpamNotifications = [];
    this.susPubkeys = new Set();
    this.classifyQueue.clear();
    this.classifyScheduled = false;
    this.onNewNotificationCallback = null;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      '🛑 Notifications stopped'
    );
  }

  /**
   * Get all notifications (sorted by timestamp, newest first)
   * @param type Optional filter by notification type
   * @param offset Offset for pagination (default: 0)
   * @param limit Limit for pagination (default: all)
   */
  public getNotifications(
    type?: NotificationType,
    offset: number = 0,
    limit?: number
  ): NotificationEvent[] {
    let filtered = type
      ? this.notifications.filter(n => n.type === type)
      : this.notifications;

    // Apply pagination if limit is specified
    if (limit !== undefined) {
      filtered = filtered.slice(offset, offset + limit);
    }

    return filtered;
  }

  /**
   * Get total count of notifications (for pagination)
   */
  public getNotificationCount(type?: NotificationType): number {
    if (type) {
      return this.notifications.filter(n => n.type === type).length;
    }
    return this.notifications.length;
  }

  /**
   * Get unread count
   */
  public getUnreadCount(): number {
    const lastSeen = this.getLastSeenTimestamp();

    // First start (no lastSeen): all notifications are unread
    if (!lastSeen) {
      return this.notifications.length;
    }

    // Subsequent starts: only notifications after lastSeen are unread
    return this.notifications.filter(n => n.timestamp > lastSeen).length;
  }

  /**
   * Check if all unread notifications are hashtag-only
   * Used by badge to show different indicator for low-priority hashtag notifications
   */
  public hasOnlyHashtagUnread(): boolean {
    const lastSeen = this.getLastSeenTimestamp();
    const unread = lastSeen
      ? this.notifications.filter(n => n.timestamp > lastSeen)
      : this.notifications;

    if (unread.length === 0) return false;

    return unread.every(n => n.type === 'hashtag');
  }

  /**
   * Get the highest priority among unread notifications
   * Priority 1 = highest (pulsing), 2 = normal (solid), 3 = lowest (hollow)
   * Returns null if no unread notifications
   */
  public getHighestUnreadPriority(): 1 | 2 | 3 | null {
    const lastSeen = this.getLastSeenTimestamp();
    const unread = lastSeen
      ? this.notifications.filter(n => n.timestamp > lastSeen)
      : this.notifications;

    if (unread.length === 0) return null;

    // User's priority settings merged over the canonical defaults
    // (NotificationPriorityConfig — single source shared with the Settings UI).
    const effectivePriorities = getNotificationPriorities();

    // Find highest priority (lowest number) among unread
    let highestPriority: 1 | 2 | 3 = 3;
    for (const notification of unread) {
      const priority = effectivePriorities[notification.type] || 2;
      if (priority < highestPriority) {
        highestPriority = priority;
      }
      // Early exit if we found priority 1
      if (highestPriority === 1) break;
    }

    return highestPriority;
  }

  /**
   * Mark notifications as read (update last seen timestamp)
   */
  public markAsRead(): void {
    const now = Math.floor(Date.now() / 1000);
    this.perAccountStorage.set(StorageKeys.NOTIFICATIONS_LAST_SEEN, now);
    this.systemLogger.info(
      'NotificationsOrchestrator',
      `✅ Marked as read (${now})`
    );
  }

  /**
   * Set callback for real-time notification updates
   */
  public onNewNotification(
    callback: (notification: NotificationEvent) => void
  ): void {
    this.onNewNotificationCallback = callback;
  }

  /**
   * Get user's event IDs from per-account storage (for #e filter)
   */
  private getUserEventIds(): string[] {
    return this.perAccountStorage.get<string[]>(StorageKeys.USER_EVENT_IDS, []);
  }

  /**
   * Resolve the relay set to query for notifications.
   *
   * Notifications are the hard case for NIP-65 Outbound: reactors are
   * unknown in advance, so we cannot pre-resolve their write-relays
   * without unioning every follow's outbound — which would blow past
   * the browser's ~256-WebSocket-per-origin limit on healthy networks
   * (200 follows × 3-5 relays each easily reaches 600+ unique URLs).
   *
   * Pragmatic strategy mirrors Amethyst's `NotificationRelayService`:
   * stay bounded with own NIP-65 read-relays + aggregator-relays. That
   * catches every reactor whose client publishes to mainstream relays.
   * The Private-Relay-only-reactor case is the accepted residual gap —
   * a notification feed missing a few obscure-relay reactions is far
   * better than a crashed tab.
   */
  private async getReadRelays(): Promise<string[]> {
    if (!this.relayConfig) {
      const { RelayConfig } = await import('../RelayConfig');
      this.relayConfig = RelayConfig.getInstance();
    }
    const set = new Set<string>(this.relayConfig.getReadRelays());
    this.relayConfig.getAggregatorRelays().forEach((r: string) => set.add(r));
    return [...set];
  }

  /**
   * Load user event ancestry from per-account storage into memory
   */
  private loadUserEventAncestry(): void {
    const ancestryMap = this.perAccountStorage.get<
      Record<string, { rootId: string | null; parentId: string | null }>
    >(StorageKeys.USER_EVENT_ANCESTRY, {});

    this.userEventAncestry.clear();
    for (const [eventId, ancestry] of Object.entries(ancestryMap)) {
      this.userEventAncestry.set(eventId, ancestry);
    }
  }

  /**
   * Check if a notification's target event (user's event being liked/replied to) is in a muted thread
   * This catches notifications about interactions with user's posts within muted threads
   */
  private isNotificationTargetInMutedThread(event: NostrEvent): boolean {
    if (this.mutedEventIds.size === 0) return false;

    // Get the e-tag from the notification (points to user's event)
    const eTag = event.tags.find(t => t[0] === 'e');
    const targetEventId = eTag?.[1];
    if (!targetEventId) return false;

    // Check if target event itself is muted
    if (this.mutedEventIds.has(targetEventId)) return true;

    // Check if target event's ancestry is muted
    const ancestry = this.userEventAncestry.get(targetEventId);
    if (ancestry) {
      if (ancestry.rootId && this.mutedEventIds.has(ancestry.rootId))
        return true;
      if (ancestry.parentId && this.mutedEventIds.has(ancestry.parentId))
        return true;
    }

    return false;
  }

  /**
   * Get last seen timestamp from per-account storage
   */
  private getLastSeenTimestamp(): number | null {
    return this.perAccountStorage.get<number | null>(
      StorageKeys.NOTIFICATIONS_LAST_SEEN,
      null
    );
  }

  /**
   * Check if user is mentioned in event content (nostr:npub... or nostr:nprofile...)
   * The lookbehinds keep URL-embedded values (`?x=nostr:npub1…`) out — a
   * genuine NIP-21 mention never sits inside a URL's query/path.
   */
  private isUserMentionedInContent(
    content: string,
    userPubkey: string
  ): boolean {
    const mentionRegex =
      /(?<!\/)(?<![?&=])nostr:(npub1[023456789acdefghjklmnpqrstuvwxyz]{58}|nprofile1[023456789acdefghjklmnpqrstuvwxyz]{58,})/g;
    const mentions = content.matchAll(mentionRegex);

    for (const match of mentions) {
      try {
        const nip19 = match[1];
        if (!nip19) continue;

        if (nip19.startsWith('npub')) {
          const decoded = decodeNip19(nip19);
          if (decoded.type === 'npub' && decoded.data === userPubkey) {
            return true;
          }
        } else if (nip19.startsWith('nprofile')) {
          const decoded = decodeNip19(nip19);
          if (
            decoded.type === 'nprofile' &&
            decoded.data.pubkey === userPubkey
          ) {
            return true;
          }
        }
      } catch {
        continue;
      }
    }

    return false;
  }

  /**
   * NIP-68 image-tag detection: returns true when the event carries at least
   * one `imeta` tag whose `annotate-user <pubkey>:<x>:<y>` line references the
   * given user. Used to classify an incoming tagged-post notification as
   * 'image-tag' rather than the generic 'mention'.
   */
  private hasImageTagForUser(event: NostrEvent, userPubkey: string): boolean {
    const imetaTags = event.tags.filter(t => t[0] === 'imeta');
    for (const tag of imetaTags) {
      for (let i = 1; i < tag.length; i++) {
        const prop = tag[i];
        if (!prop || !prop.startsWith('annotate-user ')) continue;
        const value = prop.substring('annotate-user '.length);
        // Format: "<pubkey_hex>:<x>:<y>"
        const match = value.match(/^([0-9a-f]{64}):\d+:\d+$/);
        if (match && match[1] === userPubkey) return true;
      }
    }
    return false;
  }

  /**
   * Detect notification type from event
   */
  private getNotificationType(event: NostrEvent): NotificationType {
    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) return 'mention';

    const userEventIds = this.getUserEventIds();

    if (event.kind === 1 || event.kind === 20) {
      const hasUserPtag = event.tags.some(
        t => t[0] === 'p' && t[1] === currentUser.pubkey
      );
      const hasAnyEtag = event.tags.some(t => t[0] === 'e');
      const userMentionedInContent = this.isUserMentionedInContent(
        event.content,
        currentUser.pubkey
      );

      // NIP-68 image-tag: event has imeta with `annotate-user <myPubkey>:x:y`.
      // Takes precedence over plain mention classification so the action text
      // reads "tagged you in an image" rather than the generic "mentioned you".
      if (hasUserPtag && this.hasImageTagForUser(event, currentUser.pubkey)) {
        return 'image-tag';
      }

      // Check for quoted repost (q-tag pointing to user's event)
      const qTag = event.tags.find(t => t[0] === 'q');
      const quotedEventId = qTag?.[1];
      if (quotedEventId && userEventIds.includes(quotedEventId)) {
        return 'quote';
      }

      // Priority 1: Direct reply to user's own event.
      // Resolution order inside the helper: parent-ID window membership,
      // NoteService cache lookup, then the NIP-10 tag conventions (reply/root
      // markers, positional e-tags, parallel-index p-tags) — the tag heuristics
      // classify correctly even when the parent is outside the 50-event
      // USER_EVENT_IDS window (used to misclassify as thread-reply).
      if (
        isDirectReplyToOwnNote({
          tags: event.tags,
          userPubkey: currentUser.pubkey,
          userEventIds,
          resolveParentAuthor: id =>
            this.noteService.getCachedNote(id)?.pubkey ?? null,
        })
      ) {
        diagLog('system', 'Notification classified as direct reply (NIP-10)', {
          eventId: event.id,
          eTagCount: event.tags.filter(t => t[0] === 'e').length,
          inFetchWindow: event.tags.some(
            t => t[1] !== undefined && userEventIds.includes(t[1])
          ),
        });
        return 'reply';
      }

      // Priority 2: User mentioned in content
      if (hasUserPtag && userMentionedInContent) return 'mention';

      // Priority 3: Reply in a thread where user was mentioned (thread-reply)
      // This happens when someone replies in a thread that contains user's event as 'root'
      // but the direct 'reply' marker points to someone else's event
      if (hasUserPtag && hasAnyEtag && !userMentionedInContent)
        return 'thread-reply';

      // Edge case: User has p-tag but no e-tag and not in content
      if (hasUserPtag) return 'mention';
    }

    // NIP-22 Comments (kind 1111) — parallel to kind 1/20 but with NIP-22 tag conventions:
    //   lowercase 'e' = parent event (direct reply target)
    //   uppercase 'E' = root event (thread root)
    //   lowercase/uppercase 'p'/'P' = mentioned pubkeys
    // No marker strings (unlike NIP-10).
    if (event.kind === 1111) {
      // A comment whose NIP-22 root/parent is a zap receipt (K/k = 9735) is a reply within a zap
      // thread — its own priority category so users can tune "Zap Reply" notifications separately.
      if (
        event.tags.some(t => (t[0] === 'K' || t[0] === 'k') && t[1] === '9735')
      ) {
        return 'zap-reply';
      }

      // A comment whose NIP-22 root/parent is a reaction (K/k = 7) is a reply
      // within a reaction thread ("Reply to Reaction") — own category, same
      // reasoning as zap-reply above. Checked after 9735: a thread's K tag
      // names exactly one root kind, so the checks can't collide.
      if (
        event.tags.some(t => (t[0] === 'K' || t[0] === 'k') && t[1] === '7')
      ) {
        return 'reaction-reply';
      }

      const hasUserPtag = event.tags.some(
        t => (t[0] === 'p' || t[0] === 'P') && t[1] === currentUser.pubkey
      );
      const hasAnyEtag = event.tags.some(t => t[0] === 'e' || t[0] === 'E');
      const userMentionedInContent = this.isUserMentionedInContent(
        event.content,
        currentUser.pubkey
      );

      const qTag = event.tags.find(t => t[0] === 'q');
      const quotedEventId = qTag?.[1];
      if (quotedEventId && userEventIds.includes(quotedEventId)) {
        return 'quote';
      }

      // Priority 1: Direct comment on user's own content (note or article).
      // Same helper strategy as kind 1 above, with NIP-22 tag conventions
      // (first lowercase 'p' = parent author, also covers addressable parents).
      if (
        isDirectCommentToOwnContent({
          tags: event.tags,
          userPubkey: currentUser.pubkey,
          userEventIds,
        })
      ) {
        diagLog(
          'system',
          'Notification classified as direct comment (NIP-22)',
          { eventId: event.id }
        );
        return 'reply';
      }
      if (hasUserPtag && userMentionedInContent) return 'mention';
      if (hasUserPtag && hasAnyEtag && !userMentionedInContent)
        return 'thread-reply';
      if (hasUserPtag) return 'mention';
    }

    if (event.kind === 6 || event.kind === 16) return 'repost';
    if (event.kind === 7) return 'reaction';
    if (event.kind === 8) return 'badge-award';
    if (event.kind === 1018) return 'poll_vote';
    if (event.kind === 9735) return 'zap';
    if (event.kind === 9802) return 'highlight';

    return 'mention'; // fallback
  }

  // ========== Orchestrator Interface ==========

  public onui(_data: unknown): void {
    // Not used for notifications (no UI-triggered actions)
  }

  public onopen(relay: string): void {
    this.systemLogger.info(
      'NotificationsOrchestrator',
      `📡 Connected to ${relay}`
    );
  }

  public onmessage(_relay: string, event: NostrEvent): void {
    // Use return value (not length delta) — at MAX_NOTIFICATIONS the array is trimmed
    // back to limit, so length-based detection would miss live adds when cache is full.
    const wasAdded = this.processNotificationEvent(event);

    if (wasAdded) {
      const notification = this.notifications.find(
        n => n.event.id === event.id
      );
      if (notification) {
        this.systemLogger.info(
          'NotificationsOrchestrator',
          `🔔 New ${notification.type}: ${event.id?.slice(0, 8) ?? 'unknown'}...`
        );

        // Trigger callback for real-time updates
        if (this.onNewNotificationCallback) {
          this.onNewNotificationCallback(notification);
        }

        this.eventBus.emit('notifications:badge-update');
        // Live-only arrival signal (sound-events Layer 5 + any other live
        // consumer): onmessage is the only truly live path — initial load,
        // cache restore and refresh-fetch process events directly, so the
        // login backlog stays silent here.
        this.eventBus.emit('notifications:new', { notification });
      }
    }
  }

  public onerror(relay: string, error: Error): void {
    this.systemLogger.error(
      'NotificationsOrchestrator',
      `❌ Error from ${relay}:`,
      error
    );
  }

  public onclose(relay: string): void {
    this.systemLogger.info(
      'NotificationsOrchestrator',
      `📡 Disconnected from ${relay}`
    );
  }

  /**
   * Load muted users and threads from MuteOrchestrator
   */
  private loadMutedUsers(userPubkey: string): void {
    try {
      // Load muted users
      const mutedPubkeys = this.muteOrchestrator.getAllMutedUsers(userPubkey);
      this.mutedPubkeys = new Set(mutedPubkeys);

      // Load muted threads (Hell Thread protection)
      const mutedEventIds = this.muteOrchestrator.getAllMutedEventIds();
      this.mutedEventIds = new Set(mutedEventIds);

      if (mutedPubkeys.length > 0 || mutedEventIds.length > 0) {
        this.systemLogger.info(
          'NotificationsOrchestrator',
          `Loaded ${mutedPubkeys.length} muted users, ${mutedEventIds.length} muted threads`
        );
      }

      // 7-day sweep: unmute spam mutes whose origin expired (manual mutes
      // never carry an origin stamp, so they are untouched).
      void SusSpamService.getInstance().recycleExpiredMuteOrigins();
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        `Failed to load muted users: ${String(error)}`
      );
    }
  }

  /**
   * Load soft-muted pubkeys from SoftMuteService into the in-memory filter set.
   * Soft mute is notification-only: posts still appear in feeds/threads/PV.
   */
  private loadSoftMutedUsers(): void {
    try {
      const map = SoftMuteService.getInstance().getAll();
      this.softMutedPubkeys = new Set(Object.keys(map));
      if (this.softMutedPubkeys.size > 0) {
        this.systemLogger.info(
          'NotificationsOrchestrator',
          `Loaded ${this.softMutedPubkeys.size} soft-muted users`
        );
      }
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        `Failed to load soft-muted users: ${String(error)}`
      );
    }
  }

  /**
   * Combined mute check for notification filtering. Returns true if the pubkey
   * is either fully muted OR soft-muted (both suppress notifications).
   */
  private isAuthorMutedOrSoftMuted(pubkey: string): boolean {
    return this.mutedPubkeys.has(pubkey) || this.softMutedPubkeys.has(pubkey);
  }

  // ========== Sus Spam (NAV tab) ==========

  /**
   * Load the sus-spam registry into the in-memory filter set (start()).
   */
  private loadSusSpamRegistry(): void {
    try {
      this.susPubkeys = new Set(SusSpamService.getInstance().getSusPubkeys());
      // One-time strict-criteria migration (legacy false-positive sweep).
      void SusSpamService.getInstance().migrateIfNeeded();
      if (this.susPubkeys.size > 0) {
        this.systemLogger.info(
          'NotificationsOrchestrator',
          `Loaded ${this.susPubkeys.size} sus-spam authors`
        );
      }
    } catch (error) {
      this.systemLogger.error(
        'NotificationsOrchestrator',
        `Failed to load sus-spam registry: ${String(error)}`
      );
    }
  }

  /**
   * sus-spam:changed handler — reload the filter set and re-bucket cached
   * notifications: newly-sus replies move from the main list into the sus
   * bucket (never diode-counted); whitelisted/expired authors move back.
   */
  private refreshSusSpam(): void {
    this.loadSusSpamRegistry();
    this.rebucketSusSpamNotifications();
    // UI refresh (NotificationsView listens for this)
    this.eventBus.emit('notifications:filtered');
  }

  /** Move cached notifications between main list and sus bucket. */
  private rebucketSusSpamNotifications(): void {
    const { main, sus, restored } = rebucketSusSpam(
      this.notifications,
      this.susSpamNotifications,
      pubkey => this.susPubkeys.has(pubkey)
    );

    const changed =
      main.length !== this.notifications.length ||
      sus.length !== this.susSpamNotifications.length ||
      restored.length > 0;

    this.notifications = main;
    this.susSpamNotifications = sus;

    if (!changed) return;

    this.susSpamNotifications.sort((a, b) => b.timestamp - a.timestamp);
    if (this.susSpamNotifications.length > this.MAX_NOTIFICATIONS) {
      this.susSpamNotifications.length = this.MAX_NOTIFICATIONS;
    }
    for (const n of restored) {
      this.addNotification(n);
    }
    this.eventBus.emit('notifications:badge-update');
    diagLog('system', 'Sus-spam rebucket', {
      restored: restored.length,
      susCount: this.susSpamNotifications.length,
    });
  }

  /** Central add for the sus bucket (dedup + sort + trim, no badge emit). */
  private addSusSpamNotification(notification: NotificationEvent): boolean {
    const key = notification.event.id;
    if (this.susSpamNotifications.some(n => n.event.id === key)) {
      return false;
    }
    this.susSpamNotifications.push(notification);
    this.susSpamNotifications.sort((a, b) => b.timestamp - a.timestamp);
    if (this.susSpamNotifications.length > this.MAX_NOTIFICATIONS) {
      this.susSpamNotifications.length = this.MAX_NOTIFICATIONS;
    }
    diagLog('system', 'Notification routed to sus-spam bucket', {
      susCount: this.susSpamNotifications.length,
    });
    return true;
  }

  /** Sus-spam bucket (spam-bot replies), newest first. */
  public getSusSpamNotifications(): NotificationEvent[] {
    return this.susSpamNotifications;
  }

  /** Bucket size for the "Sus Spam (n)" tab label. */
  public getSusSpamCount(): number {
    return this.susSpamNotifications.length;
  }

  /**
   * "Not spam": author is whitelisted (auto-sus + thread hiding end); their
   * cached notifications return to the main list and count normally again.
   */
  public notSpam(pubkey: string): void {
    SusSpamService.getInstance().notSpam(pubkey);
    this.refreshSusSpam();
  }

  /**
   * "Mark as spam" (manual): author joins the sus registry (overrides a
   * previous "Not spam"); their cached replies re-bucket into the sus tab
   * via the sus-spam:changed listener. Registry publishes via NIP-78.
   */
  public markSpam(pubkey: string): void {
    SusSpamService.getInstance().markSusManually(pubkey);
    this.refreshSusSpam();
  }

  /**
   * "Delete all": mute every sus author shown in the bucket (NIP-51 via
   * MuteOrchestrator — the NoteMenu mute path, relay publish stays with
   * AutoSync), stamp their mute origin in the registry, then empty the
   * bucket. The CLASSIFICATION entries stay until the 7-day TTL prune
   * (SUS_ENTRY_TTL_DAYS); only the mute-origin stamps make them recyclable
   * earlier.
   * Returns the number of muted authors.
   */
  public async clearSusSpamByMuting(): Promise<number> {
    if (!AuthGuard.requireAuth('delete all sus spam')) {
      return 0;
    }

    // Only the authors visible in THIS tab are muted — the registry also
    // contains DM-only and already-handled authors.
    const authors = new Set<string>(
      this.susSpamNotifications.map(n => n.event.pubkey)
    );

    // Recycling: when the existing mute list plus the incoming mutes would
    // reach the ~1000-entry NIP-51 practice limit, unmute the OLDEST spam
    // mutes first (only entries with a mute origin — manual mutes are
    // never touched). They leave the authors set; their mute origin is
    // cleared, the classification stays.
    const existingMutes = this.muteOrchestrator.getAllMutedUsers();
    if (existingMutes.length + authors.size >= MUTE_RECYCLE_THRESHOLD) {
      const recycled = SusSpamService.getInstance().getOldestSusMutes(
        MUTE_RECYCLE_COUNT,
        new Set(existingMutes)
      );
      for (const pubkey of recycled) {
        try {
          await this.muteOrchestrator.unmuteUserCompletely(pubkey);
          authors.delete(pubkey);
        } catch (error) {
          this.systemLogger.error(
            'NotificationsOrchestrator',
            `Failed to recycle sus mute: ${String(error)}`
          );
          diagLog('lists', 'Sus-spam recycle unmute FAILED', {
            pubkey,
            error: String(error),
          });
        }
      }
      if (recycled.length > 0) {
        SusSpamService.getInstance().clearMuteOrigins(recycled);
        diagLog('lists', 'Sus-spam recycling applied', {
          recycled: recycled.length,
          muteListBefore: existingMutes.length,
          incoming: authors.size + recycled.length,
        });
      }
    }

    let muted = 0;
    const mutedPubkeys: string[] = [];
    for (const pubkey of authors) {
      try {
        await this.muteOrchestrator.muteUser(pubkey);
        muted++;
        mutedPubkeys.push(pubkey);
        diagLog('lists', 'Sus-spam author muted (local)', { pubkey });
      } catch (error) {
        this.systemLogger.error(
          'NotificationsOrchestrator',
          `Failed to mute sus author: ${String(error)}`
        );
        diagLog('lists', 'Sus-spam author mute FAILED', {
          pubkey,
          error: String(error),
        });
      }
    }

    // Registry keeps the classification; stamp the mute origin so ONLY
    // these mutes are recyclable (manual mutes never carry the stamp).
    SusSpamService.getInstance().markMutesApplied(mutedPubkeys);

    // Publish the mute list (kind 10000) DETACHED: the v2 Focus-UI pause
    // silences the event-driven AutoSync push (focusUiPaused →
    // handleListChange early-returns), so this explicit user action must
    // push itself — the same call the "Sync to Relays" button uses. The
    // relay roundtrip can take ~10s; the UI clears optimistically below
    // instead of waiting for it.
    void this.muteOrchestrator
      .publishToRelays()
      .then(() => {
        diagLog('lists', 'Sus-spam mute list published to relays', { muted });
        this.systemLogger.info(
          'NotificationsOrchestrator',
          `Published ${muted} sus mutes to relays`
        );
      })
      .catch((error: unknown) => {
        this.systemLogger.error(
          'NotificationsOrchestrator',
          `Mute list publish failed: ${String(error)}`
        );
        diagLog('lists', 'Sus-spam mute list publish FAILED', {
          error: String(error),
        });
      });

    if (this.userPubkey) {
      this.loadMutedUsers(this.userPubkey);
    }

    this.susSpamNotifications = [];
    this.eventBus.emit('notifications:filtered');
    diagLog('system', 'Sus-spam bucket cleared (authors muted)', {
      muted,
    });
    return muted;
  }

  /**
   * Check if event is part of a muted thread (synchronous check)
   * Checks: event ID, parent ID, root ID
   */
  private isEventInMutedThread(event: NostrEvent): boolean {
    if (this.mutedEventIds.size === 0) return false;

    // Check 1: Event itself is muted
    if (event.id && this.mutedEventIds.has(event.id)) return true;

    // Extract e-tags for parent/root check
    const eTags = event.tags.filter(tag => tag[0] === 'e');
    if (eTags.length === 0) return false;

    // Check 2: Root is muted (NIP-10: "root" marker or first e-tag)
    const rootTag = eTags.find(tag => tag[3] === 'root');
    const firstETag = eTags[0];
    const rootId =
      rootTag?.[1] ?? (eTags.length > 1 && firstETag ? firstETag[1] : null);
    if (rootId && this.mutedEventIds.has(rootId)) return true;

    // Check 3: Parent is muted (NIP-10: "reply" marker or last e-tag)
    const replyTag = eTags.find(tag => tag[3] === 'reply');
    const lastETag = eTags[eTags.length - 1];
    const parentId = replyTag?.[1] ?? lastETag?.[1];
    if (parentId && this.mutedEventIds.has(parentId)) return true;

    return false;
  }

  /**
   * Refresh muted users list (called when mute list is updated)
   */
  public refreshMutedUsers(): void {
    if (this.userPubkey) {
      this.loadMutedUsers(this.userPubkey);

      // Filter existing notifications (users, threads, and notifications about user's posts in muted threads)
      this.notifications = this.notifications.filter(
        n =>
          !this.isAuthorMutedOrSoftMuted(n.event.pubkey) &&
          !this.isEventInMutedThread(n.event) &&
          !this.isNotificationTargetInMutedThread(n.event)
      );

      // Notify UI to refresh (NotificationsView listens for this)
      this.eventBus.emit('notifications:filtered');
    }
  }

  /**
   * Handle new article notification from ArticleNotificationService
   */
  private handleNewArticleNotification(data: {
    pubkey: string;
    articleId: string;
    naddr: string;
    title: string;
    createdAt: number;
  }): void {
    // Skip if from muted user (full mute OR soft mute)
    if (this.isAuthorMutedOrSoftMuted(data.pubkey)) {
      return;
    }

    // Create a synthetic notification entry
    const notification: NotificationEvent = {
      type: 'article',
      event: {
        id: data.articleId,
        pubkey: data.pubkey,
        kind: 30023,
        created_at: data.createdAt,
        tags: [
          ['d', data.naddr],
          ['title', data.title],
        ],
        content: data.title,
        sig: '',
      } as NostrEvent,
      timestamp: data.createdAt,
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `📰 New article notification: ${data.title.slice(0, 30)}...`
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Handle mutual change notification from MutualChangeDetector
   */
  private handleMutualNotification(data: {
    event: NostrEvent;
    type: 'mutual_unfollow' | 'mutual_new';
  }): void {
    // Skip if from muted user (full mute OR soft mute)
    if (this.isAuthorMutedOrSoftMuted(data.event.pubkey)) {
      return;
    }

    const notification: NotificationEvent = {
      event: data.event,
      type: data.type,
      timestamp: data.event.created_at,
    };

    if (!this.addNotification(notification)) return;

    const typeLabel =
      data.type === 'mutual_unfollow' ? 'unfollowed' : 'new mutual';
    this.systemLogger.info(
      'NotificationsOrchestrator',
      `🔔 Mutual notification: ${typeLabel}`
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Handle follower change notification from the follower-notification addon's detector.
   */
  private handleFollowerNotification(data: {
    event: NostrEvent;
    type: 'follower_new';
  }): void {
    if (this.isAuthorMutedOrSoftMuted(data.event.pubkey)) {
      return;
    }

    const notification: NotificationEvent = {
      event: data.event,
      type: data.type,
      timestamp: data.event.created_at,
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      '🔔 Follower notification: new follower'
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Handle a community-dhikr notification from the nostr-majlis addon.
   * Anonymous by design: the synthetic event carries no real author, so there is
   * no identity to render or mute — just the action text + the Community Dhikr link.
   */
  private handleDhikrNotification(data: {
    event: NostrEvent;
    type: 'dhikr_round' | 'dhikr_commit' | 'dhikr_complete';
  }): void {
    const notification: NotificationEvent = {
      event: data.event,
      type: data.type,
      timestamp: data.event.created_at,
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      'New community dhikr activity'
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Handle a Nostrord NIP-29 group activity notification from the group-chats addon.
   * The synthetic event carries no real author (activity is summarized, not attributed), so the
   * item renders anonymously; the group name travels in meta for the action text.
   */
  private handleNostrordNotification(data: {
    event: NostrEvent;
    groupName: string;
    mine?: boolean;
    groupRelay?: string;
    mention?: boolean;
    mentionCount?: number;
  }): void {
    const notification: NotificationEvent = {
      event: data.event,
      type: 'nostrord',
      timestamp: data.event.created_at,
      meta: {
        groupName: data.groupName,
        isOwn: data.mine === true,
        isMention: data.mention === true,
        ...(data.mentionCount !== undefined
          ? { mentionCount: data.mentionCount }
          : {}),
        ...(data.groupRelay ? { groupRelay: data.groupRelay } : {}),
      },
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      'New activity in a Nostrord group'
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Handle a Feedback Board activity notification from the addon watcher.
   * The synthetic event carries no real author (the ticket title travels in
   * meta) — same anonymous pattern as nostrord/dhikr.
   */
  private handleFeedbackNotification(data: {
    event: NostrEvent;
    kind: 'ticket' | 'comment' | 'status' | 'archive';
    title: string;
    snippet?: string;
    status?: string;
  }): void {
    const notification: NotificationEvent = {
      event: data.event,
      type: 'feedback',
      timestamp: data.event.created_at,
      meta: {
        fbKind: data.kind,
        fbTitle: data.title,
        ...(data.snippet !== undefined ? { fbSnippet: data.snippet } : {}),
        ...(data.status !== undefined ? { fbStatus: data.status } : {}),
      },
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      'New feedback board activity'
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Restore persisted feedback-board notifications at startup (the addon
   * watcher persists its synthetic notifications in PerAccountLocalStorage
   * — read directly here, the addon chunk stays lazy). The stable event id
   * makes addNotification's dedup absorb overlaps with a live emission.
   */
  private restoreFeedbackNotifications(): void {
    const stored = this.perAccountStorage.get<
      Array<{
        id: string;
        kind: 'ticket' | 'comment' | 'status' | 'archive';
        title: string;
        snippet?: string;
        status?: string;
        createdAt: number;
      }>
    >(StorageKeys.FEEDBACK_NOTIFS, []);

    for (const item of stored) {
      const event: NostrEvent = {
        id: item.id,
        pubkey: '',
        kind: 1,
        created_at: item.createdAt,
        tags: [['t', 'feedback-board']],
        content: item.title,
        sig: '',
      };
      this.addNotification({
        event,
        type: 'feedback',
        timestamp: item.createdAt,
        meta: {
          fbKind: item.kind,
          fbTitle: item.title,
          ...(item.snippet !== undefined ? { fbSnippet: item.snippet } : {}),
          ...(item.status !== undefined ? { fbStatus: item.status } : {}),
        },
      });
    }
    if (stored.length) {
      this.systemLogger.info(
        'NotificationsOrchestrator',
        `Restored ${stored.length} feedback-board notifications`
      );
    }
  }

  /**
   * Handle Armada (Concord) encrypted-community activity notifications.
   *
   * Mirrors `handleNostrordNotification` but with the `'armada'` type and a
   * community-URL deep link (armada.buzz/c/… — not the expiring invite link).
   * The notification count travels in meta for the body phrasing
   * ("3 new messages" vs. "Someone posted").
   */
  private handleArmadaNotification(data: {
    event: NostrEvent;
    groupName: string;
    mine?: boolean;
    communityUrl?: string;
    count?: number;
  }): void {
    const notification: NotificationEvent = {
      event: data.event,
      type: 'armada',
      timestamp: data.event.created_at,
      meta: {
        groupName: data.groupName,
        isOwn: data.mine === true,
        ...(data.communityUrl ? { communityUrl: data.communityUrl } : {}),
        ...(typeof data.count === 'number' ? { count: data.count } : {}),
      },
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      'New activity in an Armada community'
    );

    this.eventBus.emit('notifications:badge-update');
    this.eventBus.emit('notifications:new', { notification });
  }

  /**
   * Handle hashtag notification from HashtagNotificationService
   */
  private handleHashtagNotification(data: {
    hashtag: string;
    count: number;
    latestEvent: NostrEvent;
  }): void {
    // Create a notification with meta info
    // Use current time for timestamp (not event.created_at) so hashtag notifications
    // are always considered "new" when received, regardless of when the post was made
    const notification: NotificationEvent = {
      event: data.latestEvent,
      type: 'hashtag',
      timestamp: Math.floor(Date.now() / 1000),
      meta: { hashtag: data.hashtag, count: data.count },
    };

    if (!this.addNotification(notification)) return;

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `🏷️ Hashtag notification: ${data.count} new posts for #${data.hashtag}`
    );

    // Trigger callback for real-time updates (if NotificationsView is active)
    if (this.onNewNotificationCallback) {
      this.onNewNotificationCallback(notification);
    }

    this.eventBus.emit('notifications:badge-update');
  }

  /**
   * Restore mutual change notifications from storage
   * Called at startup to persist notifications across app restarts
   */
  private restoreMutualChangeNotifications(currentUserPubkey: string): void {
    const storage = MutualChangeStorage.getInstance();
    const changes = storage.getChanges();

    if (changes.length === 0) {
      this.systemLogger.info(
        'NotificationsOrchestrator',
        'No stored mutual changes to restore'
      );
      return;
    }

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `Restoring ${changes.length} mutual change notifications`
    );

    for (const change of changes) {
      const type: NotificationType =
        change.type === 'unfollow' ? 'mutual_unfollow' : 'mutual_new';
      const eventId = `mutual-${type}-${change.pubkey}-${change.detectedAt}`;

      // Skip if from muted user (full mute OR soft mute)
      if (this.isAuthorMutedOrSoftMuted(change.pubkey)) {
        continue;
      }

      // Create synthetic event
      const syntheticEvent: NostrEvent = {
        id: eventId,
        pubkey: change.pubkey,
        kind: 99001,
        created_at: Math.floor(change.detectedAt / 1000),
        tags: [
          ['type', type],
          ['p', currentUserPubkey],
        ],
        content: '',
        sig: '',
      };

      const notification: NotificationEvent = {
        event: syntheticEvent,
        type,
        timestamp: syntheticEvent.created_at,
      };

      this.addNotification(notification);
    }

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `Restored ${changes.length} mutual change notifications`
    );
  }

  /**
   * Restore follower change notifications from storage (persists across app restarts).
   */
  private restoreFollowerChangeNotifications(currentUserPubkey: string): void {
    const storage = FollowerSnapshotStorage.getInstance();
    const changes = storage.getChanges();

    if (changes.length === 0) {
      this.systemLogger.info(
        'NotificationsOrchestrator',
        'No stored follower changes to restore'
      );
      return;
    }

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `Restoring ${changes.length} follower change notifications`
    );

    for (const change of changes) {
      const type: NotificationType = 'follower_new';

      if (this.isAuthorMutedOrSoftMuted(change.pubkey)) {
        continue;
      }

      const syntheticEvent: NostrEvent = {
        id: `follower-${type}-${change.pubkey}-${change.detectedAt}`,
        pubkey: change.pubkey,
        kind: 99002,
        created_at: Math.floor(change.detectedAt / 1000),
        tags: [
          ['type', type],
          ['p', currentUserPubkey],
        ],
        content: '',
        sig: '',
      };

      this.addNotification({
        event: syntheticEvent,
        type,
        timestamp: syntheticEvent.created_at,
      });
    }

    this.systemLogger.info(
      'NotificationsOrchestrator',
      `Restored ${changes.length} follower change notifications`
    );
  }

  public override destroy(): void {
    this.stop();
    super.destroy();
    this.systemLogger.info(
      'NotificationsOrchestrator',
      '💀 Notifications Orchestrator destroyed'
    );
  }
}
