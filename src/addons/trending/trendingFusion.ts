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

/** A line that consists of link tokens only (image/media URLs, nostr refs). */
function isUrlOnlyLine(line: string): boolean {
  return line
    .split(/\s+/)
    .every(token => /^(?:https?:\/\/|nostr:)\S+$/i.test(token));
}

/**
 * The "GM" detector (user feature): famous accounts trend with a bare
 * "GM"/"Good morning" (sometimes followed by an image URL) — pure noise
 * on a trending list. Matches ONLY the greeting at the very start of the
 * post:
 * - nothing (or URL-only lines) after it → GM post
 * - up to 2 text lines after it → GM post (user spec)
 * - MORE than 2 text lines after it → NOT filtered: something
 *   substantive follows the greeting (user exception)
 */
export function isGmPost(content: string): boolean {
  const match = content.match(/^\s*(?:gm|good\s+morning)\b/i);
  if (!match) return false;
  const rest = content.slice(match[0].length).trim();
  if (!rest) return true;
  const lines = rest
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;
  // GM + (image) URLs only — the classic low-effort GM post.
  if (lines.every(isUrlOnlyLine)) return true;
  // The user exception: >2 text lines after the greeting = substance.
  return lines.length <= 2;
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
