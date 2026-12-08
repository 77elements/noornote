/**
 * Decline persistence for the Relay-Redundancy Guard
 * (docs/todos/relay-redundancy-guard.md §7).
 *
 * "Ablehnen — auf eigenes Risiko" stores the DEFICIENT counts at decline
 * time (null = that set was not deficient). The guard stays silent
 * afterwards UNLESS the situation became strictly worse than the
 * baseline — a previously-unknown deficiency surfaced, or a known one
 * got smaller (e.g. write 1 → 0). Never a periodic nag.
 *
 * A manual relay change (settings save / wizard finish) clears the
 * decline: the user touched it, a fresh evaluation is wanted.
 */

import { PerAccountLocalStorage, StorageKeys } from '../PerAccountLocalStorage';

/** Deficient count at decline time; null = set was fine/unknown. */
export interface RelayRedundancyDeclineBaseline {
  write: number | null;
  inbox: number | null;
}

export interface RelayRedundancyDecline {
  declinedAt: number;
  baseline: RelayRedundancyDeclineBaseline;
  version: 1;
}

const storage = PerAccountLocalStorage.getInstance();
const KEY = StorageKeys.RELAY_REDUNDANCY_DECLINED;

export function getDecline(): RelayRedundancyDecline | null {
  return storage.get<RelayRedundancyDecline | null>(KEY, null);
}

export function setDecline(baseline: RelayRedundancyDeclineBaseline): void {
  const decline: RelayRedundancyDecline = {
    declinedAt: Math.floor(Date.now() / 1000),
    baseline,
    version: 1,
  };
  storage.set(KEY, decline);
}

export function clearDecline(): void {
  storage.remove(KEY);
}

/**
 * The ONLY condition that re-opens the modal after a decline: a set
 * that previously wasn't deficient now is, or a known-deficient set
 * became strictly smaller.
 */
export function shouldRepromptAfterDecline(
  current: RelayRedundancyDeclineBaseline
): boolean {
  return shouldRepromptAgainst(getDecline(), current);
}

/**
 * Live-check decline (separate baseline, same "strictly worse" rule):
 * the reachable write/inbox counts at decline time. The live prompt
 * stays silent until the reachable set became strictly smaller — the
 * formal guard's decline must not suppress the live prompt (or vice
 * versa), they observe different deficits.
 */
const LIVE_KEY = StorageKeys.RELAY_REDUNDANCY_LIVE_DECLINED;

export function getLiveDecline(): RelayRedundancyDecline | null {
  return storage.get<RelayRedundancyDecline | null>(LIVE_KEY, null);
}

export function setLiveDecline(baseline: RelayRedundancyDeclineBaseline): void {
  const decline: RelayRedundancyDecline = {
    declinedAt: Math.floor(Date.now() / 1000),
    baseline,
    version: 1,
  };
  storage.set(LIVE_KEY, decline);
}

export function clearLiveDecline(): void {
  storage.remove(LIVE_KEY);
}

export function shouldRepromptLive(
  current: RelayRedundancyDeclineBaseline
): boolean {
  return shouldRepromptAgainst(getLiveDecline(), current);
}

function shouldRepromptAgainst(
  decline: RelayRedundancyDecline | null,
  current: RelayRedundancyDeclineBaseline
): boolean {
  if (!decline) return true; // nothing declined → free to prompt

  const { write, inbox } = decline.baseline;
  if (current.write !== null && (write === null || current.write < write)) {
    return true;
  }
  if (current.inbox !== null && (inbox === null || current.inbox < inbox)) {
    return true;
  }
  return false;
}
