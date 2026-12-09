/**
 * Relay-Redundancy Guard — LIVE reachability layer (pure logic, unit-tested
 * in isolation; docs/todos/relay-redundancy-guard.md live-check section).
 *
 * The formal guard (evaluate.ts) checks the COUNT of configured/published
 * relays. This layer checks whether those relays are actually REACHABLE
 * (open-only WebSocket probe, RelayHealthMonitor.probeRelayReachability)
 * and drives two prompts:
 *
 * 1. ADD prompt — the number of REACHABLE write/inbox relays fell to 1
 *    or 0: suggest additional relays from the pool so the reachable set
 *    is back at RELAY_REDUNDANCY_MIN (0 reachable → 2 suggestions at
 *    once, minimum redundancy restored in one Ok).
 * 2. REPLACE prompt — a relay stayed unreachable for 7 CONSECUTIVE
 *    verified days: suggest removing it permanently and replacing it
 *    with a pool relay covering the same roles.
 *
 * Day counting (user decisions 2026-12-09): ONLY running NoorNote
 * sessions count — days without a session neither advance the counter
 * nor break the chain; the days count as long as NO reachable check ever
 * disproved the outage (a single reachable check resets everything).
 * Each NEW day with ≥ 1 unreachable check advances the counter by 1
 * (first sighting = day 1).
 *
 * A relay carrying BOTH write and inbox (the wizard seeds r/w/i pairs)
 * reduces the reachable count of both roles when it drops out.
 *
 * EVERY configured relay is probed and tracked (the user's whole settings
 * list — 8 relays get 8 counters): a 7-day-dead relay is reported
 * regardless of its roles; only the reachable COUNT (ADD deficits) stays
 * role-scoped to write/inbox (the guarded minimums).
 */

import { RELAY_REDUNDANCY_MIN } from './evaluate';
import type { RelayRedundancySuggestion } from '../../core/events';

/** Verified-unreachable state of ONE relay (per-account persisted). */
export interface ReachabilityDayState {
  /** Consecutive verified-unreachable days; first sighting = day 1. */
  days: number;
  /** Local calendar day (YYYY-MM-DD) of the last unreachable check. */
  lastDay: string;
}

export type UnreachableStateMap = Record<string, ReachabilityDayState>;

/** A relay is replace-ready after this many consecutive verified days. */
export const RELAY_UNREACHABLE_REPLACE_DAYS = 7;

/** Local calendar day of a timestamp (no locale dependency in logic —
 *  tests pass fixed strings, runtime passes dayStringOf(now)). */
export function daysBetween(fromDay: string, toDay: string): number {
  const from = new Date(`${fromDay}T00:00:00`);
  const to = new Date(`${toDay}T00:00:00`);
  return Math.round((to.getTime() - from.getTime()) / 86_400_000);
}

export function dayStringOf(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Fold ONE check result into a per-relay entry (pure).
 * reachable → null (chain reset). Unreachable: same-day checks change
 * nothing; every NEW observed day advances the counter (day gaps from
 * offline sessions do NOT reset — see header).
 */
export function foldDayCount(
  existing: ReachabilityDayState | undefined,
  reachable: boolean,
  day: string
): ReachabilityDayState | null {
  if (reachable) return null;
  if (!existing) return { days: 1, lastDay: day };
  if (existing.lastDay === day) return existing;
  return { days: existing.days + 1, lastDay: day };
}

/**
 * Map-level convenience over foldDayCount (pure).
 */
export function applyReachabilityResult(
  state: UnreachableStateMap,
  url: string,
  reachable: boolean,
  day: string
): UnreachableStateMap {
  const next: UnreachableStateMap = { ...state };
  const folded = foldDayCount(next[url], reachable, day);
  if (folded) {
    next[url] = folded;
  } else {
    delete next[url];
  }
  return next;
}

/** Drop state/decline entries for relays no longer configured. */
export function pruneUnreachableState(
  state: UnreachableStateMap,
  configuredUrls: Iterable<string>
): UnreachableStateMap {
  const keep = new Set(configuredUrls);
  const next: UnreachableStateMap = {};
  for (const [url, entry] of Object.entries(state)) {
    if (keep.has(url)) next[url] = entry;
  }
  return next;
}

/**
 * Configured relays that did NOT answer the probe, carrying only their
 * guarded roles (write/inbox). Read-only relays stay out: a dead read
 * relay never drives the live ADD deficit (its replacement is the 7-day
 * REPLACE path, not the ADD prompt). The ADD modal names these relays
 * instead of the vague "one of your relays" (2026-12-09 user report).
 */
export function collectUnreachableGuarded(
  configured: ConfiguredRelayRoles[],
  reachable: Set<string>
): Array<{ url: string; roles: string[] }> {
  return configured
    .filter(relay => !reachable.has(relay.url))
    .map(relay => ({
      url: relay.url,
      roles: relay.types.filter(t => t === 'write' || t === 'inbox'),
    }))
    .filter(relay => relay.roles.length > 0);
}

export interface ConfiguredRelayRoles {
  url: string;
  types: string[];
}

export interface ReachabilityEvaluation {
  /** How many configured write/inbox relays answered the probe. */
  reachableWriteCount: number;
  reachableInboxCount: number;
  /** Relays at/over the replace threshold (highest day count first). */
  replaceReady: Array<{ url: string; days: number; roles: string[] }>;
  /** Folded state after this check (persist by the caller). */
  newState: UnreachableStateMap;
}

export function evaluateLiveReachability(input: {
  /** Probe results for configured relays (true = reachable). */
  reachable: Set<string>;
  configured: ConfiguredRelayRoles[];
  state: UnreachableStateMap;
  today: string;
}): ReachabilityEvaluation {
  const newState: UnreachableStateMap = { ...input.state };
  const reachableWrite: string[] = [];
  const reachableInbox: string[] = [];
  const replaceReady: Array<{ url: string; days: number; roles: string[] }> =
    [];

  // EVERY configured relay gets its dead-day counter — the user's whole
  // settings list is probed (a dead read-only relay is reported too);
  // the reachable COUNTS stay role-scoped (write/inbox deficits only).
  for (const relay of input.configured) {
    const isReachable = input.reachable.has(relay.url);
    const guarded = relay.types.filter(t => t === 'write' || t === 'inbox');
    if (isReachable) {
      if (guarded.includes('write')) reachableWrite.push(relay.url);
      if (guarded.includes('inbox')) reachableInbox.push(relay.url);
      delete newState[relay.url];
      continue;
    }
    const folded = foldDayCount(input.state[relay.url], false, input.today)!;
    newState[relay.url] = folded;
    if (folded.days >= RELAY_UNREACHABLE_REPLACE_DAYS) {
      replaceReady.push({
        url: relay.url,
        days: folded.days,
        roles: guarded.length > 0 ? guarded : ['read'],
      });
    }
  }

  replaceReady.sort((a, b) => b.days - a.days);
  return {
    reachableWriteCount: reachableWrite.length,
    reachableInboxCount: reachableInbox.length,
    replaceReady,
    newState,
  };
}

/**
 * ADD suggestions: reachable pool relays (not already configured) that
 * bring the reachable write/inbox counts back to RELAY_REDUNDANCY_MIN.
 * 0 reachable → 2 suggestions (minimum redundancy restored in ONE Ok,
 * user decision 2026-12-09); 1 reachable → 1 suggestion. One candidate
 * may carry both roles (intersection principle).
 */
export function computeLiveAddSuggestions(input: {
  reachableWriteCount: number;
  reachableInboxCount: number;
  /** Pool entries offered as candidates (already reachability-checked by
   *  the caller — only REACHABLE entries belong in here). */
  candidates: Array<{ url: string; name?: string }>;
  configuredUrls: Iterable<string>;
  excludeUrls?: Iterable<string>;
  max?: number;
}): RelayRedundancySuggestion[] {
  const configured = new Set(input.configuredUrls);
  const excluded = new Set(input.excludeUrls ?? []);
  const candidates = input.candidates.filter(
    c => !configured.has(c.url) && !excluded.has(c.url)
  );

  let writeMissing = Math.max(
    0,
    RELAY_REDUNDANCY_MIN - input.reachableWriteCount
  );
  let inboxMissing = Math.max(
    0,
    RELAY_REDUNDANCY_MIN - input.reachableInboxCount
  );
  if (writeMissing === 0 && inboxMissing === 0) return [];

  const suggestions: RelayRedundancySuggestion[] = [];
  for (const candidate of candidates) {
    if (writeMissing === 0 && inboxMissing === 0) break;
    if (suggestions.length >= (input.max ?? RELAY_REDUNDANCY_MIN)) break;
    const roles: Array<'read' | 'write' | 'inbox'> = ['read'];
    if (writeMissing > 0) {
      roles.push('write');
      writeMissing -= 1;
    }
    if (inboxMissing > 0) {
      roles.push('inbox');
      inboxMissing -= 1;
    }
    suggestions.push({
      url: candidate.url,
      roles,
      kind: 'add',
      ...(candidate.name !== undefined ? { name: candidate.name } : {}),
    });
  }
  return suggestions;
}

/**
 * REPLACE suggestion for one dead relay: a reachable pool candidate
 * covering the dead relay's guarded roles (write/inbox).
 */
export function computeReplaceSuggestion(input: {
  deadRoles: string[];
  candidates: Array<{ url: string; name?: string }>;
  configuredUrls: Iterable<string>;
  excludeUrls?: Iterable<string>;
}): RelayRedundancySuggestion | null {
  const configured = new Set(input.configuredUrls);
  const excluded = new Set(input.excludeUrls ?? []);
  const candidate = input.candidates.find(
    c => !configured.has(c.url) && !excluded.has(c.url)
  );
  if (!candidate) return null;
  const roles: Array<'read' | 'write' | 'inbox'> = ['read'];
  if (input.deadRoles.includes('write')) roles.push('write');
  if (input.deadRoles.includes('inbox')) roles.push('inbox');
  return {
    url: candidate.url,
    roles,
    kind: 'add',
    ...(candidate.name !== undefined ? { name: candidate.name } : {}),
  };
}
