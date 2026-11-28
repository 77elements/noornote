import { describe, it, expect } from 'vitest';
import type { FollowVerdict } from './FollowVerificationService';
import {
  SUS_CAP,
  SUS_TTL_DAYS,
  capSus,
  mergeSusRegistries,
  pruneExpiredSus,
  verdictMarksSus,
  type SusSpamRegistry,
} from './SusSpamService';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const registry = (
  sus: Record<string, { mutedAt: number }>,
  whitelist: string[] = []
): SusSpamRegistry => ({ sus, whitelist });

describe('pruneExpiredSus', () => {
  it('keeps entries newer than the 14-day TTL', () => {
    const { registry: out, pruned } = pruneExpiredSus(
      registry({ a: { mutedAt: NOW - (SUS_TTL_DAYS - 1) * DAY } }),
      NOW
    );
    expect(pruned).toEqual([]);
    expect(out.sus['a']).toBeDefined();
  });

  it('drops entries at and beyond the TTL boundary', () => {
    const { registry: out, pruned } = pruneExpiredSus(
      registry({
        a: { mutedAt: NOW - SUS_TTL_DAYS * DAY },
        b: { mutedAt: NOW - (SUS_TTL_DAYS + 5) * DAY },
      }),
      NOW
    );
    expect(pruned.sort()).toEqual(['a', 'b']);
    expect(out.sus).toEqual({});
  });

  it('never touches the whitelist', () => {
    const { registry: out } = pruneExpiredSus(
      registry({ a: { mutedAt: NOW - 30 * DAY } }, ['a', 'b']),
      NOW
    );
    expect(out.whitelist).toEqual(['a', 'b']);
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

describe('verdictMarksSus', () => {
  const verdict = (v: FollowVerdict): FollowVerdict => v;

  it('never marks an author who follows back', () => {
    expect(
      verdictMarksSus(
        verdict({
          status: 'follows',
          followedAt: 1,
          theirFollowCount: 5,
        } as FollowVerdict)
      )
    ).toBe(false);
  });

  it('marks 0-follow non-follow-backs (spam bots)', () => {
    expect(
      verdictMarksSus(
        verdict({
          status: 'does-not-follow',
          theirFollowCount: 0,
        } as FollowVerdict)
      )
    ).toBe(true);
  });

  it('does NOT mark non-follow-backs with a follow list', () => {
    expect(
      verdictMarksSus(
        verdict({
          status: 'does-not-follow',
          theirFollowCount: 42,
        } as FollowVerdict)
      )
    ).toBe(false);
  });

  it('marks unknown/no-event (no kind:3 anywhere = follows nobody)', () => {
    expect(
      verdictMarksSus(
        verdict({ status: 'unknown', reason: 'no-event' } as FollowVerdict)
      )
    ).toBe(true);
  });

  it('never marks fetch failures or stale snapshots (false-positive guard)', () => {
    for (const reason of [
      'no-write-relays',
      'timeout',
      'error',
      'stale',
    ] as const) {
      expect(
        verdictMarksSus(verdict({ status: 'unknown', reason } as FollowVerdict))
      ).toBe(false);
    }
  });
});
