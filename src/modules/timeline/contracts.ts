import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type {
  FeedLoadRequest,
  FeedLoadResult,
  NewNotesInfo,
} from '../../services/orchestration/FeedOrchestrator';

export type { FeedLoadRequest, FeedLoadResult, NewNotesInfo };

export type NewNotesCallback = (info: NewNotesInfo) => void;

export interface TimelineModuleApi {
  loadInitialFeed(request: FeedLoadRequest): Promise<FeedLoadResult>;
  /**
   * Instant cache paint: same request, but served from the LOCAL NDK
   * cache only (no network). Works for TV and PV alike — the network load
   * (loadInitialFeed / loadProfileDirect) runs afterwards and merges.
   * Returns null when the cache has nothing usable — caller then falls back
   * to loadInitialFeed (network).
   */
  loadInitialFeedFromCache(
    request: FeedLoadRequest
  ): Promise<FeedLoadResult | null>;
  loadMore(
    request: FeedLoadRequest & { until: number }
  ): Promise<FeedLoadResult>;
  /** "Last notes per follow": the newest qualifying kind-1 note of each author, newest-author-first.
   * `specificRelay` pins every per-author batch REQ to that single relay (shared relay filter). */
  loadLatestPerAuthor(
    pubkeys: string[],
    includeReplies: boolean,
    applyWordFilter: boolean,
    specificRelay?: string
  ): Promise<NostrEvent[]>;
  getLoadedNote(eventId: string): NostrEvent | null;
  hasLoadedNote(eventId: string): boolean;
  registerNotes(events: NostrEvent[]): void;
  clearCache(): void;

  // Polling
  startPolling(
    followingPubkeys: string[],
    lastLoadedTimestamp: number,
    callback: NewNotesCallback,
    includeReplies?: boolean,
    delayMs?: number,
    specificRelay?: string | null,
    exemptFromMuteFilter?: string,
    applyWordFilter?: boolean,
    includeOwnWebComments?: boolean,
    /** The view's source kind — kind-7 reactions join the poll only for the following feed (TV). */
    sourceKind?: 'following' | 'authors'
  ): void;
  stopPolling(): void;
  getPolledEvents(): NostrEvent[];
  resetPollingTimestamp(newTimestamp: number): void;
  pollOnce(
    followingPubkeys: string[],
    newestTimestamp: number,
    includeReplies: boolean,
    specificRelay: string | null,
    exemptFromMuteFilter: string | undefined,
    applyWordFilter: boolean,
    includeOwnWebComments?: boolean,
    /** The view's source kind — kind-7 reactions join the poll only for the following feed (TV). */
    sourceKind?: 'following' | 'authors'
  ): Promise<NostrEvent[]>;

  // Mute management
  refreshMutedUsers(): void;

  // Event metadata
  getEventRelays(eventId: string): string[];

  /** Curated starter pubkeys for accounts that don't follow anyone yet. */
  getStarterPubkeys(): string[];
}
