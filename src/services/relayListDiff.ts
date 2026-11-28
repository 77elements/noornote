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
 */
export function relayKindEntries(
  relays: readonly RelayInfo[],
  kindTypes: readonly RelayType[]
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const relay of relays) {
    if (!relay.types.some(t => kindTypes.includes(t))) continue;
    entries.set(relay.url, kindMarker(relay.types, kindTypes));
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
  for (const relay of local) {
    const localTypes = relay.types.filter(t => kindTypes.includes(t));
    if (localTypes.length === 0) {
      result.push(relay);
      continue;
    }
    const remoteMarker = remoteByUrl.get(relay.url);
    if (remoteMarker === undefined) {
      result.push(relay);
      continue;
    }
    const keptTypes = relay.types.filter(t => !kindTypes.includes(t));
    if (remoteMarker === 'both' || kindTypes.length === 1) {
      result.push({ ...relay, types: [...keptTypes, ...localTypes] });
    } else {
      result.push({
        ...relay,
        types: [...keptTypes, remoteMarker as RelayType],
      });
    }
  }

  // Remote-only relays come in with the kind types (marker → types).
  for (const relay of remote) {
    const marker = remoteByUrl.get(relay.url);
    if (marker === undefined) continue;
    if (relayKindEntries(local, kindTypes).has(relay.url)) continue;
    const types: RelayType[] =
      marker === 'both' ? [...kindTypes] : [marker as RelayType];
    result.push({ ...relay, types });
  }
  return result;
}
