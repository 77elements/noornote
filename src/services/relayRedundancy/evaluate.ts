/**
 * Pure evaluation of the Relay-Redundancy Guard (docs/todos/
 * relay-redundancy-guard.md §3.2). No imports except types — unit-tested
 * in isolation against the full issue matrix.
 *
 * The exact "Rißleinen" definition (never nag unnecessarily, only when
 * full reliable functionality is at risk):
 *
 * - writeIssue: the device's configured write relays (the ACTUAL
 *   publishContent targets) or the published kind-10002 write set are
 *   below 2. Write=0 → publishing throws; Write=1 → one relay outage
 *   makes ALL own content invisible and kills device sync.
 * - inboxIssue: the PUBLISHED kind-10050 inbox set is below 2. Foreign
 *   clients resolve our DM reachability strictly via the published
 *   10050 — no aggregator merge like our own sender has.
 * - Read side is intentionally NOT guarded: RelayConfig.getReadRelays()
 *   unions hardcoded aggregator relays, so timeline/notifications/search
 *   work even with 0 own read relays (plan §2.3).
 *
 * Unknown published counts (undefined = never seen a list of that kind,
 * e.g. legacy NIP-07 accounts without a 10050) do NOT count as an issue —
 * nagging every such account would violate the last-resort principle.
 * The DM receive path has local fallback relays; the thin published list
 * only nags once the network actually SHOWS a thin list.
 */

/** Minimum for reliable write persistence / DM reachability. */
export const RELAY_REDUNDANCY_MIN = 2;

export interface RelayRedundancyInput {
  /** Configured write relays (publishContent targets). */
  configWriteCount: number;
  /** Configured inbox relays (kind 10050 publish targets). */
  configInboxCount: number;
  /** Write relays in the last seen published kind 10002 (undefined = unknown). */
  publishedWriteCount?: number;
  /** Relays in the last seen published kind 10050 (undefined = unknown). */
  publishedInboxCount?: number;
  /** Local-relay (sovereignty) mode: 1-relay by design — guard suppressed. */
  localRelayMode: boolean;
  loggedIn: boolean;
}

export interface RelayRedundancyIssues {
  writeIssue: boolean;
  inboxIssue: boolean;
}

/** Minimal shape of a configured relay for suggestion computation. */
export interface ConfiguredRelayShape {
  url: string;
  types: string[];
}

/** null = no issue or suppressed (never nag). */
export function evaluateRelayRedundancy(
  input: RelayRedundancyInput
): RelayRedundancyIssues | null {
  if (!input.loggedIn) return null;
  if (input.localRelayMode) return null;

  const writeIssue =
    input.configWriteCount < RELAY_REDUNDANCY_MIN ||
    (input.publishedWriteCount !== undefined &&
      input.publishedWriteCount < RELAY_REDUNDANCY_MIN);

  const inboxIssue =
    // Config-side gap (2026-12-07 user test): a 1-lückige local inbox is
    // a self-inflicted thin setup even when the last seen 10050 was fine —
    // the NEXT 10050 publish would be thin. 0 stays fine (fallback union
    // over read relays covers local receive).
    (input.configInboxCount > 0 &&
      input.configInboxCount < RELAY_REDUNDANCY_MIN) ||
    (input.publishedInboxCount !== undefined &&
      input.publishedInboxCount < RELAY_REDUNDANCY_MIN);

  if (!writeIssue && !inboxIssue) return null;
  return { writeIssue, inboxIssue };
}

/**
 * Suggestion engine (pure, docs/todos/relay-redundancy-guard.md §4/§5).
 *
 * Priority: PROMOTE existing relays (the user already chose them — no new
 * dependency, e.g. a read-only relay gaining `write`) before ADDING new
 * ones from the curated catalog. One candidate may cover both wanted
 * roles at once (write + inbox in a single entry — intersection
 * principle). Never suggests more than `maxSuggestions` entries.
 *
 * Every suggestion additionally carries `read` as a default role (user
 * decision 2026-12-07) — new relays always, promotes only when the
 * relay does not have it yet. The gap counting intentionally tracks
 * only write/inbox (the guarded roles).
 */
export function computeSuggestions(
  configured: ConfiguredRelayShape[],
  writeIssue: boolean,
  inboxIssue: boolean,
  catalog: {
    url: string;
    name?: string;
  }[],
  maxSuggestions = 3,
  /** Candidates to skip (e.g. relays that just failed to accept our
   *  publish — the retry suggests a DIFFERENT relay instead). */
  excludeUrls: Iterable<string> = []
): import('../../core/events').RelayRedundancySuggestion[] {
  const wanted: Array<'write' | 'inbox'> = [];
  if (writeIssue) wanted.push('write');
  if (inboxIssue) wanted.push('inbox');
  if (wanted.length === 0) return [];

  let writeMissing = writeIssue
    ? Math.max(
        0,
        RELAY_REDUNDANCY_MIN -
          configured.filter(relay => relay.types.includes('write')).length
      )
    : 0;
  let inboxMissing = inboxIssue
    ? Math.max(
        0,
        RELAY_REDUNDANCY_MIN -
          configured.filter(relay => relay.types.includes('inbox')).length
      )
    : 0;
  if (writeMissing === 0 && inboxMissing === 0) return [];

  const suggestions: import('../../core/events').RelayRedundancySuggestion[] =
    [];
  const configuredUrls = new Set(configured.map(relay => relay.url));
  const excluded = new Set(excludeUrls);

  // 1. Promote: existing relays that lack a wanted role.
  for (const relay of configured) {
    if (suggestions.length >= maxSuggestions) break;
    if (writeMissing === 0 && inboxMissing === 0) break;
    if (excluded.has(relay.url)) continue;
    const roles: Array<'read' | 'write' | 'inbox'> = [];
    // Read is the default for every suggested relay (user decision
    // 2026-12-07) — omitted only when the relay already has it.
    if (!relay.types.includes('read')) roles.push('read');
    if (writeMissing > 0 && !relay.types.includes('write')) {
      roles.push('write');
    }
    if (inboxMissing > 0 && !relay.types.includes('inbox')) {
      roles.push('inbox');
    }
    if (roles.length === 0) continue;
    suggestions.push({
      url: relay.url,
      roles,
      kind: 'promote',
      currentTypes: [...relay.types],
    });
    if (roles.includes('write')) writeMissing -= 1;
    if (roles.includes('inbox')) inboxMissing -= 1;
  }

  // 2. Add: catalog relays the user does not have yet, in curated order.
  for (const entry of catalog) {
    if (writeMissing === 0 && inboxMissing === 0) break;
    if (suggestions.length >= maxSuggestions) break;
    if (configuredUrls.has(entry.url)) continue;
    if (excluded.has(entry.url)) continue;
    suggestions.push({
      url: entry.url,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      // New relay: read comes as the default role (user decision
      // 2026-12-07), on top of the guarded write/inbox gap.
      roles: ['read', ...wanted],
      kind: 'add',
    });
    if (wanted.includes('write')) writeMissing -= 1;
    if (wanted.includes('inbox')) inboxMissing -= 1;
  }

  return suggestions;
}
