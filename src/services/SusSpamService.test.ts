/** @vitest-environment jsdom */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  SusSpamService,
  MUTE_ORIGIN_TTL_DAYS,
  MUTE_RECYCLE_COUNT,
  MUTE_RECYCLE_THRESHOLD,
  MIN_CONFIRMING_READS,
  SUS_CAP,
  SUS_CRITERIA_VERSION,
  SUS_ENTRY_TTL_DAYS,
  capSus,
  evaluateFollowReads,
  expiredMuteOrigins,
  expiredSusEntries,
  followReadIsConclusive,
  mergeSusRegistries,
  pickRecyclableSusMutes,
  privateSusMuteTargets,
  probeMarksSus,
  withoutMuteOrigins,
  withoutSusEntries,
  type FollowProbe,
  type FollowRead,
  type SusSpamRegistry,
} from './SusSpamService';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const registry = (
  sus: Record<
    string,
    {
      mutedAt: number;
      muteAppliedAt?: number;
      manual?: boolean;
      criteria?: number;
    }
  >,
  whitelist: string[] = []
): SusSpamRegistry => ({ sus, whitelist });

describe('followReadIsConclusive', () => {
  it('conclusive: 0 follows, enough author relays, all EOSE', () => {
    expect(
      followReadIsConclusive({
        followCount: 0,
        authoritativeRelays: 2,
        authoritativeEosed: 2,
        evidence: 'author-relays',
      })
    ).toBe(true);
  });

  it('not conclusive: an author relay timed out (we never got to look)', () => {
    expect(
      followReadIsConclusive({
        followCount: 0,
        authoritativeRelays: 3,
        authoritativeEosed: 2,
        evidence: 'author-relays',
      })
    ).toBe(false);
  });

  it('not conclusive: too few relays', () => {
    expect(
      followReadIsConclusive({
        followCount: 0,
        authoritativeRelays: 1,
        authoritativeEosed: 1,
        evidence: 'author-relays',
      })
    ).toBe(false);
  });

  it('not conclusive when follows were found (nothing to confirm)', () => {
    expect(
      followReadIsConclusive({
        followCount: 5,
        authoritativeRelays: 2,
        authoritativeEosed: 2,
        evidence: 'author-relays',
      })
    ).toBe(false);
  });

  it('fallback: majority of the queried relays answering is enough (bot without relay list)', () => {
    expect(
      followReadIsConclusive({
        followCount: 0,
        authoritativeRelays: 14,
        authoritativeEosed: 10,
        evidence: 'queried-relays',
      })
    ).toBe(true);
  });

  it('fallback: a minority of answers is not enough', () => {
    expect(
      followReadIsConclusive({
        followCount: 0,
        authoritativeRelays: 14,
        authoritativeEosed: 4,
        evidence: 'queried-relays',
      })
    ).toBe(false);
  });
});

describe('evaluateFollowReads', () => {
  const empty = (
    authoritativeRelays = 2,
    authoritativeEosed = 2,
    evidence: FollowRead['evidence'] = 'author-relays'
  ): FollowRead => ({
    followCount: 0,
    authoritativeRelays,
    authoritativeEosed,
    evidence,
  });

  it('found: a real follow list is never sus', () => {
    const probe = evaluateFollowReads([
      {
        followCount: 103,
        authoritativeRelays: 2,
        authoritativeEosed: 2,
        evidence: 'author-relays',
      },
    ]);
    expect(probe).toMatchObject({ status: 'found', followCount: 103 });
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('found: any non-empty read wins over earlier empty reads (regression: sha follows 103)', () => {
    const probe = evaluateFollowReads([
      empty(),
      {
        followCount: 103,
        authoritativeRelays: 2,
        authoritativeEosed: 2,
        evidence: 'author-relays',
      },
    ]);
    expect(probe).toMatchObject({ status: 'found', followCount: 103 });
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('emptyConfirmed: two conclusive empty reads → 0 follows (sus)', () => {
    const probe = evaluateFollowReads(
      Array.from({ length: MIN_CONFIRMING_READS }, () => empty())
    );
    expect(probe).toMatchObject({
      status: 'emptyConfirmed',
      followCount: 0,
      reads: MIN_CONFIRMING_READS,
    });
    expect(probeMarksSus(probe)).toBe(true);
  });

  it('inconclusive: a single empty read is not enough → never sus', () => {
    const probe = evaluateFollowReads([empty()]);
    expect(probe).toMatchObject({ status: 'inconclusive', followCount: null });
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('inconclusive: no reads at all → never sus', () => {
    const probe = evaluateFollowReads([]);
    expect(probe.status).toBe('inconclusive');
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('inconclusive: a timed-out author relay blocks "0 follows"', () => {
    const probe = evaluateFollowReads([empty(3, 2), empty(3, 2)]);
    expect(probe.status).toBe('inconclusive');
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('sus: bot without relay list, majority of queried relays answered empty', () => {
    const probe = evaluateFollowReads([
      empty(14, 10, 'queried-relays'),
      empty(14, 9, 'queried-relays'),
    ]);
    expect(probe.status).toBe('emptyConfirmed');
    expect(probeMarksSus(probe)).toBe(true);
  });

  it('inconclusive: too few authoritative relays (author unknown to us)', () => {
    const probe = evaluateFollowReads([empty(1, 1), empty(1, 1)]);
    expect(probe.status).toBe('inconclusive');
    expect(probeMarksSus(probe)).toBe(false);
  });
});

describe('probeMarksSus', () => {
  const probe = (p: FollowProbe): FollowProbe => p;

  it('marks emptyConfirmed and found(0)', () => {
    expect(
      probeMarksSus(
        probe({ status: 'emptyConfirmed', followCount: 0, reads: 2 })
      )
    ).toBe(true);
    expect(
      probeMarksSus(probe({ status: 'found', followCount: 0, reads: 1 }))
    ).toBe(true);
  });

  it('never marks found(n>0) or inconclusive', () => {
    expect(
      probeMarksSus(probe({ status: 'found', followCount: 1, reads: 1 }))
    ).toBe(false);
    expect(
      probeMarksSus(
        probe({ status: 'inconclusive', followCount: null, reads: 0 })
      )
    ).toBe(false);
  });
});

describe('capSus', () => {
  it('keeps the registry unchanged under the cap', () => {
    const input = registry({ a: { mutedAt: 1 }, b: { mutedAt: 2 } });
    const { registry: out, dropped } = capSus(input, 10);
    expect(dropped).toEqual([]);
    expect(out).toBe(input); // same reference — no copy churn
  });

  it('drops the OLDEST entries first when over the cap', () => {
    const input = registry({
      old1: { mutedAt: 100 },
      old2: { mutedAt: 200 },
      new1: { mutedAt: 300 },
      new2: { mutedAt: 400 },
    });
    const { registry: out, dropped } = capSus(input, 2);
    expect(dropped).toEqual(['old1', 'old2']);
    expect(Object.keys(out.sus).sort()).toEqual(['new1', 'new2']);
  });

  it('keeps the whitelist even when sus entries are dropped', () => {
    const input = registry({ a: { mutedAt: 1 }, b: { mutedAt: 2 } }, ['a']);
    const { registry: out, dropped } = capSus(input, 1);
    expect(dropped).toEqual(['a']);
    expect(out.whitelist).toEqual(['a']);
  });

  it('safety-net cap is 1000', () => {
    expect(SUS_CAP).toBe(1000);
  });
});

describe('mergeSusRegistries', () => {
  it('keeps the local entry when it is newer (LWW per entry)', () => {
    const local = registry({ a: { mutedAt: 200 } });
    const { registry: out, changed } = mergeSusRegistries(
      local,
      registry({ a: { mutedAt: 100 } }) as unknown as Record<string, unknown>
    );
    expect(out.sus['a']?.mutedAt).toBe(200);
    expect(changed).toBe(false);
  });

  it('takes the remote entry when it is newer', () => {
    const local = registry({ a: { mutedAt: 100 } });
    const { registry: out, changed } = mergeSusRegistries(
      local,
      registry({ a: { mutedAt: 300 } }) as unknown as Record<string, unknown>
    );
    expect(out.sus['a']?.mutedAt).toBe(300);
    expect(changed).toBe(true);
  });

  it('adds sus entries only present remotely', () => {
    const { registry: out, changed } = mergeSusRegistries(
      registry({ a: { mutedAt: 100 } }),
      registry({
        a: { mutedAt: 100 },
        b: { mutedAt: 150 },
      }) as unknown as Record<string, unknown>
    );
    expect(out.sus['b']?.mutedAt).toBe(150);
    expect(changed).toBe(true);
  });

  it('carries the newest mute origin across devices', () => {
    const local = registry({ a: { mutedAt: 100, muteAppliedAt: 500 } });
    const { registry: out } = mergeSusRegistries(
      local,
      registry({
        a: { mutedAt: 300, muteAppliedAt: 200 },
      }) as unknown as Record<string, unknown>
    );
    expect(out.sus['a']?.mutedAt).toBe(300);
    expect(out.sus['a']?.muteAppliedAt).toBe(500);
  });

  it('unions the whitelist without duplicates', () => {
    const { registry: out, changed } = mergeSusRegistries(
      registry({}, ['a', 'b']),
      registry({}, ['b', 'c']) as unknown as Record<string, unknown>
    );
    expect(out.whitelist.sort()).toEqual(['a', 'b', 'c']);
    expect(changed).toBe(true);
  });

  it('never throws on malformed relay data', () => {
    const garbage = {
      sus: 'not-an-object',
      whitelist: 'also-not-an-array',
      extra: 42,
    } as unknown as Record<string, unknown>;
    const local = registry({ a: { mutedAt: 100 } }, ['other']);
    const { registry: out, changed } = mergeSusRegistries(local, garbage);
    expect(out.sus['a']).toBeDefined();
    expect(out.whitelist).toEqual(['other']);
    expect(changed).toBe(false);
  });

  it('skips sus entries with malformed shape', () => {
    const { registry: out } = mergeSusRegistries(registry({}), {
      sus: { bad: { mutedAt: 'nope' }, worse: 5, good: { mutedAt: 7 } },
    } as unknown as Record<string, unknown>);
    expect(out.sus['bad']).toBeUndefined();
    expect(out.sus['worse']).toBeUndefined();
    expect(out.sus['good']?.mutedAt).toBe(7);
  });

  it('whitelist wins: drops a remote sus entry for a locally whitelisted pubkey', () => {
    // 2026-12-06: device A classified the author, the user said "Not spam"
    // on device B — the stale classification must never resurrect here.
    const { registry: out, changed } = mergeSusRegistries(
      registry({ other: { mutedAt: 100 } }, ['a']),
      registry({ a: { mutedAt: 900 } }) as unknown as Record<string, unknown>
    );
    expect(out.sus['a']).toBeUndefined();
    expect(out.sus['other']).toBeDefined();
    expect(out.whitelist).toEqual(['a']);
    expect(changed).toBe(false);
  });

  it('whitelist wins: drops a remote sus entry the remote also whitelists', () => {
    const { registry: out } = mergeSusRegistries(registry({}), {
      sus: { a: { mutedAt: 900 } },
      whitelist: ['a'],
    } as unknown as Record<string, unknown>);
    expect(out.sus['a']).toBeUndefined();
    expect(out.whitelist).toEqual(['a']);
  });

  it('whitelist wins: prunes stale local coexistence (sus + whitelisted)', () => {
    // Pre-fix registries can carry the pubkey in BOTH halves; the merge
    // normalizes so the display guard never fights the merge.
    const { registry: out, changed } = mergeSusRegistries(
      registry({ a: { mutedAt: 100 } }, ['a']),
      registry({}) as unknown as Record<string, unknown>
    );
    expect(out.sus['a']).toBeUndefined();
    expect(out.whitelist).toEqual(['a']);
    expect(changed).toBe(true);
  });

  it('whitelist wins: newer remote classification does not override "Not spam"', () => {
    const { registry: out, changed } = mergeSusRegistries(
      registry({}, ['a']),
      registry({ a: { mutedAt: Date.now() + 999_999 } }) as unknown as Record<
        string,
        unknown
      >
    );
    expect(out.sus['a']).toBeUndefined();
    expect(out.whitelist).toEqual(['a']);
    expect(changed).toBe(false);
  });
});

describe('pickRecyclableSusMutes', () => {
  it('returns the OLDEST mute origins first', () => {
    const input = registry({
      old1: { mutedAt: 1, muteAppliedAt: 100 },
      old2: { mutedAt: 2, muteAppliedAt: 200 },
      new1: { mutedAt: 3, muteAppliedAt: 300 },
      new2: { mutedAt: 4, muteAppliedAt: 400 },
    });
    const muted = new Set(Object.keys(input.sus));
    expect(pickRecyclableSusMutes(input, muted, 2)).toEqual(['old1', 'old2']);
  });

  it('never picks real user mutes that are not in the registry', () => {
    const input = registry({ sus1: { mutedAt: 1, muteAppliedAt: 100 } });
    expect(pickRecyclableSusMutes(input, new Set(['realmute']), 100)).toEqual(
      []
    );
  });

  it('never picks entries without a mute origin (manual / classified only)', () => {
    const input = registry({
      manual: { mutedAt: 1, manual: true },
      classified: { mutedAt: 2 },
      spamMuted: { mutedAt: 3, muteAppliedAt: 300 },
    });
    const muted = new Set(Object.keys(input.sus));
    expect(pickRecyclableSusMutes(input, muted, 100)).toEqual(['spamMuted']);
  });

  it('skips mute origins whose pubkey is no longer muted', () => {
    const input = registry({
      mutedOld: { mutedAt: 1, muteAppliedAt: 100 },
      unmuted: { mutedAt: 2, muteAppliedAt: 50 },
    });
    expect(pickRecyclableSusMutes(input, new Set(['mutedOld']), 2)).toEqual([
      'mutedOld',
    ]);
  });

  it('caps at the requested count', () => {
    const input = registry(
      Object.fromEntries(
        Array.from({ length: 150 }, (_, i) => [
          `pk${i}`,
          { mutedAt: i, muteAppliedAt: i },
        ])
      )
    );
    const muted = new Set(Object.keys(input.sus));
    expect(pickRecyclableSusMutes(input, muted, 100)).toHaveLength(100);
  });

  it('recycle constants match the spec (threshold 1000, count 100)', () => {
    expect(MUTE_RECYCLE_THRESHOLD).toBe(1000);
    expect(MUTE_RECYCLE_COUNT).toBe(100);
  });
});

describe('expiredMuteOrigins', () => {
  it('returns origins at and beyond the 7-day boundary', () => {
    const input = registry({
      fresh: {
        mutedAt: 1,
        muteAppliedAt: NOW - (MUTE_ORIGIN_TTL_DAYS - 1) * DAY,
      },
      atBoundary: {
        mutedAt: 2,
        muteAppliedAt: NOW - MUTE_ORIGIN_TTL_DAYS * DAY,
      },
      older: {
        mutedAt: 3,
        muteAppliedAt: NOW - (MUTE_ORIGIN_TTL_DAYS + 5) * DAY,
      },
    });
    expect(expiredMuteOrigins(input, NOW).sort()).toEqual([
      'atBoundary',
      'older',
    ]);
  });

  it('never expires entries without a mute origin (classification only)', () => {
    const input = registry({
      manual: { mutedAt: 1, manual: true },
      classified: { mutedAt: 2 },
    });
    expect(expiredMuteOrigins(input, NOW)).toEqual([]);
  });

  it('the TTL is 7 days', () => {
    expect(MUTE_ORIGIN_TTL_DAYS).toBe(7);
  });
});

describe('withoutMuteOrigins', () => {
  it('drops only the mute origin, keeping the classification', () => {
    const input = registry({
      a: { mutedAt: 1, muteAppliedAt: 100, criteria: SUS_CRITERIA_VERSION },
      b: { mutedAt: 2, muteAppliedAt: 200 },
    });
    const out = withoutMuteOrigins(input, ['a']);
    expect(out.sus['a']).toEqual({
      mutedAt: 1,
      criteria: SUS_CRITERIA_VERSION,
    });
    expect(out.sus['a']?.muteAppliedAt).toBeUndefined();
    expect(out.sus['b']?.muteAppliedAt).toBe(200);
  });

  it('never touches the whitelist and returns the input for an empty list', () => {
    const input = registry({ a: { mutedAt: 1 } }, ['a']);
    expect(withoutMuteOrigins(input, [])).toBe(input);
    expect(withoutMuteOrigins(input, ['a']).whitelist).toEqual(['a']);
  });
});

describe('expiredSusEntries', () => {
  it('returns classifications at and beyond the 7-day boundary', () => {
    const input = registry({
      fresh: { mutedAt: NOW - (SUS_ENTRY_TTL_DAYS - 1) * DAY },
      atBoundary: { mutedAt: NOW - SUS_ENTRY_TTL_DAYS * DAY },
      older: { mutedAt: NOW - (SUS_ENTRY_TTL_DAYS + 5) * DAY },
    });
    expect(expiredSusEntries(input, new Set(), NOW).sort()).toEqual([
      'atBoundary',
      'older',
    ]);
  });

  it('never prunes an author that is still muted (mute stamp must survive)', () => {
    const input = registry({
      mutedOld: { mutedAt: NOW - 30 * DAY, muteAppliedAt: NOW - 30 * DAY },
      unmutedOld: { mutedAt: NOW - 30 * DAY },
    });
    expect(expiredSusEntries(input, new Set(['mutedOld']), NOW)).toEqual([
      'unmutedOld',
    ]);
  });

  it('prunes manual entries too — only the whitelist is forever', () => {
    const input = registry(
      { manualOld: { mutedAt: NOW - 30 * DAY, manual: true } },
      ['manualOld']
    );
    expect(expiredSusEntries(input, new Set(), NOW)).toEqual(['manualOld']);
    expect(input.whitelist).toEqual(['manualOld']);
  });

  it('the TTL is 7 days', () => {
    expect(SUS_ENTRY_TTL_DAYS).toBe(7);
  });
});

describe('withoutSusEntries', () => {
  it('drops whole classifications, keeps the rest and the whitelist', () => {
    const input = registry(
      {
        a: { mutedAt: 1, criteria: SUS_CRITERIA_VERSION },
        b: { mutedAt: 2, manual: true },
      },
      ['c']
    );
    const out = withoutSusEntries(input, ['a']);
    expect(Object.keys(out.sus)).toEqual(['b']);
    expect(out.whitelist).toEqual(['c']);
  });

  it('returns the input for an empty list', () => {
    const input = registry({ a: { mutedAt: 1 } });
    expect(withoutSusEntries(input, [])).toBe(input);
  });
});

describe('privateSusMuteTargets', () => {
  const status = (
    pub: boolean,
    priv: boolean
  ): Map<string, { public: boolean; private: boolean }> =>
    new Map(Object.entries({ a: { public: pub, private: priv } }));

  it('targets sus entries muted privately only (the legacy DM spam flow)', () => {
    const input = registry({ a: { mutedAt: 1 } });
    expect(privateSusMuteTargets(input, status(false, true))).toEqual(['a']);
  });

  it('targets sus entries listed in both halves (drop the private half)', () => {
    const input = registry({ a: { mutedAt: 1 } });
    expect(privateSusMuteTargets(input, status(true, true))).toEqual(['a']);
  });

  it('never targets sus entries already muted publicly only', () => {
    const input = registry({ a: { mutedAt: 1 } });
    expect(privateSusMuteTargets(input, status(true, false))).toEqual([]);
  });

  it('never targets non-sus private mutes (real user mutes stay untouched)', () => {
    const input = registry({});
    expect(privateSusMuteTargets(input, status(false, true))).toEqual([]);
  });

  it('never targets sus entries with no mute information', () => {
    const input = registry({ a: { mutedAt: 1 } });
    expect(privateSusMuteTargets(input, new Map())).toEqual([]);
  });
});

// ===========================================================================
// Instance reads: isSus must honor the whitelist ("Not spam" is permanent).
// The service's constructor chain is mocked down to the storage seam; the
// registry under test is injected through PerAccountLocalStorage.get.
// ===========================================================================

const stubs = vi.hoisted(() => {
  const PK = 'aa'.repeat(32);
  const state = {
    pk: PK as string | null,
    stored: { sus: {}, whitelist: [] } as Record<string, unknown>,
  };
  return { PK, state };
});

vi.mock('./AuthService', () => ({
  AuthService: {
    getInstance: () => ({
      getCurrentUser: () =>
        stubs.state.pk ? { pubkey: stubs.state.pk } : null,
    }),
  },
}));

vi.mock('./PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: {
    getInstance: () => ({
      get: (_key: string, defaultValue: unknown) =>
        stubs.state.stored ?? defaultValue,
      set: (_key: string, value: unknown) => {
        stubs.state.stored = value;
      },
    }),
  },
  StorageKeys: { SUS_SPAM_REGISTRY: 'noornote_sus_spam_registry' },
}));

vi.mock('./transport/NostrTransport', () => ({
  NostrTransport: { getInstance: () => ({}) },
}));

describe('SusSpamService instance reads (whitelist precedence)', () => {
  afterEach(() => {
    SusSpamService.getInstance().destroy();
    stubs.state.pk = stubs.PK;
    stubs.state.stored = { sus: {}, whitelist: [] };
  });

  it('isSus returns false for a whitelisted pubkey even with a stale sus entry', () => {
    // Stale pre-fix coexistence in persisted storage must not resurrect
    // the author in the Sus tab — the whitelist guard decides.
    stubs.state.stored = {
      sus: { [stubs.PK]: { mutedAt: 1 } },
      whitelist: [stubs.PK],
    };
    expect(SusSpamService.getInstance().isSus(stubs.PK)).toBe(false);
    expect(SusSpamService.getInstance().isWhitelisted(stubs.PK)).toBe(true);
  });

  it('isSus returns true for a sus entry without a whitelist entry', () => {
    stubs.state.stored = { sus: { [stubs.PK]: { mutedAt: 1 } }, whitelist: [] };
    expect(SusSpamService.getInstance().isSus(stubs.PK)).toBe(true);
  });

  it('isSus returns false for an unknown pubkey', () => {
    stubs.state.stored = { sus: {}, whitelist: [] };
    expect(SusSpamService.getInstance().isSus('ff'.repeat(32))).toBe(false);
  });
});
