/**
 * trendingFusion — the pure RRF fusion of the trending source lists.
 *
 * Reciprocal Rank Fusion (RRF): every source list contributes
 * `1 / (k + rank)` to an event's score (k dampens the head so a single
 * source's #1 cannot dominate a multi-source consensus). Lists with
 * different curation (server-ranked, label-ordered, mirror membership)
 * partially disagree — the fusion is the average-of-lists the feature
 * needs. Pure logic, no DOM, no NDK: unit-testable (regression rule).
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';

/** One fused trending entry. */
export interface TrendingEntry {
  event: NostrEvent;
  /** RRF score — higher is more trending across the source lists. */
  score: number;
  /** How many source lists contained the event (consensus depth). */
  contributors: number;
}

/**
 * Events that never trend: content bridged in from other networks
 * (Mostr/ActivityPub/Bridgy — a `proxy` tag marks them, NIP standard
 * practice for bridges). The trending sources mirror different subsets,
 * and the bridged firehose would drown native Nostr notes.
 */
export function isBridgedContent(event: NostrEvent): boolean {
  return event.tags.some(([name]) => name === 'proxy');
}

/**
 * Reciprocal Rank Fusion over the ranked source lists.
 * Dedup by event id (keep the highest score + consensus), ties break on
 * the newer event so equal consensus surfaces fresh content first.
 */
export function fuseTrendingLists(
  lists: readonly NostrEvent[][],
  k: number = 60
): TrendingEntry[] {
  const byId = new Map<string, TrendingEntry>();
  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const event = list[rank];
      if (!event) continue;
      if (isBridgedContent(event)) continue;
      const id = event.id;
      if (!id) continue;
      const delta = 1 / (k + rank);
      const existing = byId.get(id);
      if (existing) {
        existing.score += delta;
        existing.contributors += 1;
      } else {
        byId.set(id, { event, score: delta, contributors: 1 });
      }
    }
  }
  return [...byId.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.event.created_at - a.event.created_at;
  });
}
