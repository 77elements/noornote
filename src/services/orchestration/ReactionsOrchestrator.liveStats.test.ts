// @vitest-environment jsdom
/**
 * Tests for ReactionsOrchestrator.startLiveStats/stopLiveStats — the
 * real-time interaction subscription on the SNV (docs/todos/snv-live-interactions.md).
 *
 * Focus: the memory-leak-sensitive lifecycle (restart-safety, teardown via
 * unsubscribeLive, orchestrator-destroy teardown) and the create-if-missing
 * cache fix (fast reactors arriving before the initial detailed-stats fetch).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

type LiveEventHandler = (event: NostrEvent) => void;

const {
  liveHandlers,
  subscribeLiveMock,
  unsubscribeLiveMock,
  transportFetchMock,
  detailFetchEvents,
} = vi.hoisted(() => {
  const liveHandlers = new Map<string, LiveEventHandler>();
  const transportFetchMock = vi.fn();
  const detailFetchEvents: NostrEvent[] = [];
  const subscribeLiveMock =
    vi.fn<
      (
        relays: string[],
        filters: unknown,
        subId: string,
        onEvent: LiveEventHandler
      ) => void
    >();
  const unsubscribeLiveMock = vi.fn<(subId: string) => void>();
  return {
    liveHandlers,
    subscribeLiveMock,
    unsubscribeLiveMock,
    transportFetchMock,
    detailFetchEvents,
  };
});

vi.mock('../services/DiagnosticLogger', () => ({
  diagLog: vi.fn(),
}));
vi.mock('../transport/NostrTransport', () => ({
  NostrTransport: {
    getInstance: () => ({
      getReadRelays: () => ['wss://relay.test'],
      subscribeLive: (
        relays: string[],
        filters: unknown,
        subId: string,
        onEvent: LiveEventHandler
      ) => {
        subscribeLiveMock(relays, filters, subId, onEvent);
        liveHandlers.set(subId, onEvent);
      },
      unsubscribeLive: (subId: string) => {
        unsubscribeLiveMock(subId);
        liveHandlers.delete(subId);
      },
      fetch: transportFetchMock,
      subscribe: vi.fn(
        (
          _relays: string[],
          _filters: unknown,
          handlers: { onEvent: (e: never) => void; onEose: () => void }
        ) => {
          // Deliver the scripted detail-fetch events, then EOSE (microtask)
          detailFetchEvents.forEach(e => handlers.onEvent(e as never));
          void Promise.resolve().then(() => handlers.onEose());
          return Promise.resolve({ close: vi.fn() });
        }
      ),
    }),
  },
}));

vi.mock('../SystemLogger', async () => {
  const { systemLoggerMock } = await import('./orchestratorTestMocks');
  return systemLoggerMock;
});

vi.mock('../RelayConfig', async () => {
  const { relayConfigMock } = await import('./orchestratorTestMocks');
  return relayConfigMock;
});

vi.mock('../UserProfileService', async () => {
  const { userProfileMock } = await import('./orchestratorTestMocks');
  return userProfileMock;
});

vi.mock('../../lists/mutes', async () => {
  const { mutesMock } = await import('./orchestratorTestMocks');
  return mutesMock;
});

vi.mock('../SusSpamService', async () => {
  const { susSpamMock } = await import('./orchestratorTestMocks');
  return susSpamMock;
});

const { verificationMock } = vi.hoisted(() => ({
  verificationMock: {
    verifyEvent: vi.fn(
      () => ({ valid: true }) as { valid: boolean; error?: string }
    ),
  },
}));

vi.mock('../security/SignatureVerificationService', () => ({
  SignatureVerificationService: { getInstance: () => verificationMock },
}));

import { ReactionsOrchestrator } from './ReactionsOrchestrator';

const NOTE = 'a'.repeat(64);
const NOTE2 = 'f'.repeat(64);

function ev(id: string, kind: number, tags: string[][]): NostrEvent {
  return {
    id,
    pubkey: 'b'.repeat(64),
    created_at: Math.floor(Date.now() / 1000),
    kind,
    tags,
    content: '+',
    sig: 'c'.repeat(128),
  } as NostrEvent;
}

describe('ReactionsOrchestrator startLiveStats/stopLiveStats', () => {
  let orchestrator: ReactionsOrchestrator;

  beforeEach(() => {
    liveHandlers.clear();
    subscribeLiveMock.mockClear();
    unsubscribeLiveMock.mockClear();
    orchestrator = ReactionsOrchestrator.getInstance();
  });

  afterEach(() => {
    orchestrator.stopLiveStats(NOTE);
  });

  it('registers the subscription and delivers live events', () => {
    const onStats = vi.fn();
    orchestrator.startLiveStats(NOTE, onStats);

    expect(subscribeLiveMock).toHaveBeenCalledTimes(1);
    const [relays, filters, subId] = subscribeLiveMock.mock.calls[0]!;
    expect(relays).toEqual(['wss://relay.test']);
    expect(subId).toBe(`live-stats-${NOTE}`);
    // hex note → #e filter; reactions+zaps+reposts in one subscription
    const typedFilters = filters as Array<{ kinds: number[]; '#e': string[] }>;
    expect(typedFilters[0]!.kinds).toEqual([7, 9735, 6, 16]);
    expect(typedFilters[0]!['#e']).toEqual([NOTE]);

    // Fast reactor: event arrives with NO cache entry yet → must not be dropped
    liveHandlers.get(subId)?.(ev('r1', 7, [['e', NOTE]]));
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ likes: 1 }));
  });

  it('create-if-missing: first event still produces stats', () => {
    const onStats = vi.fn();
    orchestrator.startLiveStats(NOTE, onStats);
    const subId = `live-stats-${NOTE}`;

    // no getDetailedStats call happened → cache created on demand.
    // Zap amount via bolt11: lnbc330n = 33 sats (parseBolt11Amount).
    liveHandlers.get(subId)?.(
      ev('zap1', 9735, [
        ['e', NOTE],
        ['bolt11', 'lnbc330n'],
      ])
    );
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ zaps: 33 }));
  });

  it('restart-safety: starting twice replaces the subscription', () => {
    orchestrator.startLiveStats(NOTE, vi.fn());
    orchestrator.startLiveStats(NOTE, vi.fn());
    expect(unsubscribeLiveMock).toHaveBeenCalledWith(`live-stats-${NOTE}`);
    // only the latest handler is registered
    expect(
      Array.from(liveHandlers.keys()).filter(k => k === `live-stats-${NOTE}`)
        .length
    ).toBe(1);
  });

  it('stopLiveStats unsubscribes; stopped handlers no longer fire', () => {
    const onStats = vi.fn();
    orchestrator.startLiveStats(NOTE, onStats);
    orchestrator.stopLiveStats(NOTE);

    expect(unsubscribeLiveMock).toHaveBeenCalledWith(`live-stats-${NOTE}`);
    const handler = liveHandlers.get(`live-stats-${NOTE}`);
    handler?.(ev('r9', 7, [['e', NOTE]]));
    expect(onStats).not.toHaveBeenCalled();
  });

  it('quotes fire both the stats callback and the quoted-repost callback', () => {
    const onStats = vi.fn();
    const onQuotedRepost = vi.fn();
    orchestrator.startLiveStats(NOTE, onStats, onQuotedRepost);
    const subId = `live-stats-${NOTE}`;

    liveHandlers.get(subId)?.(ev('q1', 6, [['q', NOTE]], 'check this'));
    expect(onStats).toHaveBeenCalledWith(
      expect.objectContaining({ quotedReposts: 1 })
    );
    expect(onQuotedRepost).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q1' })
    );

    // plain repost (no q/a tag) → stats only, no quote callback
    onQuotedRepost.mockClear();
    liveHandlers.get(subId)?.(ev('p1', 6, [['e', NOTE]]));
    expect(onStats).toHaveBeenCalledWith(
      expect.objectContaining({ reposts: 1 })
    );
    expect(onQuotedRepost).not.toHaveBeenCalled();
  });

  it('orchestrator destroy tears down all live stats subscriptions', () => {
    orchestrator.startLiveStats(NOTE, vi.fn());
    orchestrator.destroy();

    expect(unsubscribeLiveMock).toHaveBeenCalledWith(`live-stats-${NOTE}`);
    expect(liveHandlers.has(`live-stats-${NOTE}`)).toBe(false);
  });

  it('rejects invalid-signature receipts before merging (zapper retry protection)', () => {
    const onStats = vi.fn();
    orchestrator.startLiveStats(NOTE2, onStats);
    const subId = `live-stats-${NOTE2}`;

    // Zapper retry with a broken signature — must NOT enter the stats
    verificationMock.verifyEvent.mockReturnValueOnce({
      valid: false,
      error: 'Invalid cryptographic signature',
    });
    liveHandlers.get(subId)?.(
      ev('bad', 9735, [
        ['e', NOTE2],
        ['bolt11', 'lnbc330n'],
      ])
    );
    expect(onStats).not.toHaveBeenCalled();

    // The valid original still works
    liveHandlers.get(subId)?.(
      ev('good', 9735, [
        ['e', NOTE2],
        ['bolt11', 'lnbc330n'],
      ])
    );
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ zaps: 33 }));

    orchestrator.stopLiveStats(NOTE2);
  });
});

describe('startLiveStats — addressable notes (long-form articles)', () => {
  const ADDR = `30023:${'b'.repeat(64)}:my-article`;
  const HEX = 'd'.repeat(64);

  it('builds #a + #A filters for addressable ids (no #e without a cached event id)', () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    orchestrator.startLiveStats(ADDR, vi.fn());

    const [, , subId] = subscribeLiveMock.mock.calls.at(-1)!;
    const filters =
      liveHandlers.size >= 0
        ? (subscribeLiveMock.mock.calls.at(-1)![1] as Array<
            Record<string, unknown>
          >)
        : [];
    expect(subId).toBe(`live-stats-${ADDR}`);
    expect(filters).toHaveLength(2);
    expect(filters[0]!['#a']).toEqual([ADDR]);
    expect(filters[1]!['#A']).toEqual([ADDR]);
    expect(filters.every(f => f['#e'] === undefined)).toBe(true);

    orchestrator.stopLiveStats(ADDR);
  });

  it('adds an #e filter for the article hex id when it is cached (dual-tag)', () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    // Prime the articleEventIdCache the way getDetailedStats(noteId, eventId) does
    (
      orchestrator as unknown as { articleEventIdCache: Map<string, string> }
    ).articleEventIdCache.set(ADDR, HEX);
    orchestrator.startLiveStats(ADDR, vi.fn());

    const [, filters] = subscribeLiveMock.mock.calls.at(-1)!;
    const withE = (filters as Array<Record<string, unknown>>).filter(
      f => f['#e'] !== undefined
    );
    expect(withE).toHaveLength(1);
    expect(withE[0]!['#e']).toEqual([HEX]);

    orchestrator.stopLiveStats(ADDR);
  });
});

describe('like flow — existing reactions must survive the live echo (regression)', () => {
  it('own like merges into the EXISTING cache: 2 old + 1 own = 3 likes', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    // Initial detailed-stats fetch returns 2 existing reactions
    detailFetchEvents.push(
      ev('rA', 7, [['e', NOTE]]),
      Object.assign(ev('rB', 7, [['e', NOTE]]), { pubkey: 'e'.repeat(64) })
    );
    await orchestrator.getDetailedStats(NOTE);

    const onStats = vi.fn();
    orchestrator.startLiveStats(NOTE, onStats);
    const subId = `live-stats-${NOTE}`;

    // The user's own reaction echoes back through the live subscription
    liveHandlers.get(subId)?.(ev('rOWN', 7, [['e', NOTE]]));

    const cached = (
      orchestrator as unknown as {
        detailedStatsCache: Map<string, { reactionEvents: unknown[] }>;
      }
    ).detailedStatsCache.get(NOTE);
    expect(cached?.reactionEvents.length).toBe(3);
    expect(onStats).toHaveBeenLastCalledWith(
      expect.objectContaining({ likes: 3 })
    );

    orchestrator.stopLiveStats(NOTE);
  });
});

describe('live-stats create-if-missing — unfresh marker (heal-after-wipe)', () => {
  const NOTE3 = '1'.repeat(64); // fresh id — the singleton cache persists across tests

  it('rebuilt cache has lastUpdated 0 → the next getDetailedStats performs a FULL refetch', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    // No initial fetch — cache is ABSENT when the echo arrives (the wipe case)
    detailFetchEvents.length = 0; // isolate from other tests
    orchestrator.startLiveStats(NOTE3, vi.fn());
    const subId = `live-stats-${NOTE3}`;
    liveHandlers.get(subId)?.(ev('rOWN', 7, [['e', NOTE3]]));

    const rebuilt = (
      orchestrator as unknown as {
        detailedStatsCache: Map<
          string,
          { lastUpdated: number; reactionEvents: unknown[] }
        >;
      }
    ).detailedStatsCache.get(NOTE3);
    expect(rebuilt).toBeDefined();
    expect(rebuilt!.lastUpdated).toBe(0); // UNFRESH marker

    // The next getDetailedStats must treat it as stale → full refetch
    detailFetchEvents.push(
      Object.assign(ev('rOld1', 7, [['e', NOTE3]]), { pubkey: 'e'.repeat(64) }),
      Object.assign(ev('rOld2', 7, [['e', NOTE3]]), { pubkey: 'f'.repeat(64) })
    );
    await orchestrator.getDetailedStats(NOTE3);

    const healed = (
      orchestrator as unknown as {
        detailedStatsCache: Map<
          string,
          { lastUpdated: number; reactionEvents: Array<{ id: string }> }
        >;
      }
    ).detailedStatsCache.get(NOTE3);
    expect(healed!.reactionEvents.map(e => e.id)).toEqual(
      expect.arrayContaining(['rOld1', 'rOld2'])
    );

    orchestrator.stopLiveStats(NOTE3);
  });
});

describe('addInteractionsToCache — optimistic own-like (instant pill count)', () => {
  /** Fresh ids — the orchestrator singleton's cache persists across tests. */
  const NOTE4 = '2'.repeat(64);
  const NOTE5 = '3'.repeat(64);

  type CacheEntry = {
    lastUpdated: number;
    reactionEvents: Array<{ id: string }>;
  };
  const cacheOf = (orchestrator: ReactionsOrchestrator, noteId: string) =>
    (
      orchestrator as unknown as {
        detailedStatsCache: Map<string, CacheEntry>;
      }
    ).detailedStatsCache.get(noteId)!;

  it('create-if-missing: adds the event, marks the cache UNFRESH (lastUpdated 0); echo re-add dedups by id', () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    orchestrator.addInteractionsToCache(NOTE4, [ev('rME', 7, [['e', NOTE4]])]);

    const created = cacheOf(orchestrator, NOTE4);
    expect(created.reactionEvents.map(e => e.id)).toEqual(['rME']);
    expect(created.lastUpdated).toBe(0); // UNFRESH → next getDetailedStats refetches fully

    // Relay echo of the same event merges as a no-op (id dedup)
    orchestrator.addInteractionsToCache(NOTE4, [ev('rME', 7, [['e', NOTE4]])]);
    expect(created.reactionEvents).toHaveLength(1);
  });

  it('fresh cache: bumps lastUpdated; tombstoned ids never re-enter', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    detailFetchEvents.length = 0; // isolate from other tests
    detailFetchEvents.push(
      Object.assign(ev('rOld', 7, [['e', NOTE5]]), { pubkey: 'e'.repeat(64) })
    );
    await orchestrator.getDetailedStats(NOTE5);
    const before = cacheOf(orchestrator, NOTE5).lastUpdated;

    // NIP-09 take-back racing the publish echo: tombstoned id must be blocked
    orchestrator.tombstoneInteractions(['rTomb']);
    orchestrator.addInteractionsToCache(NOTE5, [
      ev('rTomb', 7, [['e', NOTE5]]),
      ev('rNew', 7, [['e', NOTE5]]),
    ]);

    const after = cacheOf(orchestrator, NOTE5);
    expect(after.reactionEvents.map(e => e.id)).toEqual(['rOld', 'rNew']);
    expect(after.lastUpdated).toBeGreaterThanOrEqual(before);
  });
});

describe('remote NIP-09 deletions — sweep filters taken-back interactions', () => {
  /** Fresh ids — the orchestrator singleton's state persists across tests. */
  const NOTE6 = '4'.repeat(64);
  const NOTE7 = '5'.repeat(64);
  const NOTE8 = '6'.repeat(64);
  const NOTE9 = '7'.repeat(64);
  const LIKER = '9'.repeat(64);

  type CacheEntry = { reactionEvents: Array<{ id: string }> };
  const cacheOf = (orchestrator: ReactionsOrchestrator, noteId: string) =>
    (
      orchestrator as unknown as {
        detailedStatsCache: Map<string, CacheEntry>;
      }
    ).detailedStatsCache.get(noteId)!;

  beforeEach(() => {
    detailFetchEvents.length = 0;
    transportFetchMock.mockReset();
  });

  it('fetch path: a like whose author published a kind 5 is filtered out', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    detailFetchEvents.push(
      Object.assign(ev('likeDel', 7, [['e', NOTE6]]), { pubkey: LIKER }),
      Object.assign(ev('likeKeep', 7, [['e', NOTE6]]), {
        pubkey: 'e'.repeat(64),
      })
    );
    transportFetchMock.mockResolvedValueOnce([
      Object.assign(ev('k5', 5, [['e', 'likeDel']]), { pubkey: LIKER }),
    ]);

    const stats = await orchestrator.getDetailedStats(NOTE6);
    expect(stats.reactionEvents.map(e => e.id)).toEqual(['likeKeep']);
  });

  it('fetch path: a kind 5 from a foreign author does NOT remove the like', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    detailFetchEvents.push(
      Object.assign(ev('likeKept', 7, [['e', NOTE7]]), { pubkey: LIKER })
    );
    transportFetchMock.mockResolvedValueOnce([
      Object.assign(ev('k5f', 5, [['e', 'likeKept']]), {
        pubkey: 'x'.repeat(64),
      }),
    ]);

    const stats = await orchestrator.getDetailedStats(NOTE7);
    expect(stats.reactionEvents.map(e => e.id)).toEqual(['likeKept']);
  });

  it('poll path: a like that arrives already taken back never reaches the callback', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    // Prime the cache so the poll path runs (it requires a cache entry)
    detailFetchEvents.push(
      Object.assign(ev('rOld', 7, [['e', NOTE8]]), { pubkey: 'e'.repeat(64) })
    );
    await orchestrator.getDetailedStats(NOTE8);
    // Poll returns one new like; the sweep finds its kind 5 take-back
    transportFetchMock
      .mockResolvedValueOnce([
        Object.assign(ev('likeRace', 7, [['e', NOTE8]]), { pubkey: LIKER }),
      ])
      .mockResolvedValueOnce([
        Object.assign(ev('k5r', 5, [['e', 'likeRace']]), { pubkey: LIKER }),
      ]);

    const onStats = vi.fn();
    const internals = orchestrator as unknown as {
      lastReactionFetch: Map<string, number>;
      pollReactions: (n: string, cb: (s: unknown) => void) => Promise<void>;
    };
    internals.lastReactionFetch.set(NOTE8, Math.floor(Date.now() / 1000) - 10);
    await internals.pollReactions(NOTE8, onStats);

    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ likes: 1 }));
    expect(cacheOf(orchestrator, NOTE8).reactionEvents.map(e => e.id)).toEqual([
      'rOld',
    ]);
  });

  it('addInteractionsToCache: remote-deleted ids never re-enter the buckets', async () => {
    const orchestrator = ReactionsOrchestrator.getInstance();
    detailFetchEvents.push(
      Object.assign(ev('likeGone', 7, [['e', NOTE9]]), { pubkey: LIKER })
    );
    transportFetchMock.mockResolvedValueOnce([
      Object.assign(ev('k5g', 5, [['e', 'likeGone']]), { pubkey: LIKER }),
    ]);
    await orchestrator.getDetailedStats(NOTE9);
    expect(cacheOf(orchestrator, NOTE9).reactionEvents).toHaveLength(0);

    // Slow relay re-serves the taken-back like via the optimistic path
    orchestrator.addInteractionsToCache(NOTE9, [
      Object.assign(ev('likeGone', 7, [['e', NOTE9]]), { pubkey: LIKER }),
    ]);
    expect(cacheOf(orchestrator, NOTE9).reactionEvents).toHaveLength(0);
  });
});
