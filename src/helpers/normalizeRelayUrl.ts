/**
 * Relay-URL identity form (2026-12-09).
 *
 * Trailing slashes are NOT part of a relay's identity: the same relay
 * circulates as `wss://host` and `wss://host/` (our own sources disagree —
 * DHIKR_RELAYS use the bare form, the aggregator list the slashed one, and
 * real per-account lists mix both). Every exact-URL comparison that
 * ignored this produced artifacts (the consent modal fired for semantically
 * identical lists; merge/adoption stored the same relay twice with the
 * inbox flag on one variant).
 *
 * Convention: the CANONICAL stored form has NO trailing slash. This helper
 * is the only place that encodes it — use it for every relay-URL key,
 * dedupe and display comparison. It does NOT lower-case or re-order the
 * URL (only the trailing-slash rule, nothing else).
 *
 * Both forms of `wss://noornode.nostr1.com` and `wss://noornode.nostr1.com/`
 * reach the same relay (live-verified), and path relays route identically
 * with or without a trailing slash.
 */
export function normalizeRelayUrl(url: string): string {
  return url.replace(/\/+$/, '');
}
