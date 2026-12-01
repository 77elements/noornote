/**
 * Tests for NIP-58 Profile Badges processing (kind 10008, legacy kind
 * 30008 with `d=profile_badges`). These events previously fell into the
 * "Unsupported event kind" fallback (and showed "[Empty note]" in the
 * thread context) — they must route to ProfileBadgesProcessor with the
 * accepted-badge a/e pairs parsed per NIP-58.
 */

import { describe, it, expect } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

import {
  isProfileBadgesEvent,
  ProfileBadgesProcessor,
} from './ProfileBadgesProcessor';
import { parseProfileBadgeRefs } from '../../../helpers/profileBadges';

const PK = 'a'.repeat(64);
const AWARD = 'e'.repeat(64);

function profileBadgesEvent(
  kind: number,
  tags: string[][],
  overrides: Partial<NostrEvent> = {}
): NostrEvent {
  return {
    id: AWARD,
    kind,
    pubkey: PK,
    created_at: 1_700_000_000,
    content: '',
    tags,
    sig: 'c'.repeat(128),
    ...overrides,
  } as unknown as NostrEvent;
}

describe('isProfileBadgesEvent', () => {
  it('accepts kind 10008', () => {
    expect(isProfileBadgesEvent({ kind: 10008, tags: [] })).toBe(true);
  });

  it('accepts legacy kind 30008 only with d=profile_badges', () => {
    expect(
      isProfileBadgesEvent({ kind: 30008, tags: [['d', 'profile_badges']] })
    ).toBe(true);
    expect(
      isProfileBadgesEvent({ kind: 30008, tags: [['d', 'cool-people']] })
    ).toBe(false);
  });

  it('rejects other kinds (badge sets are a different feature)', () => {
    expect(isProfileBadgesEvent({ kind: 8, tags: [] })).toBe(false);
    expect(isProfileBadgesEvent({ kind: 30009, tags: [] })).toBe(false);
  });
});

describe('parseProfileBadgeRefs', () => {
  it('parses consecutive a/e pairs', () => {
    const refs = parseProfileBadgeRefs([
      ['a', `30009:${PK}:bravery`],
      ['e', AWARD, 'wss://relay'],
      ['a', `30009:${PK}:honor`],
      ['e', 'f'.repeat(64)],
    ]);
    expect(refs).toEqual([
      { coordinate: `30009:${PK}:bravery`, awardEventId: AWARD },
      { coordinate: `30009:${PK}:honor`, awardEventId: 'f'.repeat(64) },
    ]);
  });

  it('keeps an unpaired a tag without awardEventId (NIP: ignore missing e)', () => {
    const refs = parseProfileBadgeRefs([['a', `30009:${PK}:bravery`]]);
    expect(refs).toEqual([{ coordinate: `30009:${PK}:bravery` }]);
  });

  it('skips non-30009 coordinates and malformed pubkeys', () => {
    const refs = parseProfileBadgeRefs([
      ['a', `30008:${PK}:set`],
      ['e', AWARD],
      ['a', `30009:not-hex:bravery`],
      ['e', AWARD],
      ['a', `30009:${PK}:bravery`],
      ['e', AWARD],
    ]);
    expect(refs).toEqual([
      { coordinate: `30009:${PK}:bravery`, awardEventId: AWARD },
    ]);
  });

  it('dedupes by coordinate (first occurrence wins)', () => {
    const refs = parseProfileBadgeRefs([
      ['a', `30009:${PK}:bravery`],
      ['e', AWARD],
      ['a', `30009:${PK}:bravery`],
      ['e', 'f'.repeat(64)],
    ]);
    expect(refs).toEqual([
      { coordinate: `30009:${PK}:bravery`, awardEventId: AWARD },
    ]);
  });
});

describe('ProfileBadgesProcessor', () => {
  it('routes to profile-badges with the parsed refs', () => {
    const note = ProfileBadgesProcessor.process(
      profileBadgesEvent(10008, [
        ['a', `30009:${PK}:bravery`],
        ['e', AWARD],
      ])
    );

    expect(note.type).toBe('profile-badges');
    expect(note.profileBadgesData?.refs).toEqual([
      { coordinate: `30009:${PK}:bravery`, awardEventId: AWARD },
    ]);
    expect(note.content.text).toBe('');
  });

  it('routes legacy 30008 profile_badges lists', () => {
    const note = ProfileBadgesProcessor.process(
      profileBadgesEvent(30008, [
        ['d', 'profile_badges'],
        ['a', `30009:${PK}:bravery`],
        ['e', AWARD],
      ])
    );
    expect(note.type).toBe('profile-badges');
    expect(note.profileBadgesData?.refs).toHaveLength(1);
  });
});
