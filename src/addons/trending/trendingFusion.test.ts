import { describe, it, expect } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import {
  fuseTrendingLists,
  isGmPost,
  isBridgedContent,
} from './trendingFusion';

function ev(id: string, createdAt: number, tags: string[][] = []): NostrEvent {
  return {
    id,
    kind: 1,
    pubkey: 'a'.repeat(64),
    created_at: createdAt,
    content: `note ${id}`,
    tags,
    sig: 'sig',
  } as unknown as NostrEvent;
}

describe('fuseTrendingLists', () => {
  it('fuses ranks from multiple lists (consensus outranks single-source head)', () => {
    // List A: a is #1, b is #2. List B: b is #1, a is #2. C is #1 in A only.
    const listA = [ev('a', 100), ev('c', 90), ev('b', 80)];
    const listB = [ev('b', 70), ev('a', 60)];

    const fused = fuseTrendingLists([listA, listB]);
    const byId = new Map(fused.map(e => [e.event.id, e]));

    // RRF: a = 1/60 + 1/61 ≈ 0.03306 > b = 1/60 + 1/62 ≈ 0.0328 —
    // both consensus pairs beat c's single-source 1/61; the single-list
    // head never dominates (that IS the point of the k dampening).
    expect(fused[0]?.event.id).toBe('a');
    expect(fused[1]?.event.id).toBe('b');
    expect(fused[2]?.event.id).toBe('c');
    expect(byId.get('a')?.contributors).toBe(2);
    expect(byId.get('b')?.contributors).toBe(2);
    expect(byId.get('c')?.contributors).toBe(1);
  });

  it('dedups the same event across lists (score accumulates, one entry)', () => {
    const shared = ev('x', 500);
    const fused = fuseTrendingLists([[shared, ev('y', 100)], [shared]]);
    expect(fused).toHaveLength(2);
    expect(fused.filter(e => e.event.id === 'x')).toHaveLength(1);
    expect(fused.find(e => e.event.id === 'x')?.contributors).toBe(2);
    expect(fused.find(e => e.event.id === 'x')?.score).toBe(1 / 60 + 1 / 60);
  });

  it('drops bridged content (proxy tag, Mostr/ActivityPub firehose)', () => {
    const bridged = ev('p', 100, [
      ['proxy', 'https://mostr.pub', 'activitypub'],
    ]);
    const fused = fuseTrendingLists([[bridged, ev('n', 50)]]);
    expect(fused).toHaveLength(1);
    expect(fused[0]?.event.id).toBe('n');
  });

  it('handles empty lists and an all-empty input', () => {
    expect(fuseTrendingLists([])).toEqual([]);
    expect(fuseTrendingLists([[]])).toEqual([]);
  });

  it('isBridgedContent detects the proxy tag only', () => {
    expect(isBridgedContent(ev('a', 1, [['proxy', 'x', 'nostr']]))).toBe(true);
    expect(isBridgedContent(ev('b', 1, [['t', 'nostr']]))).toBe(false);
    expect(isBridgedContent(ev('c', 1))).toBe(false);
  });
});

describe('isGmPost — the GM filter detector', () => {
  it('matches GM/Good morning at the very start', () => {
    expect(isGmPost('GM')).toBe(true);
    expect(isGmPost('gm')).toBe(true);
    expect(isGmPost('GM 🌞')).toBe(true);
    expect(isGmPost('Good morning')).toBe(true);
    expect(isGmPost('Good morning everyone')).toBe(true);
    // Not at the start → never filtered.
    expect(isGmPost('hey GM')).toBe(false);
    expect(isGmPost('The GM debate is back')).toBe(false);
  });

  it('GM followed by an image URL is the classic noise post', () => {
    expect(isGmPost('GM\nhttps://i.nostr.build/abc.jpg')).toBe(true);
    expect(isGmPost('Good morning https://haven.dergigi.com/x')).toBe(true);
    expect(isGmPost('GM\nhttps://a.jpg https://b.png')).toBe(true);
  });

  it('more than 2 text lines after the greeting = substance, NOT filtered', () => {
    expect(isGmPost('GM\nline one\nline two\nline three')).toBe(false);
    expect(
      isGmPost(
        'Good morning\nFirst paragraph of actual content.\nSecond paragraph with real substance.\nThird line.'
      )
    ).toBe(false);
  });

  it('GM + up to 2 text lines is filtered (user spec)', () => {
    expect(isGmPost('GM\nhttps://img.jpg\nshort caption')).toBe(true);
    expect(isGmPost('GM\none line\ntwo lines')).toBe(true);
  });

  it('empty and near-empty inputs', () => {
    expect(isGmPost('')).toBe(false);
    expect(isGmPost('   ')).toBe(false);
    expect(isGmPost('GM   ')).toBe(true);
  });
});
