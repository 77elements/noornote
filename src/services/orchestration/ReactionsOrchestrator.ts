/**
 * ReactionsOrchestrator - Interaction Stats Management
 * Handles reactions, reposts, replies, and zaps for notes
 *
 * @orchestrator ReactionsOrchestrator
 * @purpose Fetch and cache interaction stats for notes (ISL)
 * @used-by InteractionStatusLine (SNV live, Timeline cached)
 *
 * Architecture:
 * - Replaces InteractionStatsService
 * - Uses NostrTransport for all subscriptions
 * - Cache: 5min TTL, max 200 entries, periodic eviction sweep
 * - Fetches reactions, reposts, replies, zaps in parallel
 */

import type { NostrEvent, NDKFilter } from '@nostr-dev-kit/ndk';
import { Orchestrator } from './Orchestrator';
import { NostrTransport } from '../transport/NostrTransport';
import { RelayConfig } from '../RelayConfig';
import { SystemLogger } from '../SystemLogger';
import { UserProfileService } from '../UserProfileService';
import { isUserMuted } from '../../lists/mutes';
import { SusSpamService } from '../SusSpamService';
import {
  chunkIds,
  extractRemoteDeletionIds,
  mergeInteractionEvents,
  calculateTotalZapSats,
} from './interactionMerge';
import { SignatureVerificationService } from '../security/SignatureVerificationService';
import { diagLog } from '../DiagnosticLogger';
import { TypedEventBus } from '../../core/TypedEventBus';
import { PerAccountLocalStorage, StorageKeys } from '../PerAccountLocalStorage';

/**
 * Count replies excluding events authored by users the current user has
 * muted, and sus-spam authors (Sus-Registry — mirrors the Sus Spam tab:
 * their replies don't count anywhere, not in the ISL counter, not in
 * the analytics). Mirrors the rendering side: muted/sus authors' replies
 * don't show in the thread, so they shouldn't show in the ISL counter
 * either.
 */
function countVisibleReplies(events: NostrEvent[]): number {
  return events.filter(
    e =>
      !isUserMuted(e.pubkey).any &&
      !SusSpamService.getInstance().isSus(e.pubkey)
  ).length;
}

/** Sus-spam authors' replies are excluded EVERYWHERE the reply events
 * live: the AnalyticsModal renders replyEvents directly, so the filter
 * belongs at the storage points (fresh fetch + live push), not just in
 * the counter. Muted authors stay in replyEvents (render-side filter,
 * existing behavior) — sus is the only author-level list filter here. */
function notSusReplies(events: NostrEvent[]): NostrEvent[] {
  const sus = SusSpamService.getInstance();
  return events.filter(e => !sus.isSus(e.pubkey));
}

export interface InteractionStats {
  replies: number;
  reposts: number;
  quotedReposts: number;
  likes: number;
  zaps: number;
  lastUpdated: number;
}

export interface DetailedStats {
  replyEvents: NostrEvent[];
  repostEvents: NostrEvent[];
  quotedEvents: NostrEvent[];
  reactionEvents: NostrEvent[];
  zapEvents: NostrEvent[];
  lastUpdated: number;
}

export interface LiveReactionsOptions {
  interval?: number; // Polling interval in ms (default: 30000 = 30s)
}

export class ReactionsOrchestrator extends Orchestrator {
  private static instance: ReactionsOrchestrator;
  private transport: NostrTransport;
  private systemLogger: SystemLogger;

  /** Single source of truth: Detailed stats cache (5min TTL, max 200 entries) */
  private detailedStatsCache: Map<string, DetailedStats> = new Map();
  private fetchingDetailedStats: Map<string, Promise<DetailedStats>> =
    new Map();

  private cacheDuration = 5 * 60 * 1000; // 5 minutes
  private readonly MAX_STATS_CACHE_SIZE = 200;
  private readonly MAX_AUX_CACHE_SIZE = 500;

  /** Eviction sweep interval */
  private evictionTimer: number | null = null;
  private static readonly EVICTION_INTERVAL = 60_000; // 60 seconds

  /** Fetch counter for logging (first = original note, others = replies) */
  private fetchCounter = 0;

  /** Author pubkey cache for Hollywood-style logging (bounded) */
  private authorPubkeyCache: Map<string, string> = new Map();

  /**
   * Event ID cache for long-form articles (addressable events)
   * Long-form articles use addressable identifier (kind:pubkey:d-tag) but some clients
   * reference them by event ID. We need to search BOTH to find all interactions.
   */
  private articleEventIdCache: Map<string, string> = new Map();

  /** Live reactions polling tracking */
  private reactionIntervals: Map<string, number> = new Map(); // noteId → intervalId
  private lastReactionFetch: Map<string, number> = new Map(); // noteId → timestamp
  private liveStatSubscriptions: Map<string, string> = new Map(); // noteId → subId

  /**
   * Tombstoned own interaction event ids (kind 7/6/16 removed via NIP-09 by
   * the user). Slow relays keep serving deleted events — filtered at every
   * bucket entry point so a removed like/repost never resurrects. Persisted
   * per-account (capped) so it survives restarts.
   */
  private deletedInteractionIds: Set<string> = new Set();
  private static readonly MAX_TOMBSTONES = 200;

  /**
   * Remote NIP-09 deletions of OTHER users' interactions — discovered by
   * sweeping kind 5 events that reference fetched interaction ids (a taken-
   * back like/repost never disappears from relays by itself; the kind 5
   * deletion request is the only signal). In-memory only: these are facts,
   * not account state — a fresh detailed-stats fetch rediscovers them.
   */
  private remoteDeletedInteractionIds: Set<string> = new Set();
  private static readonly MAX_REMOTE_DELETIONS = 5000;
  private static readonly SWEEP_CHUNK_SIZE = 250;
  private static readonly MAX_SWEEP_IDS = 2048;

  /**
   * Own tombstones ∪ remote deletions — the single block set every bucket
   * entry point consults. Rebuilt whenever either source changes so the
   * per-event merge paths can stay a plain Set lookup.
   */
  private blockedInteractionIds: Set<string> = new Set();

  private constructor() {
    super('ReactionsOrchestrator');
    this.transport = NostrTransport.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.systemLogger.info(
      'ReactionsOrchestrator',
      'Reactions Orchestrator at your service'
    );

    // Tombstones are per-account — reload on login/logout (account switch).
    const eventBus = TypedEventBus.getInstance();
    eventBus.on('user:login', () => this.loadTombstones());
    eventBus.on('user:logout', () => {
      this.deletedInteractionIds.clear();
      this.remoteDeletedInteractionIds.clear();
      this.rebuildBlockedInteractionIds();
    });
    this.loadTombstones();

    // Eviction sweep starts LAZILY (focus-scoped machinery, 2026-11-30):
    // the singleton instantiates at login via the reactions module, but
    // the SV must not hold a timer. First stats activity arms it.
  }

  /** Arm the 60 s eviction sweep on first cache activity (lazy — the
   * constructor must not schedule anything: boot silence contract). */
  private ensureEvictionTimer(): void {
    if (this.evictionTimer) return;
    this.evictionTimer = window.setInterval(
      () => this.evictExpiredEntries(),
      ReactionsOrchestrator.EVICTION_INTERVAL
    );
  }

  public static getInstance(): ReactionsOrchestrator {
    if (!ReactionsOrchestrator.instance) {
      ReactionsOrchestrator.instance = new ReactionsOrchestrator();
    }
    return ReactionsOrchestrator.instance;
  }

  /**
   * Evict expired cache entries and enforce size limits
   */
  private evictExpiredEntries(): void {
    const now = Date.now();

    // Evict expired detailedStatsCache entries
    for (const [noteId, stats] of this.detailedStatsCache) {
      if (now - stats.lastUpdated > this.cacheDuration) {
        this.detailedStatsCache.delete(noteId);
      }
    }

    // Enforce max size on detailedStatsCache (evict oldest)
    if (this.detailedStatsCache.size > this.MAX_STATS_CACHE_SIZE) {
      const entries = [...this.detailedStatsCache.entries()].sort(
        (a, b) => a[1].lastUpdated - b[1].lastUpdated
      );
      const toRemove = entries.length - this.MAX_STATS_CACHE_SIZE;
      for (let i = 0; i < toRemove; i++) {
        this.detailedStatsCache.delete(entries[i]![0]);
      }
    }

    // Enforce max size on auxiliary caches
    this.trimMap(this.authorPubkeyCache, this.MAX_AUX_CACHE_SIZE);
    this.trimMap(this.articleEventIdCache, this.MAX_AUX_CACHE_SIZE);
  }

  /**
   * Trim a Map to maxSize by removing oldest entries (first inserted)
   */
  private trimMap(map: Map<string, string>, maxSize: number): void {
    if (map.size <= maxSize) return;
    const iterator = map.keys();
    let toRemove = map.size - maxSize;
    while (toRemove > 0) {
      const key = iterator.next().value;
      if (key) map.delete(key);
      toRemove--;
    }
  }

  /**
   * Check if noteId is a long-form article (addressable event)
   * Format: "kind:pubkey:d-tag" (e.g., "30023:abc123...:my-article")
   * Normal notes are just hex event IDs without colons
   */
  private isLongFormArticle(noteId: string): boolean {
    return noteId.includes(':');
  }

  /**
   * Get stats for a note (with caching)
   * @param noteId - The note ID to fetch stats for (addressable identifier or event ID)
   * @param authorPubkey - Optional author pubkey for Hollywood-style logging
   * @param eventId - Optional event ID for long-form articles (to search both #a and #e)
   *
   * IMPLEMENTATION: Fetches DetailedStats and extracts counts
   * Single source of truth - no duplicate fetch logic
   */
  public async getStats(
    noteId: string,
    authorPubkey?: string,
    eventId?: string
  ): Promise<InteractionStats> {
    // Validate noteId early - skip synthetic IDs
    if (!this.isValidNoteId(noteId)) {
      return {
        replies: 0,
        reposts: 0,
        quotedReposts: 0,
        likes: 0,
        zaps: 0,
        lastUpdated: Date.now(),
      };
    }

    // Cache author pubkey for logging
    if (authorPubkey) {
      this.authorPubkeyCache.set(noteId, authorPubkey);
    }

    // For long-form articles: cache event ID to search both #a and #e tags
    if (eventId && this.isLongFormArticle(noteId)) {
      this.articleEventIdCache.set(noteId, eventId);
    }

    // Fetch detailed stats (uses cache if available)
    const detailedStats = await this.getDetailedStats(noteId, eventId);

    // Extract counts from detailed stats
    return {
      replies: countVisibleReplies(detailedStats.replyEvents),
      reposts: detailedStats.repostEvents.length,
      quotedReposts: detailedStats.quotedEvents.length,
      likes: detailedStats.reactionEvents.length,
      zaps: calculateTotalZapSats(detailedStats.zapEvents),
      lastUpdated: detailedStats.lastUpdated,
    };
  }

  /**
   * Get cached stats for a note (without fetching)
   * Returns null if not in cache or expired
   * Used by Timeline to show previously-fetched stats from SNV
   */
  public getCachedStats(noteId: string): InteractionStats | null {
    const cached = this.detailedStatsCache.get(noteId);
    if (cached && Date.now() - cached.lastUpdated < this.cacheDuration) {
      this.systemLogger.info(
        'ReactionsOrch',
        '💾 ISL stats loaded from Single Note View'
      );
      return {
        replies: countVisibleReplies(cached.replyEvents),
        reposts: cached.repostEvents.length,
        quotedReposts: cached.quotedEvents.length,
        likes: cached.reactionEvents.length,
        zaps: calculateTotalZapSats(cached.zapEvents),
        lastUpdated: cached.lastUpdated,
      };
    }
    return null;
  }

  /**
   * Get detailed stats for a note (with full event arrays)
   * Used by Analytics Modal to show detailed breakdowns
   * @param noteId - The note ID (addressable identifier or event ID)
   * @param eventId - Optional event ID for long-form articles (to search both #a and #e)
   */
  /**
   * Non-fetching cache read for instant UI: returns the cached detailed stats
   * for a note WITHOUT hitting relays (any freshness). Used by the SNV
   * zaps/likes list so rendering never waits on a slow relay fetch —
   * optimistic lifecycle rows render immediately; a background
   * getDetailedStats refresh re-renders once fresh data lands. Null if
   * nothing is cached.
   */
  public peekDetailedStats(noteId: string): DetailedStats | null {
    if (!this.isValidNoteId(noteId)) return null;
    return this.detailedStatsCache.get(noteId) ?? null;
  }

  public async getDetailedStats(
    noteId: string,
    eventId?: string
  ): Promise<DetailedStats> {
    // Validate noteId - must be 64-char hex OR naddr (long-form)
    // Skip synthetic IDs like "mutual-mutual_unfollow-..."
    if (!this.isValidNoteId(noteId)) {
      return {
        replyEvents: [],
        repostEvents: [],
        quotedEvents: [],
        reactionEvents: [],
        zapEvents: [],
        lastUpdated: Date.now(),
      };
    }

    // For long-form articles: cache event ID if provided
    if (eventId && this.isLongFormArticle(noteId)) {
      this.articleEventIdCache.set(noteId, eventId);
    }

    // Check cache first
    const cached = this.detailedStatsCache.get(noteId);
    if (cached && Date.now() - cached.lastUpdated < this.cacheDuration) {
      this.systemLogger.info(
        'ReactionsOrch',
        '💾 Detailed stats loaded from cache'
      );
      return cached;
    }

    // If already fetching, wait for that request
    if (this.fetchingDetailedStats.has(noteId)) {
      this.systemLogger.info('ReactionsOrch', '⏳ Detailed stats loading...');
      return this.fetchingDetailedStats.get(noteId)!;
    }

    // For long-form articles: get cached eventId if not provided
    const articleEventId = this.isLongFormArticle(noteId)
      ? eventId || this.articleEventIdCache.get(noteId)
      : undefined;

    // Start new fetch
    const fetchPromise = this.fetchDetailedStatsFromRelays(
      noteId,
      articleEventId
    );
    this.fetchingDetailedStats.set(noteId, fetchPromise);

    try {
      const stats = await fetchPromise;
      this.detailedStatsCache.set(noteId, stats);
      this.ensureEvictionTimer();
      return stats;
    } finally {
      this.fetchingDetailedStats.delete(noteId);
    }
  }

  // ── Micro-batch queue for per-note state checks ─────────────────────────
  // The ISL like/repost icon state (hasUserLiked / hasUserReposted) used to
  // call getDetailedStats per mounted card — the "every mounted note fires a
  // reactions REQ to every read relay" anti-pattern relays ban for (200
  // REQ/10s per-IP caps). ensureStatsBatched coalesces concurrent checks
  // within a 75ms window into ONE batchFetchStats round-trip (5 #e-filters
  // in a single REQ for up to 50 ids), shares in-flight per-note fetches
  // (SNV), and resolves instantly off fresh cache. Timelines, notifications
  // and bookmark lists all funnel through here.

  private stateCheckQueue: Array<{ noteId: string; resolve: () => void }> = [];
  private queuedStateChecks: Map<string, Promise<void>> = new Map();
  private stateCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly STATE_CHECK_DEBOUNCE_MS = 75;
  private static readonly STATE_CHECK_CHUNK_SIZE = 50;

  /**
   * Ensure detailed stats exist for a note WITHOUT the per-note
   * 4-subscription fetch. Cache hit (fresh) resolves immediately; an
   * in-flight per-note fetch is shared; everything else joins the current
   * micro-batch window. Articles (addressable ids) can't batch (#a-filters)
   * and fall through to the regular per-note path.
   */
  public ensureStatsBatched(noteId: string): Promise<void> {
    if (!this.isValidNoteId(noteId)) return Promise.resolve();

    const cached = this.detailedStatsCache.get(noteId);
    if (cached && Date.now() - cached.lastUpdated < this.cacheDuration) {
      return Promise.resolve();
    }

    // An in-flight per-note fetch (SNV etc.) fills the cache — share it
    // instead of racing a batch REQ against it.
    const inflight = this.fetchingDetailedStats.get(noteId);
    if (inflight) return inflight.then(() => undefined);

    if (this.isLongFormArticle(noteId)) {
      return this.getDetailedStats(
        noteId,
        this.articleEventIdCache.get(noteId)
      ).then(() => undefined);
    }

    const existing = this.queuedStateChecks.get(noteId);
    if (existing) return existing;

    const promise = new Promise<void>(resolve => {
      this.stateCheckQueue.push({ noteId, resolve });
    });
    this.queuedStateChecks.set(noteId, promise);

    if (this.stateCheckTimer === null) {
      this.stateCheckTimer = setTimeout(() => {
        void this.flushStateCheckQueue();
      }, ReactionsOrchestrator.STATE_CHECK_DEBOUNCE_MS);
    }

    return promise;
  }

  /** Drain the micro-batch window into chunked batchFetchStats calls. */
  private async flushStateCheckQueue(): Promise<void> {
    this.stateCheckTimer = null;
    const entries = this.stateCheckQueue.splice(0);
    this.queuedStateChecks.clear();
    if (entries.length === 0) return;

    // Ids that grew an in-flight per-note fetch while queued: share that
    // fetch instead of double-fetching them in the batch.
    const batchIds: string[] = [];
    const inflightWaits: Promise<void>[] = [];
    for (const { noteId } of entries) {
      const inflight = this.fetchingDetailedStats.get(noteId);
      if (inflight) inflightWaits.push(inflight.then(() => undefined));
      else batchIds.push(noteId);
    }

    try {
      for (
        let i = 0;
        i < batchIds.length;
        i += ReactionsOrchestrator.STATE_CHECK_CHUNK_SIZE
      ) {
        await this.batchFetchStats(
          batchIds.slice(i, i + ReactionsOrchestrator.STATE_CHECK_CHUNK_SIZE)
        );
      }
      await Promise.all(inflightWaits);
    } catch {
      // Batch failure resolves the waiters anyway — the state check then
      // reads whatever cache exists and defaults to "not interacted".
    } finally {
      entries.forEach(entry => entry.resolve());
    }
  }

  /**
   * Reset fetch counter (called when entering SNV)
   */
  public resetFetchCounter(): void {
    this.fetchCounter = 0;
  }

  // (calculateTotalZaps removed — use the shared, retry-deduping
  // calculateTotalZapSats from interactionMerge.ts; one payment = one
  // bolt11 = counted once)

  /**
   * Fetch detailed stats from relays (all types in parallel, full events)
   * SINGLE SOURCE OF TRUTH - both ISL and Analytics Modal use this
   * @param noteId - The note ID (addressable identifier or event ID)
   * @param articleEventId - For long-form articles only: event ID to search both #a and #e
   */
  private async fetchDetailedStatsFromRelays(
    noteId: string,
    articleEventId?: string
  ): Promise<DetailedStats> {
    // Increment counter and determine context
    this.fetchCounter++;
    const isOriginalNote = this.fetchCounter === 1;

    // Build context message with username for original note
    let fetchingMessage: string;
    let readyMessage: string;

    if (isOriginalNote) {
      const authorPubkey = this.authorPubkeyCache.get(noteId);
      if (authorPubkey) {
        const profileService = UserProfileService.getInstance();
        const username = profileService.getUsername(authorPubkey);
        if (username) {
          const displayName =
            username.length > 10 ? `${username.substring(0, 10)}..` : username;
          fetchingMessage = `📊 Fetching interaction stats from relays for ${displayName}'s note...`;
          readyMessage = `📊 Interaction stats ready for ${displayName}'s note`;
        } else {
          fetchingMessage =
            '📊 Fetching interaction stats from relays for this note...';
          readyMessage = '📊 Interaction stats ready for this note';
        }
      } else {
        fetchingMessage =
          '📊 Fetching interaction stats from relays for this note...';
        readyMessage = '📊 Interaction stats ready for this note';
      }
    } else {
      const replyNum = this.fetchCounter - 1;
      fetchingMessage = `📊 Fetching interaction stats from relays for reply #${replyNum}`;
      readyMessage = `Interaction stats for reply #${replyNum}: Loaded ✅`;
    }

    this.systemLogger.info('ReactionsOrch', fetchingMessage);

    const detailedStats: DetailedStats = {
      replyEvents: [],
      repostEvents: [],
      quotedEvents: [],
      reactionEvents: [],
      zapEvents: [],
      lastUpdated: Date.now(),
    };

    // Fetch all interaction types in parallel
    const [reactions, reposts, replies, zaps] = await Promise.all([
      this.fetchReactionEvents(noteId, articleEventId),
      this.fetchRepostEvents(noteId, articleEventId),
      this.fetchReplyEvents(noteId, articleEventId),
      this.fetchZapEvents(noteId, articleEventId),
    ]);

    // Remote NIP-09 deletions: sweep the fetched interactions so likes,
    // reposts, quotes, replies and zaps their authors took back (kind 5)
    // never reach the stats. Own deletions are already blocked via tombstones.
    const remoteDeleted = await this.sweepRemoteDeletions([
      ...reactions,
      ...reposts.regular,
      ...reposts.quoted,
      ...replies,
      ...zaps,
    ]);
    if (remoteDeleted.size > 0) {
      this.systemLogger.info(
        'ReactionsOrch',
        `Removed ${remoteDeleted.size} taken-back interaction(s)`
      );
    }

    // Block filter: events deleted by the user (own tombstones) or taken back
    // by their author (remote NIP-09, discovered above) must never return via
    // a fresh fetch while slow relays keep serving them.
    const notBlocked = (events: NostrEvent[]) =>
      events.filter(e => !e.id || !this.blockedInteractionIds.has(e.id));

    detailedStats.reactionEvents = notBlocked(reactions);
    detailedStats.repostEvents = notBlocked(reposts.regular);
    detailedStats.quotedEvents = notBlocked(reposts.quoted);
    detailedStats.replyEvents = notSusReplies(notBlocked(replies));
    detailedStats.zapEvents = notBlocked(zaps);

    this.systemLogger.info('ReactionsOrch', readyMessage);

    return detailedStats;
  }

  /**
   * Count kind:1111 comments replying to each of the given zap (kind:9735)
   * event ids. One batched fetch across all zap ids (a single relay round-trip),
   * grouped by which zap each comment references. Muted authors are excluded,
   * mirroring the thread render. Returns a Map zapId → comment count; zaps with
   * no comments are simply absent.
   */
  public async getZapReplyCounts(
    zapIds: string[]
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const ids = zapIds.filter(Boolean);
    if (ids.length === 0) return counts;

    const idSet = new Set(ids);
    const relays = await this.getReactionFetchRelays();
    // Reply-to-zap comments carry the zap id in a lowercase e (parent) and an
    // uppercase E (root) tag — fetch both so the count is complete.
    const filters: NDKFilter[] = [
      { kinds: [1111], '#e': ids },
      { kinds: [1111], '#E': ids },
    ];

    const events = await this.transport.fetch(
      relays,
      filters,
      5000,
      false,
      'ZapReplyCounts'
    );

    const seen = new Set<string>();
    for (const event of events) {
      if (!event.id || seen.has(event.id)) continue;
      if (isUserMuted(event.pubkey).any) continue;
      const zapId = event.tags.find(
        t => (t[0] === 'e' || t[0] === 'E') && !!t[1] && idSet.has(t[1])
      )?.[1];
      if (!zapId) continue;
      seen.add(event.id);
      counts.set(zapId, (counts.get(zapId) ?? 0) + 1);
    }

    return counts;
  }

  /**
   * Build NDK filters for fetching interaction events
   * Handles both normal notes (#e tag) and long-form articles (#a and #e tags)
   */
  private buildFilters(
    kinds: number[],
    noteId: string,
    articleEventId?: string
  ): NDKFilter[] {
    const filters: NDKFilter[] = [];
    const isArticle = this.isLongFormArticle(noteId);

    if (isArticle) {
      filters.push({ kinds, '#a': [noteId] });
      if (articleEventId) {
        filters.push({ kinds, '#e': [articleEventId] });
      }
    } else {
      filters.push({ kinds, '#e': [noteId] });
    }

    return filters;
  }

  /**
   * Build NDK filters specifically for reply counting (kind:1 NIP-10 + kind:1111 NIP-22).
   * Adds uppercase root-tag variants (#E / #A) on top of the regular parent-tag filters
   * so that nested NIP-22 replies (which reference the root via uppercase tags) count
   * toward the original note's total — not just direct replies.
   */
  private buildReplyFilters(
    kinds: number[],
    noteId: string,
    articleEventId?: string
  ): NDKFilter[] {
    const filters: NDKFilter[] = this.buildFilters(
      kinds,
      noteId,
      articleEventId
    );
    const isArticle = this.isLongFormArticle(noteId);

    if (isArticle) {
      filters.push({ kinds, '#A': [noteId] });
      if (articleEventId) {
        filters.push({ kinds, '#E': [articleEventId] });
      }
    } else {
      filters.push({ kinds, '#E': [noteId] });
    }

    return filters;
  }

  /**
   * Resolve the relay set to query for reactions / reposts / replies
   * targeting a given note. Same problem as
   * `NotificationsOrchestrator.getReadRelays`: reactors are unknown in
   * advance, and unioning every follow's outbound-set explodes the
   * browser's WebSocket-per-origin limit.
   *
   * Bounded set: own NIP-65 read-relays + aggregator-relays. Covers
   * mainstream reactors; misses the private-relay-only-reactor edge
   * case (accepted gap, mirrors Amethyst behaviour).
   */
  private async getReactionFetchRelays(): Promise<string[]> {
    const relayConfig = RelayConfig.getInstance();
    const set = new Set<string>(this.transport.getReadRelays());
    relayConfig.getAggregatorRelays().forEach((r: string) => set.add(r));
    return [...set];
  }

  /**
   * One-shot subscription that closes on the FIRST EOSE (or on the timeout).
   * Relay-friendly: the previous pattern only closed on the timeout path, so
   * every stats fetch leaked one open subscription per relay until the next
   * page reload. Closing on first EOSE is result-neutral — events arriving
   * after the first relay's EOSE already never made it into the resolved
   * buckets (the sweep + cache write run synchronously after the await).
   */
  private subscribeUntilEose<T>(
    relays: string[],
    filters: NDKFilter[],
    onEvent: (event: NostrEvent) => void,
    timeoutMs: number,
    getResult: () => T
  ): Promise<T> {
    return new Promise(resolve => {
      let settled = false;
      let closer: { close: () => void } | null = null;
      let timeout: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        try {
          closer?.close();
        } catch {
          /* ignore */
        }
        resolve(getResult());
      };

      void this.transport
        .subscribe(relays, filters, {
          onEvent,
          onEose: () => finish(),
        })
        .then(sub => {
          if (settled) {
            try {
              sub.close();
            } catch {
              /* ignore */
            }
            return;
          }
          closer = sub;
          timeout = setTimeout(finish, timeoutMs);
        })
        .catch(() => finish());
    });
  }

  /**
   * Fetch reaction events (kind 7) - returns full events for Analytics Modal
   * Per NIP-25: ALL content values are valid (emojis, +, -, custom emoji)
   *
   * NORMAL NOTES: Search #e tag only (unchanged behavior)
   * LONG-FORM ARTICLES: Search BOTH #a and #e tags (some clients use event ID)
   */
  private async fetchReactionEvents(
    noteId: string,
    articleEventId?: string
  ): Promise<NostrEvent[]> {
    const reactions: NostrEvent[] = [];
    const seenAuthors = new Set<string>();
    const relays = await this.getReactionFetchRelays();
    const filters = this.buildFilters([7], noteId, articleEventId);

    return this.subscribeUntilEose(
      relays,
      filters,
      (event: NostrEvent) => {
        // Only store one reaction per author (latest one)
        // Accept ALL reactions per NIP-25 (any emoji or content value)
        if (!seenAuthors.has(event.pubkey)) {
          reactions.push(event);
          seenAuthors.add(event.pubkey);
        }
      },
      5000,
      () => reactions
    );
  }

  /**
   * Fetch the reaction-on-reaction tree rooted at the given kind:7 event ids.
   * Walks the tree breadth-first: each round fetches the kind:7 events whose
   * `e`-tag points at a node discovered in the previous round. Returns a map
   * from a parent event-id to its direct child reactions. Cycle- and
   * depth-guarded so a malicious relay can't loop us forever.
   */
  public async fetchReactionTree(
    rootEventIds: string[]
  ): Promise<Map<string, NostrEvent[]>> {
    const tree = new Map<string, NostrEvent[]>();
    const roots = [...new Set(rootEventIds)].filter(Boolean);
    if (roots.length === 0) return tree;

    const relays = await this.getReactionFetchRelays();
    const seenEventIds = new Set<string>();
    let frontier = roots;
    const MAX_DEPTH = 20;

    for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
      const frontierSet = new Set(frontier);
      const children = await this.fetchChildReactions(relays, frontier);
      const nextFrontier: string[] = [];

      for (const event of children) {
        if (!event.id || seenEventIds.has(event.id)) continue;
        // The parent is the e-tag pointing at a node from the current frontier.
        // Every frontier id is a kind:7 event, so any kind:7 tagging it is by
        // definition a reaction-on-reaction — no false positives from note-likes.
        const parentId = event.tags.find(
          t => t[0] === 'e' && !!t[1] && frontierSet.has(t[1])
        )?.[1];
        if (!parentId) continue;
        seenEventIds.add(event.id);
        const bucket = tree.get(parentId) ?? [];
        bucket.push(event);
        tree.set(parentId, bucket);
        nextFrontier.push(event.id);
      }
      frontier = nextFrontier;
    }
    return tree;
  }

  /**
   * One breadth-first hop: fetch every kind:7 whose `e`-tag references any of
   * the given event ids. Deduplicated by event-id (a relay may echo an event).
   */
  private fetchChildReactions(
    relays: string[],
    eventIds: string[]
  ): Promise<NostrEvent[]> {
    const results: NostrEvent[] = [];
    const seen = new Set<string>();
    const filters: NDKFilter[] = [{ kinds: [7], '#e': eventIds }];

    return this.subscribeUntilEose(
      relays,
      filters,
      (event: NostrEvent) => {
        if (event.id && !seen.has(event.id)) {
          seen.add(event.id);
          results.push(event);
        }
      },
      5000,
      () => results
    );
  }

  /**
   * Fetch repost events - returns separate arrays for regular/quoted
   * Regular reposts: kind:6 with #e or #a tag
   * Quoted reposts: kind:1 with #q tag
   *
   * NORMAL NOTES: Search #e and #q tags only (unchanged behavior)
   * LONG-FORM ARTICLES: Search BOTH #a and #e tags, #q uses event ID
   */
  private async fetchRepostEvents(
    noteId: string,
    articleEventId?: string
  ): Promise<{ regular: NostrEvent[]; quoted: NostrEvent[] }> {
    const regular: NostrEvent[] = [];
    const quoted: NostrEvent[] = [];
    const regularAuthors = new Set<string>();
    const quotedAuthors = new Set<string>();
    const relays = await this.getReactionFetchRelays();

    const isArticle = this.isLongFormArticle(noteId);

    // Build filters - reposts need special handling for #q tag
    const filters: NDKFilter[] = this.buildFilters(
      [6, 16],
      noteId,
      articleEventId
    );

    // Add quoted repost filters (#q tag)
    if (isArticle) {
      if (articleEventId) {
        filters.push({ kinds: [1], '#q': [articleEventId] });
      }
    } else {
      filters.push({ kinds: [1], '#q': [noteId] });
    }

    return this.subscribeUntilEose(
      relays,
      filters,
      (event: NostrEvent) => {
        if (event.kind === 6 || event.kind === 16) {
          if (!regularAuthors.has(event.pubkey)) {
            regularAuthors.add(event.pubkey);
            regular.push(event);
          }
        } else if (event.kind === 1) {
          if (!quotedAuthors.has(event.pubkey)) {
            quotedAuthors.add(event.pubkey);
            quoted.push(event);
          }
        }
      },
      5000,
      () => ({ regular, quoted })
    );
  }

  /**
   * Fetch reply events (kind 1) - returns full events for Analytics Modal
   * COUNTS ALL REPLIES including nested (replies to replies)
   * A reply references our note with ANY e-tag (root, reply, or mention) or a-tag
   *
   * NORMAL NOTES: Search #e tag only (unchanged behavior)
   * LONG-FORM ARTICLES: Search BOTH #a and #e tags
   */
  private async fetchReplyEvents(
    noteId: string,
    articleEventId?: string
  ): Promise<NostrEvent[]> {
    const replies: NostrEvent[] = [];
    const seenReplyIds = new Set<string>();
    const relays = await this.getReactionFetchRelays();
    const isArticle = this.isLongFormArticle(noteId);
    // Include kind:1 (NIP-10 replies) AND kind:1111 (NIP-22 comments).
    // NIP-22 is mandatory for replies to addressable events (articles, NIP-34 Git
    // events) and increasingly used for kind:1 replies as well.
    //
    // Filter on BOTH lowercase and uppercase root tags so the count includes
    // direct + nested replies. NIP-22 nested replies reference the parent via
    // lowercase (e/a) and the root via uppercase (E/A) — without #E/#A the count
    // would only show direct replies.
    const filters = this.buildReplyFilters([1, 1111], noteId, articleEventId);

    return this.subscribeUntilEose(
      relays,
      filters,
      (event: NostrEvent) => {
        if (!event.id || seenReplyIds.has(event.id)) return;

        // Verify the event actually references our note. Accept both lowercase
        // (parent — direct reply) and uppercase (root — nested NIP-22 reply) tags.
        const referencesNote = isArticle
          ? event.tags.some(
              tag =>
                ((tag[0] === 'a' || tag[0] === 'A') && tag[1] === noteId) ||
                (articleEventId &&
                  (tag[0] === 'e' || tag[0] === 'E') &&
                  tag[1] === articleEventId)
            )
          : event.tags.some(
              tag => (tag[0] === 'e' || tag[0] === 'E') && tag[1] === noteId
            );

        if (referencesNote) {
          replies.push(event);
          seenReplyIds.add(event.id);
        }
      },
      5000,
      () => replies
    );
  }

  /**
   * Fetch zap events (kind 9735) - returns full events for Analytics Modal
   *
   * NORMAL NOTES: Search #e tag only (unchanged behavior)
   * LONG-FORM ARTICLES: Search BOTH #a and #e tags
   */
  private async fetchZapEvents(
    noteId: string,
    articleEventId?: string
  ): Promise<NostrEvent[]> {
    const zaps: NostrEvent[] = [];
    const seenZapIds = new Set<string>();
    const relays = await this.getReactionFetchRelays();
    const filters = this.buildFilters([9735], noteId, articleEventId);

    return this.subscribeUntilEose(
      relays,
      filters,
      (event: NostrEvent) => {
        if (!event.id || seenZapIds.has(event.id)) return;

        const bolt11Tag = event.tags.find(tag => tag[0] === 'bolt11');
        if (bolt11Tag?.[1]) {
          zaps.push(event);
          seenZapIds.add(event.id);
        }
      },
      8000,
      () => zaps
    );
  }

  /**
   * Update cached stats for a note (used by SNV to correct reply count)
   * SNV counts all replies including nested, ReactionsOrchestrator only counts direct replies
   * NOTE: Only updates count-based fields, not the event arrays
   */
  public updateCachedStats(
    noteId: string,
    _updates: Partial<InteractionStats>
  ): void {
    const cached = this.detailedStatsCache.get(noteId);
    if (cached) {
      // Update lastUpdated timestamp when modifying stats
      cached.lastUpdated = Date.now();
      // NOTE: We don't modify event arrays - only the counts derived from getStats() will reflect updates
      this.detailedStatsCache.set(noteId, cached);
      this.ensureEvictionTimer();
    }
  }

  /**
   * Batch-fetch stats for multiple notes in a single relay round-trip.
   * Skips already-cached and invalid IDs. Articles (addressable events) are excluded
   * because they need #a-tag filters that can't be batched with normal #e-tag notes.
   */
  public async batchFetchStats(
    noteIds: string[]
  ): Promise<Map<string, InteractionStats>> {
    const result = new Map<string, InteractionStats>();

    const uncachedIds = noteIds.filter(id => {
      if (!this.isValidNoteId(id) || this.isLongFormArticle(id)) return false;
      const cached = this.getCachedStats(id);
      if (cached) {
        result.set(id, cached);
        return false;
      }
      return true;
    });

    if (uncachedIds.length === 0) return result;

    const relays = await this.getReactionFetchRelays();
    const collectors = new Map<string, DetailedStats>();
    for (const id of uncachedIds) {
      collectors.set(id, {
        replyEvents: [],
        repostEvents: [],
        quotedEvents: [],
        reactionEvents: [],
        zapEvents: [],
        lastUpdated: Date.now(),
      });
    }

    const filters: NDKFilter[] = [
      { kinds: [7], '#e': uncachedIds },
      { kinds: [6, 16], '#e': uncachedIds },
      { kinds: [1, 1111], '#e': uncachedIds },
      { kinds: [1], '#q': uncachedIds },
      { kinds: [9735], '#e': uncachedIds },
    ];

    await new Promise<void>(resolve => {
      const timeout = setTimeout(resolve, 8000);
      let settled = false;
      let closer: { close: () => void } | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          closer?.close();
        } catch {
          /* ignore */
        }
        resolve();
      };
      void this.transport
        .subscribe(relays, filters, {
          onEvent: (event: NostrEvent) => {
            // Block filter — deleted interactions never re-enter the buckets
            if (event.id && this.blockedInteractionIds.has(event.id)) return;
            const qTag = event.tags.find(
              tag => tag[0] === 'q' && collectors.has(tag[1]!)
            );
            if (qTag) {
              collectors.get(qTag[1]!)!.quotedEvents.push(event);
              return;
            }
            const eTag = event.tags.find(
              tag => tag[0] === 'e' && collectors.has(tag[1]!)
            );
            if (!eTag) return;
            const stats = collectors.get(eTag[1]!)!;
            if (event.kind === 7) stats.reactionEvents.push(event);
            else if (event.kind === 6 || event.kind === 16)
              stats.repostEvents.push(event);
            else if (event.kind === 1 || event.kind === 1111) {
              // Sus-spam authors' replies never enter the reply events
              // (the AnalyticsModal renders this array directly).
              if (!SusSpamService.getInstance().isSus(event.pubkey))
                stats.replyEvents.push(event);
            } else if (event.kind === 9735) stats.zapEvents.push(event);
          },
          onEose: () => finish(),
        })
        .then(sub => {
          if (settled) {
            try {
              sub.close();
            } catch {
              /* ignore */
            }
            return;
          }
          closer = sub;
        })
        .catch(finish);
    });

    // Remote NIP-09 deletions: sweep the collected interactions so timeline
    // counts honor likes/reposts their authors took back.
    const collected = [...collectors.values()].flatMap(stats => [
      ...stats.reactionEvents,
      ...stats.repostEvents,
      ...stats.quotedEvents,
      ...stats.replyEvents,
      ...stats.zapEvents,
    ]);
    const batchDeleted = await this.sweepRemoteDeletions(collected);
    if (batchDeleted.size > 0) {
      for (const stats of collectors.values()) {
        const drop = (events: NostrEvent[]) =>
          events.filter(e => !e.id || !batchDeleted.has(e.id));
        stats.reactionEvents = drop(stats.reactionEvents);
        stats.repostEvents = drop(stats.repostEvents);
        stats.quotedEvents = drop(stats.quotedEvents);
        stats.zapEvents = drop(stats.zapEvents);
      }
      this.systemLogger.info(
        'ReactionsOrch',
        `Removed ${batchDeleted.size} taken-back interaction(s) from batch stats`
      );
    }

    for (const [id, stats] of collectors) {
      this.detailedStatsCache.set(id, stats);
      this.ensureEvictionTimer();
      result.set(id, {
        replies: countVisibleReplies(stats.replyEvents),
        reposts: stats.repostEvents.length,
        quotedReposts: stats.quotedEvents.length,
        likes: stats.reactionEvents.length,
        zaps: calculateTotalZapSats(stats.zapEvents),
        lastUpdated: stats.lastUpdated,
      });
    }
    this.systemLogger.info(
      'ReactionsOrch',
      `📊 Batch stats loaded for ${collectors.size} notes`
    );
    return result;
  }

  /**
   * Clear cached stats for a note
   */
  public clearCache(noteId: string): void {
    this.systemLogger.warn(
      'ReactionsOrchestrator',
      `Detailed-stats cache CLEARED for ${noteId.slice(0, 12)}…`
    );
    this.detailedStatsCache.delete(noteId);
  }

  /**
   * Clear all cached stats
   */
  public clearAllCache(): void {
    this.detailedStatsCache.clear();
  }

  // ── Tombstones (removed own interactions) ──────────────────

  /** Load persisted tombstones for the current account. */
  private loadTombstones(): void {
    try {
      const list = PerAccountLocalStorage.getInstance().get<string[]>(
        StorageKeys.DELETED_INTERACTIONS,
        []
      );
      this.deletedInteractionIds = new Set(list);
    } catch {
      this.deletedInteractionIds = new Set();
    }
    this.rebuildBlockedInteractionIds();
  }

  /**
   * Tombstone interaction event ids (removed via NIP-09 by the user) and
   * persist the set (capped, FIFO) so deleted interactions stay gone across
   * restarts even while slow relays keep serving them.
   */
  public tombstoneInteractions(ids: string[]): void {
    if (ids.length === 0) return;
    for (const id of ids) this.deletedInteractionIds.add(id);
    const list = [...this.deletedInteractionIds];
    while (list.length > ReactionsOrchestrator.MAX_TOMBSTONES) list.shift();
    this.deletedInteractionIds = new Set(list);
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.DELETED_INTERACTIONS,
      list
    );
    this.rebuildBlockedInteractionIds();
  }

  /** Rebuild the combined block set (own tombstones ∪ remote deletions). */
  private rebuildBlockedInteractionIds(): void {
    if (this.remoteDeletedInteractionIds.size === 0) {
      this.blockedInteractionIds = this.deletedInteractionIds;
      return;
    }
    const merged = new Set(this.deletedInteractionIds);
    for (const id of this.remoteDeletedInteractionIds) merged.add(id);
    this.blockedInteractionIds = merged;
  }

  /**
   * Discover remote NIP-09 deletions among the given interaction events:
   * query kind 5 deletion events referencing their ids and tombstone the ones
   * whose author matches the deleted event's author (NIP-09 authorization —
   * a kind 5 from anyone else is ignored). Idempotent: already-known
   * deletions (own or remote) are not re-queried. Findings are remembered
   * in-memory so blocked interactions can never re-enter any bucket.
   *
   * Callers filter the affected buckets/counts with `blockedInteractionIds`
   * afterwards. Lives on a 5s transport.fetch — worst case it delays a
   * stats update by one relay round-trip.
   */
  public async sweepRemoteDeletions(
    events: NostrEvent[]
  ): Promise<Set<string>> {
    const authorById = new Map<string, string>();
    for (const event of events) {
      if (!event.id || !event.pubkey) continue;
      if (this.deletedInteractionIds.has(event.id)) continue;
      if (this.remoteDeletedInteractionIds.has(event.id)) continue;
      authorById.set(event.id, event.pubkey);
    }
    if (authorById.size === 0) return new Set();

    const allIds = [...authorById.keys()];
    const capped = allIds.slice(0, ReactionsOrchestrator.MAX_SWEEP_IDS);
    if (capped.length < allIds.length) {
      console.debug(
        `[ReactionsOrchestrator] Deletion sweep truncated: ${allIds.length} → ${capped.length} ids`
      );
    }
    const filters: NDKFilter[] = chunkIds(
      capped,
      ReactionsOrchestrator.SWEEP_CHUNK_SIZE
    ).map(ids => ({ kinds: [5], '#e': ids }));

    const relays = await this.getReactionFetchRelays();
    let deletionEvents: NostrEvent[];
    try {
      deletionEvents = await this.transport.fetch(
        relays,
        filters,
        5000,
        false,
        'DeletionSweep'
      );
    } catch (error) {
      // Sweep failure must never break the stats path — the next refetch retries.
      console.debug(
        '[ReactionsOrchestrator] Deletion sweep fetch failed — retrying on next refetch',
        error
      );
      return new Set();
    }
    if (!deletionEvents || deletionEvents.length === 0) return new Set();

    const deleted = new Set(
      extractRemoteDeletionIds(deletionEvents, authorById)
    );
    if (deleted.size === 0) return deleted;

    for (const id of deleted) this.remoteDeletedInteractionIds.add(id);
    // Cap the in-memory set (FIFO) so long sessions stay bounded.
    const list = [...this.remoteDeletedInteractionIds];
    while (list.length > ReactionsOrchestrator.MAX_REMOTE_DELETIONS) {
      list.shift();
    }
    this.remoteDeletedInteractionIds = new Set(list);
    this.rebuildBlockedInteractionIds();

    console.debug(
      `[ReactionsOrchestrator] Remote NIP-09 deletions discovered: ${deleted.size} of ${authorById.size} swept interaction(s)`
    );
    return deleted;
  }

  /**
   * Remove interaction events from the cached buckets of a note (optimistic
   * undo — the relay-side deletion may lag behind by minutes).
   */
  public removeInteractionsFromCache(noteId: string, eventIds: string[]): void {
    const cached = this.detailedStatsCache.get(noteId);
    if (!cached) return;
    const drop = new Set(eventIds);
    cached.reactionEvents = cached.reactionEvents.filter(
      e => !e.id || !drop.has(e.id)
    );
    cached.repostEvents = cached.repostEvents.filter(
      e => !e.id || !drop.has(e.id)
    );
    cached.quotedEvents = cached.quotedEvents.filter(
      e => !e.id || !drop.has(e.id)
    );
    cached.zapEvents = cached.zapEvents.filter(e => !e.id || !drop.has(e.id));
    cached.lastUpdated = Date.now();
  }

  /**
   * Add own interaction events to the cached buckets of a note (optimistic
   * publish — the relay echo may lag behind by seconds). Same id-dedup /
   * tombstone-aware classification as the live-stats path (interactionMerge),
   * so the later echo merges as a no-op.
   *
   * Create-if-missing mirrors startLiveStats: buckets built from the
   * optimistic event alone are marked UNFRESH (lastUpdated = 0) so the next
   * getDetailedStats performs a full refetch and converges.
   */
  public addInteractionsToCache(noteId: string, events: NostrEvent[]): void {
    if (!this.isValidNoteId(noteId) || events.length === 0) return;
    let cached = this.detailedStatsCache.get(noteId);
    const cacheWasAbsent = !cached;
    if (!cached) {
      cached = {
        replyEvents: [],
        repostEvents: [],
        quotedEvents: [],
        reactionEvents: [],
        zapEvents: [],
        lastUpdated: 0,
      };
      this.detailedStatsCache.set(noteId, cached);
    }
    mergeInteractionEvents(cached, events, noteId, this.blockedInteractionIds);
    if (!cacheWasAbsent) cached.lastUpdated = Date.now();
  }

  /**
   * Validate note ID format
   * Returns true for valid 64-char hex strings, naddr identifiers, or addressable identifiers
   * Returns false for synthetic IDs (e.g., "mutual-mutual_unfollow-...")
   */
  private isValidNoteId(noteId: string): boolean {
    if (!noteId) return false;

    // Valid 64-char hex string (event ID)
    if (/^[a-f0-9]{64}$/i.test(noteId)) return true;

    // Valid naddr (long-form article identifier, bech32 encoded)
    if (noteId.startsWith('naddr1')) return true;

    // Valid addressable identifier (kind:pubkey:d-tag format for long-form articles)
    // isLongFormArticle checks for colon presence
    return this.isLongFormArticle(noteId);
  }

  /**
   * Start live reactions polling for ISL
   * @param noteId - Note ID to watch for new reactions
   * @param callback - Called when reaction stats update
   * @param options - Polling configuration
   */
  public startLiveReactions(
    noteId: string,
    callback: (stats: InteractionStats) => void,
    options: LiveReactionsOptions = {}
  ): void {
    const interval = options.interval || 30000; // Default: 30s

    // Check if already polling
    if (this.reactionIntervals.has(noteId)) {
      this.systemLogger.warn(
        'ReactionsOrchestrator',
        `Already polling reactions for ${noteId}`
      );
      return;
    }

    // Initialize timestamp
    this.lastReactionFetch.set(noteId, Math.floor(Date.now() / 1000));

    this.systemLogger.info(
      'ReactionsOrchestrator',
      `Live reactions started for ${noteId} (${interval}ms interval)`
    );

    // Start polling
    const intervalId = window.setInterval(async () => {
      await this.pollReactions(noteId, callback);
    }, interval);

    this.reactionIntervals.set(noteId, intervalId);
  }

  /**
   * Poll for new reactions since last fetch
   * NORMAL NOTES: Poll #e tag only (unchanged)
   * LONG-FORM ARTICLES: Poll both #a and #e tags
   */
  private async pollReactions(
    noteId: string,
    callback: (stats: InteractionStats) => void
  ): Promise<void> {
    const lastFetch = this.lastReactionFetch.get(noteId);
    if (!lastFetch) {
      this.systemLogger.warn(
        'ReactionsOrchestrator',
        `No last fetch timestamp for ${noteId}`
      );
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    const relays = await this.getReactionFetchRelays();

    const isArticle = this.isLongFormArticle(noteId);
    const articleEventId = isArticle
      ? this.articleEventIdCache.get(noteId)
      : undefined;

    // Build filters based on note type
    const filters: NDKFilter[] = [];

    if (isArticle) {
      // LONG-FORM ARTICLE: Poll both #a and #e
      filters.push({
        kinds: [7, 9735, 6, 16],
        '#a': [noteId],
        since: lastFetch,
        until: now,
      });
      if (articleEventId) {
        filters.push({
          kinds: [7, 9735, 6, 16],
          '#e': [articleEventId],
          since: lastFetch,
          until: now,
        });
      }
    } else {
      // NORMAL NOTE: Poll #e only (unchanged)
      filters.push({
        kinds: [7, 9735, 6, 16],
        '#e': [noteId],
        since: lastFetch,
        until: now,
      });
    }

    try {
      const newReactions = await this.transport.fetch(
        relays,
        filters,
        5000,
        false,
        'ReactionsOrch'
      );

      if (newReactions.length > 0) {
        this.systemLogger.info(
          'ReactionsOrchestrator',
          `Polled ${newReactions.length} new interactions for ${noteId}`
        );

        // Update cache: id-based dedup + kind/tag classification, identical to
        // the live-stats subscription (interactionMerge) and the initial
        // detailed-stats fetch — multiple emojis from one author DO appear.
        const cached = this.detailedStatsCache.get(noteId);
        this.systemLogger.info(
          'ReactionsOrchestrator',
          `Polled interactions — cache ${cached ? `has ${cached.reactionEvents.length} reactions` : 'MISSING'}`
        );
        if (cached) {
          // Merge first, then check the newcomers for remote NIP-09
          // take-backs — a like→unlike race inside one poll window must
          // never produce a visible interaction.
          const idsBefore = new Set(
            [
              ...cached.reactionEvents,
              ...cached.repostEvents,
              ...cached.quotedEvents,
              ...cached.zapEvents,
            ]
              .map(e => e.id)
              .filter((id): id is string => !!id)
          );
          mergeInteractionEvents(
            cached,
            newReactions,
            noteId,
            this.blockedInteractionIds
          );
          const arrived = newReactions.filter(
            e => e.id && !idsBefore.has(e.id)
          );
          if (arrived.length > 0) {
            const remoteDeleted = await this.sweepRemoteDeletions(arrived);
            if (remoteDeleted.size > 0) {
              const drop = (events: NostrEvent[]) =>
                events.filter(e => !e.id || !remoteDeleted.has(e.id));
              cached.reactionEvents = drop(cached.reactionEvents);
              cached.repostEvents = drop(cached.repostEvents);
              cached.quotedEvents = drop(cached.quotedEvents);
              cached.zapEvents = drop(cached.zapEvents);
              this.systemLogger.info(
                'ReactionsOrch',
                `Removed ${remoteDeleted.size} taken-back interaction(s)`
              );
            }
          }

          cached.lastUpdated = Date.now();

          // Calculate updated stats and notify callback
          const stats: InteractionStats = {
            replies: countVisibleReplies(cached.replyEvents),
            reposts: cached.repostEvents.length,
            quotedReposts: cached.quotedEvents.length,
            likes: cached.reactionEvents.length,
            zaps: calculateTotalZapSats(cached.zapEvents),
            lastUpdated: cached.lastUpdated,
          };

          callback(stats);
        }
      }

      // Update timestamp
      this.lastReactionFetch.set(noteId, now);
    } catch (error) {
      this.systemLogger.error(
        'ReactionsOrchestrator',
        `Polling failed: ${String(error)}`
      );
    }
  }

  /**
   * Stop live reactions polling
   * @param noteId - Note ID to stop watching
   */
  public stopLiveReactions(noteId: string): void {
    const intervalId = this.reactionIntervals.get(noteId);
    if (!intervalId) {
      this.systemLogger.warn(
        'ReactionsOrchestrator',
        `No polling interval found for ${noteId}`
      );
      return;
    }

    clearInterval(intervalId);
    this.reactionIntervals.delete(noteId);
    this.lastReactionFetch.delete(noteId);

    this.systemLogger.info(
      'ReactionsOrchestrator',
      `Live reactions stopped for ${noteId}`
    );
  }

  /**
   * Live stats subscription (real-time, NDK pool): reactions (7), zap receipts
   * (9735) and reposts/quotes (6/16) referencing this note via #e (hex) or
   * #a/#A (addressable). Each arriving event merges into the detailed stats
   * cache (same classification as the 30s poll — interactionMerge) and fires
   * the callback. Restart-safe; MUST be stopped via stopLiveStats (SNV
   * teardown), otherwise the subscription leaks.
   */
  public startLiveStats(
    noteId: string,
    onStats: (stats: InteractionStats) => void,
    onQuotedRepost?: (event: NostrEvent) => void
  ): void {
    if (this.liveStatSubscriptions.has(noteId)) {
      this.systemLogger.warn(
        'ReactionsOrchestrator',
        `Live stats already subscribed to ${noteId}, restarting`
      );
      this.stopLiveStats(noteId);
    }

    const relays = this.transport.getReadRelays();
    const subId = `live-stats-${noteId}`;
    const isAddressable = noteId.includes(':');
    const kinds = [7, 9735, 6, 16];
    const since = Math.floor(Date.now() / 1000);

    const filters: NDKFilter[] = isAddressable
      ? [
          { kinds, '#a': [noteId], since },
          { kinds, '#A': [noteId], since },
        ]
      : [{ kinds, '#e': [noteId], since }];

    // Long-form articles also collect reactions/zaps via the hex event id
    const articleEventId = this.isLongFormArticle(noteId)
      ? this.articleEventIdCache.get(noteId)
      : undefined;
    if (isAddressable && articleEventId) {
      filters.push({ kinds, '#e': [articleEventId], since });
    }

    void this.transport.subscribeLive(relays, filters, subId, event => {
      // Security: NDK does not reliably verify subscription events — zap
      // receipts are money-relevant, so verify before merging. Zapper retries
      // with broken signatures must never reach the stats (duplicate rows).
      if (event.kind === 9735) {
        const verification =
          SignatureVerificationService.getInstance().verifyEvent(event);
        if (!verification.valid) {
          diagLog('wallet', 'Invalid zap receipt rejected (live stats)', {
            noteId,
            eventId: event.id?.slice(0, 16),
            error: verification.error,
          });
          return;
        }
      }

      let cached = this.detailedStatsCache.get(noteId);
      const cacheWasAbsent = !cached;
      if (!cached) {
        // The initial detailed-stats fetch may still be in flight when the
        // first interaction arrives (fast reactors) — create the buckets now
        // instead of dropping the event.
        cached = {
          replyEvents: [],
          repostEvents: [],
          quotedEvents: [],
          reactionEvents: [],
          zapEvents: [],
          lastUpdated: Date.now(),
        };
        this.detailedStatsCache.set(noteId, cached);
        this.ensureEvictionTimer();
        this.systemLogger.info(
          'ReactionsOrchestrator',
          'Live-stats cache was EMPTY — created fresh buckets'
        );
      }

      const isQuote =
        event.kind === 6 &&
        event.tags.some(t => (t[0] === 'q' || t[0] === 'a') && t[1] === noteId);

      mergeInteractionEvents(
        cached,
        [event],
        noteId,
        this.blockedInteractionIds
      );
      cached.lastUpdated = Date.now();
      // A cache rebuilt from the live echo holds only the just-arrived event —
      // mark it UNFRESH so the next getDetailedStats performs a full refetch
      // and wiped interactions heal within seconds instead of persisting.
      if (cacheWasAbsent) cached.lastUpdated = 0;

      this.systemLogger.info(
        'ReactionsOrchestrator',
        `Live-stats echo merged — reactions now: ${cached.reactionEvents.length}`
      );

      onStats({
        replies: countVisibleReplies(cached.replyEvents),
        reposts: cached.repostEvents.length,
        quotedReposts: cached.quotedEvents.length,
        likes: cached.reactionEvents.length,
        zaps: calculateTotalZapSats(cached.zapEvents),
        lastUpdated: cached.lastUpdated,
      });

      if (isQuote && onQuotedRepost) onQuotedRepost(event);
    });

    this.liveStatSubscriptions.set(noteId, subId);
    this.systemLogger.info(
      'ReactionsOrchestrator',
      `Live stats started for ${noteId}`
    );
  }

  public stopLiveStats(noteId: string): void {
    const subId = this.liveStatSubscriptions.get(noteId);
    if (!subId) {
      this.systemLogger.warn(
        'ReactionsOrchestrator',
        `No live stats subscription for ${noteId}`
      );
      return;
    }

    this.transport.unsubscribeLive(subId);
    this.liveStatSubscriptions.delete(noteId);
    this.systemLogger.info(
      'ReactionsOrchestrator',
      `Live stats stopped for ${noteId}`
    );
  }

  // Orchestrator interface implementations (unused for now, required by base class)

  public onui(_data: unknown): void {
    // Handle UI actions (future: real-time subscriptions)
  }

  public onopen(_relay: string): void {
    // Silent operation
  }

  public onmessage(_relay: string, _event: NostrEvent): void {
    // Handle incoming events from subscriptions (future: live updates)
  }

  public onerror(relay: string, error: Error): void {
    this.systemLogger.error(
      'ReactionsOrchestrator',
      `Relay error (${relay}): ${error.message}`
    );
  }

  public onclose(_relay: string): void {
    // Silent operation
  }

  public override destroy(): void {
    // Stop eviction timer
    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = null;
    }

    // Stop all polling intervals before cleanup
    this.reactionIntervals.forEach((intervalId, noteId) => {
      clearInterval(intervalId);
      this.systemLogger.info(
        'ReactionsOrchestrator',
        `Stopped polling for ${noteId}`
      );
    });
    this.reactionIntervals.clear();
    this.lastReactionFetch.clear();

    // Tear down all live stats subscriptions (NDK pool)
    this.liveStatSubscriptions.forEach(subId => {
      this.transport.unsubscribeLive(subId);
    });
    this.liveStatSubscriptions.clear();

    this.detailedStatsCache.clear();
    this.fetchingDetailedStats.clear();

    // Micro-batch queue: resolve waiters (they read empty/default state) and
    // clear the pending timer so nothing fires post-destroy.
    if (this.stateCheckTimer !== null) {
      clearTimeout(this.stateCheckTimer);
      this.stateCheckTimer = null;
    }
    this.stateCheckQueue.forEach(entry => entry.resolve());
    this.stateCheckQueue = [];
    this.queuedStateChecks.clear();

    this.authorPubkeyCache.clear();
    this.articleEventIdCache.clear();
    super.destroy();
    this.systemLogger.info('ReactionsOrchestrator', 'Destroyed');
  }
}
