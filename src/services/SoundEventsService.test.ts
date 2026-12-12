import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// File-wide mocks (hoisted): the swap test instantiates the real service
// with a stubbed environment; the pure-function tests above don't touch
// any of these.
vi.mock('./transport/NostrTransport', () => ({
  NostrTransport: {
    getInstance: () => ({ getLiveSubscriptionSnapshot: () => [{}, {}] }),
  },
}));
vi.mock('./SystemLogger', () => ({
  SystemLogger: { getInstance: () => ({ info: () => {} }) },
}));
vi.mock('./DiagnosticLogger', () => ({ diagLog: () => {} }));
vi.mock('../core/TypedEventBus', () => ({
  TypedEventBus: {
    getInstance: () => ({ on: () => 'sub', off: () => undefined }),
  },
}));

import { droneTarget, oneShotDue } from './SoundEventsService';

/**
 * Pure decision core of the sound-events drone (docs/todos/sound-events.md):
 * the ocean loop plays only while the toggle is ON and at least one live
 * relay subscription exists.
 */
describe('droneTarget', () => {
  it('plays when enabled with subscriptions', () => {
    expect(droneTarget(true, 2)).toBe(true);
    expect(droneTarget(true, 1)).toBe(true);
  });

  it('stays silent when disabled, regardless of subscriptions', () => {
    expect(droneTarget(false, 5)).toBe(false);
    expect(droneTarget(false, 0)).toBe(false);
  });

  it('stays silent when enabled but no subscription is open', () => {
    expect(droneTarget(true, 0)).toBe(false);
  });
});

/**
 * Layer 2 rate limit (localStorage-write crackle): one tick per second —
 * a write burst ticks once instead of machine-gunning the slice.
 */
describe('oneShotDue', () => {
  it('is due when nothing played yet', () => {
    expect(oneShotDue(0, 1000, 1000)).toBe(true);
  });

  it('is due after the gap has elapsed', () => {
    expect(oneShotDue(10_000, 11_000, 1000)).toBe(true);
  });

  it('suppresses ticks within the gap (write bursts)', () => {
    expect(oneShotDue(10_000, 10_500, 1000)).toBe(false);
    expect(oneShotDue(10_000, 10_999, 1000)).toBe(false);
  });
});

/**
 * Theme hot-swap (docs/todos/sound-events.md): a theme change while the
 * drone plays must fade the old pack out and restart with the NEW pack's
 * drone once the fade is done — the restart must not answer with the
 * old theme's file.
 */
describe('setTheme hot swap', () => {
  const started: { duration: number | null; loop: boolean }[] = [];

  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    started.length = 0;
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'noornote_sound_events' ? '0' : null),
      setItem: () => undefined,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: unknown) =>
        Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: () =>
            Promise.resolve({
              // Marker so decodeAudioData can report the requested pack.
              tag: String(url).includes('/scifi/') ? 'scifi' : 'ocean',
            }),
        })
      )
    );
    class FakeParam {
      value = 0.0001;
      setValueAtTime(): void {}
      setTargetAtTime(): void {}
    }
    class FakeGain {
      gain = new FakeParam();
      connect(): void {}
      disconnect(): void {}
    }
    class FakeCtx {
      state = 'running';
      currentTime = 0;
      destination = {};
      createGain(): FakeGain {
        return new FakeGain();
      }
      createBufferSource() {
        const src = {
          buffer: null as { duration: number } | null,
          loop: false,
          connect(): void {},
          disconnect(): void {},
          start(): void {},
          stop(): void {},
        };
        return {
          set buffer(b: { duration: number } | null) {
            src.buffer = b;
          },
          get buffer() {
            return src.buffer;
          },
          set loop(v: boolean) {
            src.loop = v;
          },
          get loop() {
            return src.loop;
          },
          connect: () => src.connect(),
          disconnect: () => src.disconnect(),
          start: () => {
            started.push({
              duration: src.buffer ? src.buffer.duration : null,
              loop: src.loop,
            });
            src.start();
          },
          stop: () => src.stop(),
        };
      }
      decodeAudioData(data: { tag: string }) {
        return Promise.resolve({
          duration: data.tag === 'scifi' ? 63.9 : 84,
          numberOfChannels: 2,
        });
      }
      close(): Promise<void> {
        return Promise.resolve();
      }
    }
    vi.stubGlobal('AudioContext', FakeCtx);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('restarts the drone with the new pack after the fade', async () => {
    const { SoundEventsService } = await import('./SoundEventsService');
    const service = SoundEventsService.getInstance();
    service.setEnabled(true);
    await flush();
    expect(started).toHaveLength(1);
    expect(started[0].loop).toBe(true);
    expect(started[0].duration).toBe(84);

    service.setTheme('scifi');
    expect(started).toHaveLength(1); // old drone fades, nothing yet
    // Fade (2500 ms) + restart tick.
    await vi.advanceTimersByTimeAsync(2700);
    await flush();

    expect(started).toHaveLength(2);
    expect(started[1].duration).toBe(63.9);
    expect(started[1].loop).toBe(true);
  });

  it('a poll inside the fade window must not swallow the swap', async () => {
    const { SoundEventsService } = await import('./SoundEventsService');
    const service = SoundEventsService.getInstance();
    service.setEnabled(true);
    await flush();
    expect(started).toHaveLength(1);

    service.setTheme('scifi');
    // A subscription poll fires INSIDE the fade window (8 s interval,
    // 2.5 s window ≈ 31% hit chance) — it must not resurrect the old
    // drone (resume-guard) nor block the pending swap.
    const internal = service as unknown as {
      evaluateDrone(): Promise<void>;
    };
    await internal.evaluateDrone();
    await flush();
    expect(started).toHaveLength(1); // no second source started

    await vi.advanceTimersByTimeAsync(2600);
    await flush();
    expect(started).toHaveLength(2); // swap still completes
    expect(started[1].duration).toBe(63.9);
    expect(started[1].loop).toBe(true);
  });
});
