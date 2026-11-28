/**
 * Pure tests for the relay-list consent helpers (NIP-65 kind 10002 /
 * NIP-17 kind 10050): the Amethyst lesson — a newer published list must
 * never silently overwrite the local one, and "merge" must lose nothing.
 */

import { describe, expect, it } from 'vitest';
import {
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
