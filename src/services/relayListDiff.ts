/**
 * Pure helpers for the Relay-List-Consent-Gate (NIP-65 kind 10002 /
 * NIP-17 kind 10050): compare a fetched (remote) relay list against the
 * local one per list-kind, and union both without duplicates.
 *
 * The consent gate replaces the old silent "newer timestamp wins"
 * overwrite (Amethyst lesson: every client publishes kind 10002, so the
 * locally curated list must never lose without the user deciding).
 */

import type { RelayInfo, RelayType } from './RelayConfig';
import { normalizeRelayUrl } from '../helpers/normalizeRelayUrl';

/** Marker a published event tag carries for a url within one list-kind. */
function kindMarker(
  types: RelayType[],
  kindTypes: readonly RelayType[]
): string {
  const present = kindTypes.filter(t => types.includes(t));
  if (kindTypes.length === 1) return present[0] ?? '';
  // Two-type kind (10002 read/write): the NIP-65 marker collapses.
  if (present.length === kindTypes.length) return 'both';
  return present[0] ?? '';
}

/**
 * Normalized url → marker map for one list-kind: only relays carrying at
 * least one of the kind's types, marker computed the way the publish tags
 * would encode it. Comparison basis for "did the list really change".
 *
 * Keys use normalizeRelayUrl: the same relay circulates as
 * `wss://host` and `wss://host/` (2026-12-09 lesson — the exact-URL
 * comparison made the consent modal fire for semantically identical lists,
 * while the modal display strips slashes and showed two identical columns).
 */
export function relayKindEntries(
  relays: readonly RelayInfo[],
  kindTypes: readonly RelayType[]
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const relay of relays) {
    if (!relay.types.some(t => kindTypes.includes(t))) continue;
    entries.set(
      normalizeRelayUrl(relay.url),
      kindMarker(relay.types, kindTypes)
    );
  }
  return entries;
}

/** True when the two lists differ within one list-kind (url or marker). */
export function relayKindDiffers(
  local: readonly RelayInfo[],
  remote: readonly RelayInfo[],
  kindTypes: readonly RelayType[]
): boolean {
  const a = relayKindEntries(local, kindTypes);
  const b = relayKindEntries(remote, kindTypes);
  if (a.size !== b.size) return true;
  for (const [url, marker] of a) {
    if (b.get(url) !== marker) return true;
  }
  return false;
}

/** Diff summary for the consent dialog: added / removed url counts. */
export function relayKindDiffCounts(
  local: readonly RelayInfo[],
  remote: readonly RelayInfo[],
  kindTypes: readonly RelayType[]
): { added: number; removed: number } {
  const a = relayKindEntries(local, kindTypes);
  const b = relayKindEntries(remote, kindTypes);
  let added = 0;
  let removed = 0;
  for (const url of b.keys()) if (!a.has(url)) added++;
  for (const url of a.keys()) if (!b.has(url)) removed++;
  return { added, removed };
}

/**
 * Union of both lists within one list-kind: remote wins on conflicting
 * markers for the SAME url (it is the newer decision), local-only and
 * remote-only relays survive, other kinds' types are preserved on
 * existing local entries.
 */
export function unionRelayKind(
  local: readonly RelayInfo[],
  remote: readonly RelayInfo[],
  kindTypes: readonly RelayType[]
): RelayInfo[] {
  const result: RelayInfo[] = [];
  const remoteByUrl = relayKindEntries(remote, kindTypes);

  // Local relays keep their full type set, but a remote marker for the
  // same url NARROWS the kind types to what the remote event says.
  // Output is always the canonical url form (no trailing slash).
  for (const relay of local) {
    const canonical = { ...relay, url: normalizeRelayUrl(relay.url) };
    const localTypes = relay.types.filter(t => kindTypes.includes(t));
    if (localTypes.length === 0) {
      result.push(canonical);
      continue;
    }
    const remoteMarker = remoteByUrl.get(normalizeRelayUrl(relay.url));
    if (remoteMarker === undefined) {
      result.push(canonical);
      continue;
    }
    const keptTypes = relay.types.filter(t => !kindTypes.includes(t));
    if (remoteMarker === 'both' || kindTypes.length === 1) {
      result.push({ ...canonical, types: [...keptTypes, ...localTypes] });
    } else {
      result.push({
        ...canonical,
        types: [...keptTypes, remoteMarker as RelayType],
      });
    }
  }

  // Remote-only relays come in with the kind types (marker → types).
  // Store them in the canonical form (no trailing slash) so a slash
  // variant from a foreign client never becomes a second list entry.
  const localKeys = relayKindEntries(local, kindTypes);
  for (const relay of remote) {
    const marker = remoteByUrl.get(normalizeRelayUrl(relay.url));
    if (marker === undefined) continue;
    if (localKeys.has(normalizeRelayUrl(relay.url))) continue;
    const types: RelayType[] =
      marker === 'both' ? [...kindTypes] : [marker as RelayType];
    result.push({
      ...relay,
      url: normalizeRelayUrl(relay.url),
      types,
    });
  }
  return result;
}

/**
 * Combined remote picture for the consent dialog: kind 10002 entries
 * first, kind-10050-only entries appended; per url the types union so the
 * remote column shows ONE row per relay with the full flag set. One modal
 * rules the whole relay list (user decision 2026-12-09 — no separate
 * inbox-only view).
 */
export function mergeRemoteConsentView(
  relayList: readonly RelayInfo[] | undefined,
  inboxList: readonly RelayInfo[] | undefined
): RelayInfo[] {
  const byUrl = new Map<string, RelayInfo>();
  for (const relay of [...(relayList ?? []), ...(inboxList ?? [])]) {
    const key = normalizeRelayUrl(relay.url);
    const existing = byUrl.get(key);
    if (existing) {
      byUrl.set(key, {
        ...existing,
        types: [...new Set([...existing.types, ...relay.types])],
      });
    } else {
      byUrl.set(key, { ...relay, url: key });
    }
  }
  return Array.from(byUrl.values());
}

/**
 * Repair pass for lists that grew slash-variant duplicates before the
 * normalization convention (2026-12-09: e.g. bitcoinmajlis as a
 * `(r/w)` no-slash entry AND a `(i)` slashed one). Entries with the same
 * normalized url merge into one: types union, scalar fields OR-ed /
 * first-defined. Returns the deduped list and whether anything changed
 * (callers persist only on change — the cache-save advances consent
 * timestamps and must not fire on a no-op load).
 */
export function dedupeRelaysByNormalizedUrl(relays: readonly RelayInfo[]): {
  merged: RelayInfo[];
  changed: boolean;
} {
  const byUrl = new Map<string, RelayInfo>();
  let changed = false;
  for (const relay of relays) {
    const key = normalizeRelayUrl(relay.url);
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, { ...relay, url: key });
      continue;
    }
    changed = true;
    const mergedRelay: RelayInfo = {
      ...existing,
      url: key,
      types: [...new Set([...existing.types, ...relay.types])],
      isPaid: existing.isPaid || relay.isPaid,
      requiresAuth: existing.requiresAuth || relay.requiresAuth,
      isActive: existing.isActive || relay.isActive,
      errorCount: Math.max(existing.errorCount ?? 0, relay.errorCount ?? 0),
    };
    const lastConnected =
      existing.lastConnected && relay.lastConnected
        ? existing.lastConnected > relay.lastConnected
          ? existing.lastConnected
          : relay.lastConnected
        : (existing.lastConnected ?? relay.lastConnected);
    if (lastConnected) {
      mergedRelay.lastConnected = lastConnected;
    }
    const name = existing.name ?? relay.name;
    if (name) {
      mergedRelay.name = name;
    }
    byUrl.set(key, mergedRelay);
  }
  if (byUrl.size !== relays.length) changed = true;
  return { merged: Array.from(byUrl.values()), changed };
}
