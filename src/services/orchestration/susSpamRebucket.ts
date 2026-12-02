/**
 * Pure re-bucketing for the "Sus Spam" notification tab.
 *
 * The orchestrator keeps two in-memory lists: the normal notifications and
 * the sus-spam bucket (never counted by the diode/badge). When the registry
 * changes (a background classification lands, or the user says "Not spam"),
 * notifications must move between the two lists:
 *
 *   main → sus   author just became sus (routable comment type only)
 *   sus  → main  author is no longer sus (whitelisted / dropped)
 *
 * Regression anchor (2026-12-02): the previous inline version collected the
 * main→sus moves but never pushed them into the bucket, so freshly
 * classified spam vanished from "All" and never appeared under "Sus Spam".
 */

export interface RebucketableNotification {
  event: { id?: string; pubkey: string };
  type: string;
}

/** Notification types that participate in the sus-spam routing. */
export function isSusRoutableType(type: string): boolean {
  return type === 'reply';
}

export interface RebucketResult<T> {
  /** Main list without the moved-out sus replies (restored entries excluded). */
  main: T[];
  /** Sus bucket: kept entries plus newly moved-in replies, deduped by event id. */
  sus: T[];
  /** Entries leaving the sus bucket — the caller re-adds them to `main`. */
  restored: T[];
}

export function rebucketSusSpam<T extends RebucketableNotification>(
  main: readonly T[],
  sus: readonly T[],
  isSusAuthor: (pubkey: string) => boolean,
  isRoutableType: (type: string) => boolean = isSusRoutableType
): RebucketResult<T> {
  const mainOut: T[] = [];
  const susOut: T[] = [];
  const restored: T[] = [];
  const seen = new Set<string>();

  for (const notification of sus) {
    if (!isSusAuthor(notification.event.pubkey)) {
      restored.push(notification);
      continue;
    }
    const id = notification.event.id;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    susOut.push(notification);
  }

  for (const notification of main) {
    const movesToSus =
      isRoutableType(notification.type) &&
      isSusAuthor(notification.event.pubkey);
    if (!movesToSus) {
      mainOut.push(notification);
      continue;
    }
    const id = notification.event.id;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    susOut.push(notification);
  }

  return { main: mainOut, sus: susOut, restored };
}
