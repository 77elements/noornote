/**
 * NIP-58 Profile Badges parsing — pure, DOM-free.
 *
 * A Profile Badges event (kind 10008, or legacy kind 30008 with
 * `d=profile_badges`) carries an ordered list of `a`/`e` tag pairs
 * referencing a Badge Definition (kind 30009, via `a`) and the Badge
 * Award (kind 8, via `e`) the author accepted. Unpaired tags are
 * ignored per NIP ("Clients SHOULD ignore a without corresponding e
 * tag and vice versa").
 */

export interface ProfileBadgeRef {
  /** `30009:<issuer-pubkey>:<slug>` badge definition coordinate. */
  coordinate: string;
  /** Referenced kind-8 badge award event id, when paired. */
  awardEventId?: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Is this event a Profile Badges list? Legacy 30008 only counts with
 *  `d=profile_badges` — other 30008 d-values are NIP-51 badge sets
 *  (a different feature, not a user's accepted-badge showcase). */
export function isProfileBadgesEvent(event: {
  kind?: number;
  tags: string[][];
}): boolean {
  if (event.kind === 10008) return true;
  if (event.kind !== 30008) return false;
  return event.tags.some(t => t[0] === 'd' && t[1] === 'profile_badges');
}

/** Parse the ordered a/e pairs. Skips malformed references (non-30009
 *  coordinates, non-hex issuer pubkeys) and dedupes by coordinate
 *  (first occurrence wins). */
export function parseProfileBadgeRefs(tags: string[][]): ProfileBadgeRef[] {
  const refs: ProfileBadgeRef[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const coordinate = tag?.[1];
    if (!tag || tag[0] !== 'a' || !coordinate) continue;
    const parts = coordinate.split(':');
    const issuer = parts[1];
    if (parts.length < 3 || parts[0] !== '30009' || !issuer) continue;
    if (!HEX64.test(issuer)) continue;
    if (seen.has(coordinate)) continue;
    seen.add(coordinate);
    const next = tags[i + 1];
    const awardEventId =
      next && next[0] === 'e' && next[1] ? next[1] : undefined;
    refs.push(awardEventId ? { coordinate, awardEventId } : { coordinate });
  }
  return refs;
}
