import { describe, it, expect } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import {
  MUTE_ORIGIN_TTL_DAYS,
  MUTE_RECYCLE_COUNT,
  MUTE_RECYCLE_THRESHOLD,
  MIN_CONFIRMING_RELAYS,
  SUS_CAP,
  SUS_CRITERIA_VERSION,
  capSus,
  evaluateFollowProbe,
  expiredMuteOrigins,
  mergeSusRegistries,
  pickRecyclableSusMutes,
  privateSusMuteTargets,
  probeMarksSus,
  withoutMuteOrigins,
  type FollowProbe,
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

const kind3 = (createdAt: number, follows: number): NostrEvent => ({
  id: `id-${createdAt}-${follows}`,
  pubkey: 'b'.repeat(64),
  created_at: createdAt,
  kind: 3,
  tags: Array.from({ length: follows }, (_, i) => [
    'p',
    `${i}`.padStart(64, '0'),
  ]),
  content: '',
  sig: '',
});

const relays = (eosed: number, timedOut = 0) => {
  const out: Record<string, { eosed: boolean }> = {};
  for (let i = 0; i < eosed; i++) out[`wss://eose${i}`] = { eosed: true };
  for (let i = 0; i < timedOut; i++)
    out[`wss://timeout${i}`] = { eosed: false };
  return out;
};

describe('evaluateFollowProbe', () => {
  it('found: newest kind:3 wins and its p-tag count is the follow count', () => {
    const probe = evaluateFollowProbe(
      [kind3(100, 5), kind3(300, 2), kind3(200, 9)],
      relays(3)
    );
    expect(probe.status).toBe('found');
    expect(probe.followCount).toBe(2);
  });

  it('found: an empty contact list means 0 follows (sus)', () => {
    const probe = evaluateFollowProbe([kind3(100, 0)], relays(0));
    expect(probe).toMatchObject({ status: 'found', followCount: 0 });
    expect(probeMarksSus(probe)).toBe(true);
  });

  it('found: a non-empty contact list is never sus', () => {
    const probe = evaluateFollowProbe([kind3(100, 42)], relays(0));
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('emptyConfirmed: no kind:3 but >= 3 clean EOSE answers → 0 follows (sus)', () => {
    const probe = evaluateFollowProbe([], relays(MIN_CONFIRMING_RELAYS));
    expect(probe).toMatchObject({
      status: 'emptyConfirmed',
      followCount: 0,
      eosedRelays: MIN_CONFIRMING_RELAYS,
    });
    expect(probeMarksSus(probe)).toBe(true);
  });

  it('inconclusive: fewer than 3 clean answers (timeouts) → never sus', () => {
    const probe = evaluateFollowProbe([], relays(2, 6));
    expect(probe).toMatchObject({ status: 'inconclusive', followCount: null });
    expect(probeMarksSus(probe)).toBe(false);
  });

  it('inconclusive: all relays timed out → never sus', () => {
    const probe = evaluateFollowProbe([], relays(0, 8));
    expect(probe.status).toBe('inconclusive');
    expect(probeMarksSus(probe)).toBe(false);
  });
});

describe('probeMarksSus', () => {
  const probe = (p: FollowProbe): FollowProbe => p;

  it('marks emptyConfirmed and found(0)', () => {
    expect(
      probeMarksSus(
        probe({ status: 'emptyConfirmed', followCount: 0, eosedRelays: 3 })
      )
    ).toBe(true);
    expect(
      probeMarksSus(probe({ status: 'found', followCount: 0, eosedRelays: 1 }))
    ).toBe(true);
  });

  it('never marks found(n>0) or inconclusive', () => {
    expect(
      probeMarksSus(probe({ status: 'found', followCount: 1, eosedRelays: 1 }))
    ).toBe(false);
    expect(
      probeMarksSus(
        probe({ status: 'inconclusive', followCount: null, eosedRelays: 0 })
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
    const local = registry({ a: { mutedAt: 100 } }, ['a']);
    const { registry: out, changed } = mergeSusRegistries(local, garbage);
    expect(out.sus['a']).toBeDefined();
    expect(out.whitelist).toEqual(['a']);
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
