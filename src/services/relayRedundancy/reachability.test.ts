import { describe, expect, it } from 'vitest';
import {
  applyReachabilityResult,
  collectUnreachableGuarded,
  computeLiveAddSuggestions,
  computeReplaceSuggestion,
  dayStringOf,
  daysBetween,
  evaluateLiveReachability,
  pruneUnreachableState,
  RELAY_UNREACHABLE_REPLACE_DAYS,
} from './reachability';

describe('reachability — day counting', () => {
  it('first sighting = day 1', () => {
    const next = applyReachabilityResult({}, 'wss://a', false, '2026-12-09');
    expect(next['wss://a']).toEqual({ days: 1, lastDay: '2026-12-09' });
  });

  it('same-day checks change nothing', () => {
    let state = applyReachabilityResult({}, 'wss://a', false, '2026-12-09');
    state = applyReachabilityResult(state, 'wss://a', false, '2026-12-09');
    expect(state['wss://a']?.days).toBe(1);
  });

  it('every new observed day advances (offline-session gaps do NOT reset)', () => {
    let state = applyReachabilityResult({}, 'wss://a', false, '2026-12-01');
    state = applyReachabilityResult(state, 'wss://a', false, '2026-12-09');
    expect(state['wss://a']).toEqual({ days: 2, lastDay: '2026-12-09' });
  });

  it('a reachable check resets the chain', () => {
    let state = applyReachabilityResult({}, 'wss://a', false, '2026-12-01');
    state = applyReachabilityResult(state, 'wss://a', true, '2026-12-05');
    expect(state['wss://a']).toBeUndefined();
  });
});

describe('reachability — evaluation', () => {
  const configured = [
    { url: 'wss://a', types: ['read', 'write', 'inbox'] },
    { url: 'wss://b', types: ['read', 'write', 'inbox'] },
    { url: 'wss://readonly', types: ['read'] },
  ];

  it('read-only relays get a dead-day counter but no role count', () => {
    const result = evaluateLiveReachability({
      reachable: new Set(['wss://a', 'wss://b']),
      configured,
      state: {},
      today: '2026-12-09',
    });
    expect(result.reachableWriteCount).toBe(2);
    expect(result.reachableInboxCount).toBe(2);
    expect(result.newState['wss://readonly']).toEqual({
      days: 1,
      lastDay: '2026-12-09',
    });
  });

  it('a dead r/w/i relay reduces BOTH role counts', () => {
    const result = evaluateLiveReachability({
      reachable: new Set(['wss://b']),
      configured,
      state: {},
      today: '2026-12-09',
    });
    expect(result.reachableWriteCount).toBe(1);
    expect(result.reachableInboxCount).toBe(1);
  });

  it('marks replace-ready at the 7-day threshold, highest first', () => {
    const result = evaluateLiveReachability({
      reachable: new Set(),
      configured,
      state: {
        'wss://a': {
          days: RELAY_UNREACHABLE_REPLACE_DAYS + 1,
          lastDay: '2026-12-08',
        },
        'wss://b': {
          days: RELAY_UNREACHABLE_REPLACE_DAYS,
          lastDay: '2026-12-08',
        },
      },
      today: '2026-12-09',
    });
    expect(result.replaceReady.map(entry => entry.url)).toEqual([
      'wss://a',
      'wss://b',
    ]);
    expect(result.replaceReady[0]?.days).toBe(
      RELAY_UNREACHABLE_REPLACE_DAYS + 2
    );
  });

  it('prune drops entries for relays no longer configured', () => {
    const pruned = pruneUnreachableState(
      {
        'wss://a': { days: 3, lastDay: '2026-12-08' },
        'wss://gone': { days: 5, lastDay: '2026-12-08' },
      },
      ['wss://a']
    );
    expect(Object.keys(pruned)).toEqual(['wss://a']);
  });
});

describe('reachability — ADD suggestions', () => {
  const candidates = [
    { url: 'wss://x', name: 'X' },
    { url: 'wss://y', name: 'Y' },
    { url: 'wss://z' },
  ];

  it('0 reachable → 2 suggestions covering both roles', () => {
    const suggestions = computeLiveAddSuggestions({
      reachableWriteCount: 0,
      reachableInboxCount: 0,
      candidates,
      configuredUrls: [],
    });
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]?.roles).toContain('write');
    expect(suggestions[0]?.roles).toContain('inbox');
    expect(suggestions[1]?.roles).toContain('write');
  });

  it('1 reachable → 1 suggestion', () => {
    const suggestions = computeLiveAddSuggestions({
      reachableWriteCount: 1,
      reachableInboxCount: 1,
      candidates,
      configuredUrls: [],
    });
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.roles).toEqual(['read', 'write', 'inbox']);
  });

  it('excludes configured + excluded urls', () => {
    const suggestions = computeLiveAddSuggestions({
      reachableWriteCount: 0,
      reachableInboxCount: 0,
      candidates: [candidates[0]!],
      configuredUrls: ['wss://x'],
    });
    expect(suggestions).toEqual([]);
  });
});

describe('reachability — REPLACE suggestion', () => {
  it('covers the dead relay roles from a reachable pool candidate', () => {
    const suggestion = computeReplaceSuggestion({
      deadRoles: ['write', 'inbox'],
      candidates: [{ url: 'wss://x', name: 'X' }, { url: 'wss://y' }],
      configuredUrls: [],
    });
    expect(suggestion).not.toBeNull();
    expect(suggestion?.url).toBe('wss://x');
    expect(suggestion?.roles).toEqual(['read', 'write', 'inbox']);
  });

  it('null when no candidate is left', () => {
    expect(
      computeReplaceSuggestion({
        deadRoles: ['write'],
        candidates: [{ url: 'wss://x' }],
        configuredUrls: ['wss://x'],
      })
    ).toBeNull();
  });
});

describe('reachability — day helpers', () => {
  it('dayStringOf formats local calendar day', () => {
    expect(dayStringOf(new Date(2026, 11, 9, 23, 59).getTime())).toBe(
      '2026-12-09'
    );
  });

  it('daysBetween measures calendar days', () => {
    expect(daysBetween('2026-12-01', '2026-12-09')).toBe(8);
    expect(daysBetween('2026-12-09', '2026-12-09')).toBe(0);
  });
});

describe('collectUnreachableGuarded (ADD modal names the dead relays)', () => {
  it('lists unreachable relays with their guarded roles only', () => {
    const result = collectUnreachableGuarded(
      [
        { url: 'wss://dead-write', types: ['read', 'write'] },
        { url: 'wss://dead-inbox', types: ['read', 'inbox'] },
        { url: 'wss://alive', types: ['read', 'write', 'inbox'] },
        { url: 'wss://dead-read', types: ['read'] },
      ],
      new Set(['wss://alive'])
    );
    expect(result).toEqual([
      { url: 'wss://dead-write', roles: ['write'] },
      { url: 'wss://dead-inbox', roles: ['inbox'] },
    ]);
  });

  it('empty when everything answered', () => {
    const result = collectUnreachableGuarded(
      [{ url: 'wss://a', types: ['read', 'write'] }],
      new Set(['wss://a'])
    );
    expect(result).toEqual([]);
  });
});
