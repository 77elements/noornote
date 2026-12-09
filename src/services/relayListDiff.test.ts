/**
 * Pure tests for the relay-list consent helpers (NIP-65 kind 10002 /
 * NIP-17 kind 10050): the Amethyst lesson — a newer published list must
 * never silently overwrite the local one, and "merge" must lose nothing.
 */

import { describe, expect, it } from 'vitest';
import {
  dedupeRelaysByNormalizedUrl,
  mergeRemoteConsentView,
  relayKindDiffCounts,
  relayKindDiffers,
  unionRelayKind,
} from './relayListDiff';
import type { RelayInfo, RelayType } from './RelayConfig';

const rw: RelayType[] = ['read', 'write'];

function r(url: string, types: RelayType[]): RelayInfo {
  return { url, types, isPaid: false, requiresAuth: false, isActive: true };
}

describe('relayKindDiffers (kind 10002)', () => {
  it('same set in different order → not different', () => {
    const a = [r('wss://a', ['read', 'write']), r('wss://b', ['read'])];
    const b = [r('wss://b', ['read']), r('wss://a', ['write', 'read'])];
    expect(relayKindDiffers(a, b, rw)).toBe(false);
  });

  it('marker change on the same url → different', () => {
    const a = [r('wss://a', ['read', 'write'])];
    const b = [r('wss://a', ['read'])];
    expect(relayKindDiffers(a, b, rw)).toBe(true);
  });

  it('inbox relays do not count for kind 10002', () => {
    const a = [r('wss://a', ['read', 'write'])];
    const b = [r('wss://a', ['read', 'write']), r('wss://inbox', ['inbox'])];
    expect(relayKindDiffers(a, b, rw)).toBe(false);
  });
});

describe('relayKindDiffCounts', () => {
  it('counts added and removed urls', () => {
    const local = [
      r('wss://keep', ['read', 'write']),
      r('wss://old', ['read', 'write']),
    ];
    const remote = [
      r('wss://keep', ['read', 'write']),
      r('wss://new', ['read', 'write']),
    ];
    expect(relayKindDiffCounts(local, remote, rw)).toEqual({
      added: 1,
      removed: 1,
    });
  });
});

describe('unionRelayKind', () => {
  it('unions both sides without duplicates, remote marker wins per url', () => {
    const local = [
      r('wss://both', ['read', 'write']),
      r('wss://local-only', ['read', 'write']),
      r('wss://inbox', ['inbox']),
    ];
    const remote = [
      r('wss://both', ['read']), // narrowed by remote
      r('wss://remote-only', ['read', 'write']),
    ];
    const union = unionRelayKind(local, remote, rw);
    const byUrl = new Map(union.map(x => [x.url, x.types]));

    expect(byUrl.get('wss://both')).toEqual(['read']);
    expect(byUrl.get('wss://local-only')).toEqual(['read', 'write']);
    expect(byUrl.get('wss://remote-only')).toEqual(['read', 'write']);
    expect(byUrl.get('wss://inbox')).toEqual(['inbox']); // untouched kind
    expect(union.length).toBe(4);
  });

  it('remote-only relay with explicit marker gets only that type', () => {
    const union = unionRelayKind([], [r('wss://w', ['write'])], rw);
    expect(union).toEqual([r('wss://w', ['write'])]);
  });
});

describe('trailing-slash normalization (2026-12-09 lesson)', () => {
  it('slash-only difference is NOT a diff', () => {
    const local = [r('wss://noornode.nostr1.com/', ['read', 'write', 'inbox'])];
    const remote = [r('wss://noornode.nostr1.com', ['read', 'write'])];
    expect(relayKindDiffers(local, remote, rw)).toBe(false);
  });

  it('union merges slash variants into one entry (remote marker wins)', () => {
    const local = [r('wss://bitcoinmajlis.nostr1.com/', ['read', 'write'])];
    const remote = [r('wss://bitcoinmajlis.nostr1.com', ['read'])];
    const union = unionRelayKind(local, remote, rw);
    expect(union.length).toBe(1);
    expect(union[0].url).toBe('wss://bitcoinmajlis.nostr1.com');
    expect(union[0].types).toEqual(['read']);
  });

  it('remote-only relay is stored without trailing slash', () => {
    const union = unionRelayKind(
      [],
      [r('wss://newrelay.example/', ['read', 'write'])],
      rw
    );
    expect(union[0].url).toBe('wss://newrelay.example');
  });
});

describe('mergeRemoteConsentView (one modal rules the whole list)', () => {
  it('merges kind 10002 and 10050 per url — one row, types unioned', () => {
    const relayList = [r('wss://a', ['read', 'write'])];
    const inboxList = [
      r('wss://a', ['inbox']),
      r('wss://inbox-only', ['inbox']),
    ];
    const view = mergeRemoteConsentView(relayList, inboxList);
    expect(view.length).toBe(2);
    const a = view.find(x => x.url === 'wss://a');
    expect(a?.types).toEqual(['read', 'write', 'inbox']);
    expect(view.find(x => x.url === 'wss://inbox-only')?.types).toEqual([
      'inbox',
    ]);
  });

  it('slash variants of the same url collapse into one row', () => {
    const view = mergeRemoteConsentView(
      [r('wss://a/', ['read', 'write'])],
      [r('wss://a', ['inbox'])]
    );
    expect(view.length).toBe(1);
    expect(view[0].url).toBe('wss://a');
    expect(view[0].types).toEqual(['read', 'write', 'inbox']);
  });

  it('handles missing lists', () => {
    expect(mergeRemoteConsentView(undefined, undefined)).toEqual([]);
    expect(mergeRemoteConsentView([r('wss://a', rw)], undefined)).toHaveLength(
      1
    );
  });
});

describe('dedupeRelaysByNormalizedUrl (repair pass)', () => {
  it('merges split entries: bitcoinmajlis (r/w) + slashed (i) → one (r/w/i)', () => {
    const split = [
      r('wss://bitcoinmajlis.nostr1.com', ['read', 'write']),
      r('wss://bitcoinmajlis.nostr1.com/', ['inbox']),
      r('wss://nos.lol/', ['read', 'write']),
    ];
    const { merged, changed } = dedupeRelaysByNormalizedUrl(split);
    expect(changed).toBe(true);
    expect(merged.length).toBe(2);
    const bm = merged.find(x => x.url === 'wss://bitcoinmajlis.nostr1.com');
    expect(bm?.types).toEqual(['read', 'write', 'inbox']);
  });

  it('clean list is a no-op (changed=false)', () => {
    const clean = [r('wss://a', rw), r('wss://b', ['read'])];
    const { merged, changed } = dedupeRelaysByNormalizedUrl(clean);
    expect(changed).toBe(false);
    expect(merged.length).toBe(2);
  });

  it('merges scalar fields defensively (isPaid/requiresAuth OR-ed)', () => {
    const split = [
      {
        ...r('wss://a/', rw),
        isPaid: true,
      },
      {
        ...r('wss://a', ['inbox']),
        requiresAuth: true,
      },
    ];
    const { merged, changed } = dedupeRelaysByNormalizedUrl(split);
    expect(changed).toBe(true);
    expect(merged[0].isPaid).toBe(true);
    expect(merged[0].requiresAuth).toBe(true);
    expect(merged[0].types).toEqual(['read', 'write', 'inbox']);
  });
});
