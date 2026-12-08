/**
 * Relay-Redundancy Guard — pure evaluation matrix
 * (docs/todos/relay-redundancy-guard.md §3.2 + §11).
 *
 * Law: the guard NEVER nags unnecessarily. Read side is intentionally
 * unchecked (aggregator coverage); unknown published counts are not an
 * issue; suppression beats evaluation.
 */

import { describe, expect, it } from 'vitest';
import {
  computeSuggestions,
  evaluateRelayRedundancy,
  RELAY_REDUNDANCY_MIN,
} from './evaluate';
import { RELAY_POOL } from './relayPool';

const base = {
  configWriteCount: 2,
  configInboxCount: 0,
  publishedWriteCount: undefined as number | undefined,
  publishedInboxCount: undefined as number | undefined,
  localRelayMode: false,
  loggedIn: true,
};

describe('evaluateRelayRedundancy', () => {
  it('minimum is 2', () => {
    expect(RELAY_REDUNDANCY_MIN).toBe(2);
  });

  it('returns null in the healthy 2/2 state', () => {
    expect(
      evaluateRelayRedundancy({
        ...base,
        publishedWriteCount: 2,
        publishedInboxCount: 2,
      })
    ).toBeNull();
  });

  it('returns null when everything is better than needed', () => {
    expect(
      evaluateRelayRedundancy({
        ...base,
        configWriteCount: 5,
        publishedWriteCount: 4,
        publishedInboxCount: 3,
      })
    ).toBeNull();
  });

  // ── write matrix (config is the actual publishContent target) ──

  it.each([0, 1])('writeIssue at configWrite=%i', count => {
    expect(
      evaluateRelayRedundancy({ ...base, configWriteCount: count })
    ).toEqual({ writeIssue: true, inboxIssue: false });
  });

  it('no writeIssue at configWrite=2 even without remote data', () => {
    expect(evaluateRelayRedundancy(base)).toBeNull();
  });

  it.each([0, 1])('writeIssue on thin PUBLISHED 10002 (write=%i)', count => {
    expect(
      evaluateRelayRedundancy({ ...base, publishedWriteCount: count })
    ).toEqual({ writeIssue: true, inboxIssue: false });
  });

  it('published-unknown never causes a write issue by itself', () => {
    expect(
      evaluateRelayRedundancy({ ...base, publishedWriteCount: undefined })
    ).toBeNull();
  });

  // ── inbox matrix (published 10050 is the cross-client contract) ──

  it.each([0, 1])('inboxIssue on thin PUBLISHED 10050 (inbox=%i)', count => {
    expect(
      evaluateRelayRedundancy({ ...base, publishedInboxCount: count })
    ).toEqual({ writeIssue: false, inboxIssue: true });
  });

  it('config inbox=0 is NOT an issue (local fallback union covers receive)', () => {
    expect(
      evaluateRelayRedundancy({ ...base, publishedInboxCount: 2 })
    ).toBeNull();
  });

  it('published-unknown inbox never nags (legacy NIP-07 accounts)', () => {
    expect(
      evaluateRelayRedundancy({ ...base, publishedInboxCount: undefined })
    ).toBeNull();
  });

  it('configInbox=1 IS an issue even when the 10050 is unknown (user test 2026-12-07)', () => {
    expect(evaluateRelayRedundancy({ ...base, configInboxCount: 1 })).toEqual({
      writeIssue: false,
      inboxIssue: true,
    });
  });

  it('configInbox=1 nags even against a healthy published 10050 (the NEXT publish would be thin)', () => {
    expect(
      evaluateRelayRedundancy({
        ...base,
        configInboxCount: 1,
        publishedInboxCount: 2,
      })
    ).toEqual({ writeIssue: false, inboxIssue: true });
  });

  it('configInbox=2 with published unknown → no issue', () => {
    expect(
      evaluateRelayRedundancy({ ...base, configInboxCount: 2 })
    ).toBeNull();
  });

  it('both issues together', () => {
    expect(
      evaluateRelayRedundancy({
        ...base,
        configWriteCount: 1,
        publishedInboxCount: 1,
      })
    ).toEqual({ writeIssue: true, inboxIssue: true });
  });

  // ── suppression (never nag unnecessarily) ──

  it('suppresses when logged out', () => {
    expect(
      evaluateRelayRedundancy({ ...base, configWriteCount: 0, loggedIn: false })
    ).toBeNull();
  });

  it('suppresses in local-relay (sovereignty) mode', () => {
    expect(
      evaluateRelayRedundancy({
        ...base,
        configWriteCount: 0,
        localRelayMode: true,
      })
    ).toBeNull();
  });
});

describe('computeSuggestions', () => {
  it('PROMOTES existing read-only relays before suggesting new ones', () => {
    const suggestions = computeSuggestions(
      [
        { url: 'wss://a.example', types: ['read'] },
        { url: 'wss://b.example', types: ['read'] },
        { url: 'wss://c.example', types: ['read', 'write'] },
      ],
      true, // writeIssue (only 1 write)
      false,
      RELAY_POOL
    );
    // One promote closes the gap (c already counts as write) — no new
    // relay is suggested.
    expect(suggestions).toEqual([
      {
        url: 'wss://a.example',
        roles: ['write'],
        kind: 'promote',
        currentTypes: ['read'],
      },
    ]);
  });

  it('one promote can cover BOTH wanted roles (intersection principle)', () => {
    const suggestions = computeSuggestions(
      [{ url: 'wss://a.example', types: ['read'] }],
      true,
      true,
      RELAY_POOL
    );
    // First suggestion is the promote granting write+inbox in one entry.
    expect(suggestions[0]).toEqual({
      url: 'wss://a.example',
      roles: ['write', 'inbox'],
      kind: 'promote',
      currentTypes: ['read'],
    });
    // Remaining gap filled by a catalog add.
    expect(suggestions[1]?.kind).toBe('add');
  });

  it('no promote when relays already have all wanted roles — falls back to adds', () => {
    const suggestions = computeSuggestions(
      [{ url: 'wss://a.example', types: ['read', 'write', 'inbox'] }],
      true,
      true,
      RELAY_POOL
    );
    expect(suggestions.every(suggestion => suggestion.kind === 'add')).toBe(
      true
    );
    expect(
      suggestions.every(
        suggestion => !suggestion.url.startsWith('wss://a.example')
      )
    ).toBe(true);
  });

  it('caps suggestions at the given maximum', () => {
    const configured = Array.from({ length: 10 }, (_, i) => ({
      url: `wss://existing${i}.example`,
      types: ['read'],
    }));
    const suggestions = computeSuggestions(
      configured,
      true,
      false,
      RELAY_POOL,
      3
    );
    expect(suggestions.length).toBeLessThanOrEqual(3);
  });

  it('no suggestions when there is no issue', () => {
    expect(computeSuggestions([], false, false, RELAY_POOL)).toEqual([]);
  });

  it('excludes failed candidates (retry suggests a DIFFERENT relay)', () => {
    const configured = [
      { url: 'wss://a.example', types: ['read'] },
      { url: 'wss://b.example', types: ['read'] },
    ];
    const suggestions = computeSuggestions(
      configured,
      true, // writeIssue (0 write)
      false,
      RELAY_POOL,
      3,
      ['wss://a.example'] // just failed to accept the publish
    );
    expect(suggestions.map(suggestion => suggestion.url)).not.toContain(
      'wss://a.example'
    );
    expect(suggestions[0]).toEqual({
      url: 'wss://b.example',
      roles: ['write'],
      kind: 'promote',
      currentTypes: ['read'],
    });
  });

  it('suggests read as a default role on catalog adds (user 2026-12-07)', () => {
    const suggestions = computeSuggestions([], true, true, RELAY_POOL);
    expect(suggestions[0]?.kind).toBe('add');
    expect(suggestions[0]?.roles).toEqual(['read', 'write', 'inbox']);
  });

  it('promote of a relay lacking read also adds read', () => {
    const suggestions = computeSuggestions(
      [{ url: 'wss://a.example', types: ['write'] }],
      false, // write already covered
      true, // inbox gap
      RELAY_POOL
    );
    expect(suggestions[0]).toEqual({
      url: 'wss://a.example',
      roles: ['read', 'inbox'],
      kind: 'promote',
      currentTypes: ['write'],
    });
  });

  it('promote does NOT duplicate read when the relay already has it', () => {
    const suggestions = computeSuggestions(
      [{ url: 'wss://a.example', types: ['read', 'write'] }],
      false,
      true,
      RELAY_POOL
    );
    expect(suggestions[0]?.roles).toEqual(['inbox']);
  });
});
