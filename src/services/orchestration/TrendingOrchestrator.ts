/**
 * TrendingOrchestrator — the multi-source trending pipeline (v2 Trending
 * object). Stateless query pipeline (ArticleFeedOrchestrator pattern, NOT an
 * OrchestrationsRouter subscription): three relay-native source lists are
 * fetched in parallel over NDK (pooled, Dexie cache plays along for the
 * hydration REQs), then fused with Reciprocal Rank Fusion (pure logic in
 * addons/trending/trendingFusion.ts).
 *
 * Sources (all anonymous read traffic, no HTTP endpoints, no identity):
 * 1. wss://relay.ditto.pub — NIP-50 `sort:hot` (server-ranked engagement
 *    + time decay), `protocol:nostr` keeps the Mostr bridge out.
 * 2. wss://relay.ditto.pub — kind 1985 trending-posts labels from the
 *    official Ditto stats pubkey (ranked event-id order; hardcoded per
 *    user decision — outfall-safe via the RRF fusion).
 * 3. wss://trending.relays.land — 12h membership mirror (wine-curated
 *    trending selection, unranked → its list order is recency).
 *
 * Cache: NDK's Dexie cache holds the hydrated events/labels; the sort:hot
 * list is relay-authoritative, so the orchestrator keeps a 15-min TTL
 * result cache that the widget and the view share — no refetch on every
 * mount. force=true (pull-to-refresh / manual) bypasses the TTL.
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { TrendingResult } from '../../modules/trending/contracts';
import { NostrTransport } from '../transport/NostrTransport';
import { diagLog } from '../DiagnosticLogger';
import { fuseTrendingLists } from '../../addons/trending/trendingFusion';

const RELAY_DITTO = 'wss://relay.ditto.pub';
const RELAY_TRENDING_MIRROR = 'wss://trending.relays.land';

/** Official Ditto relay stats pubkey (publishes pub.ditto.trends labels). */
const DITTO_STATS_PUBKEY =
  '15b68d319a088a9b0c6853d2232aff0d69c8c58f0dccceabfb9a82bd4fd19c58';

/** Per-source fetch timeout — one slow source must not stall the others. */
const FETCH_TIMEOUT_MS = 8000;
/** RRF dampening constant (standard 60 — head votes can't dominate). */
const RRF_K = 60;
/** Fusion TTL: widget + view share this — no refetch on every mount. */
const TTL_MS = 15 * 60_000;

const FETCH_LIMIT_HOT = 60;
const FETCH_LIMIT_MIRROR = 100;
/** Mirror window: the mirror relay carries the current trending selection. */
const MIRROR_WINDOW_SEC = 12 * 3600;

export class TrendingOrchestrator {
  private static instance: TrendingOrchestrator | null = null;

  static getInstance(): TrendingOrchestrator {
    if (!TrendingOrchestrator.instance) {
      TrendingOrchestrator.instance = new TrendingOrchestrator();
    }
    return TrendingOrchestrator.instance;
  }

  /** Shared TTL result (widget + view). null = cold. */
  private cache: TrendingResult | null = null;
  /** In-flight fetch — concurrent mounts share one pipeline run. */
  private inFlight: Promise<TrendingResult> | null = null;

  /** Cached result if fresh, else null (the caller decides what to paint). */
  getFreshCache(): TrendingResult | null {
    if (this.cache && Date.now() - this.cache.fusedAt < TTL_MS) {
      return this.cache;
    }
    return null;
  }

  /**
   * Get the fused trending list. TTL-cached unless `force`.
   * Never throws — a total source outage resolves to an empty entries
   * array (the UI shows its empty state).
   */
  async getTrending(force = false): Promise<TrendingResult> {
    if (!force) {
      const fresh = this.getFreshCache();
      if (fresh) return fresh;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.fetchAndFuse().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fetchAndFuse(): Promise<TrendingResult> {
    const transport = NostrTransport.getInstance();
    const mirrorSince = Math.floor(Date.now() / 1000) - MIRROR_WINDOW_SEC;

    const [hot, labels, mirror] = await Promise.allSettled([
      transport.fetchDirect(
        [RELAY_DITTO],
        [
          {
            kinds: [1],
            search: 'sort:hot protocol:nostr',
            limit: FETCH_LIMIT_HOT,
          },
        ],
        FETCH_TIMEOUT_MS,
        'trending-hot'
      ),
      transport
        .fetchDirect(
          [RELAY_DITTO],
          [
            {
              kinds: [1985],
              authors: [DITTO_STATS_PUBKEY],
              '#L': ['pub.ditto.trends'],
              '#l': ['#e'],
              limit: 1,
            },
          ],
          FETCH_TIMEOUT_MS,
          'trending-labels'
        )
        .then(async labelEvents => {
          const ids = labelEvents[0]?.tags
            .filter(([name]) => name === 'e')
            .map(([, id]) => id)
            .filter(Boolean) as string[];
          if (!ids?.length) return [] as NostrEvent[];
          // Hydrate the ranked ids over NDK (pooled + Dexie cache). The
          // label relay holds the events it ranked.
          return transport.fetchDirect(
            [RELAY_DITTO],
            [{ ids: ids.slice(0, FETCH_LIMIT_HOT), limit: FETCH_LIMIT_HOT }],
            FETCH_TIMEOUT_MS,
            'trending-labels-events'
          );
        }),
      transport.fetchDirect(
        [RELAY_TRENDING_MIRROR],
        [{ kinds: [1], since: mirrorSince, limit: FETCH_LIMIT_MIRROR }],
        FETCH_TIMEOUT_MS,
        'trending-mirror'
      ),
    ]);

    // Each list rides the pure fusion in its own ranked order. A failed
    // source simply contributes nothing (RRF over the live lists); all
    // three down → empty state.
    const lists: NostrEvent[][] = [];
    let sourcesLive = 0;
    for (const [i, result] of [hot, labels, mirror].entries()) {
      if (result.status === 'fulfilled' && result.value.length > 0) {
        lists.push(result.value);
        sourcesLive++;
      }
      if (result.status === 'rejected') {
        diagLog('relays', 'trending: source failed', {
          source: i,
          error: String(result.reason).slice(0, 120),
        });
      }
    }

    const entries = fuseTrendingLists(lists, RRF_K);
    const result: TrendingResult = {
      entries,
      sourcesLive,
      fusedAt: Date.now(),
    };
    this.cache = result;
    diagLog('relays', 'trending: fusion complete', {
      sourcesLive,
      entries: entries.length,
    });
    return result;
  }
}
