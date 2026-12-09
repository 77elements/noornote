import { describe, expect, it } from 'vitest';

import { droneTarget, writeTickDue } from './SoundEventsService';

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
describe('writeTickDue', () => {
  it('is due when nothing played yet', () => {
    expect(writeTickDue(0, 1000, 1000)).toBe(true);
  });

  it('is due after the gap has elapsed', () => {
    expect(writeTickDue(10_000, 11_000, 1000)).toBe(true);
  });

  it('suppresses ticks within the gap (write bursts)', () => {
    expect(writeTickDue(10_000, 10_500, 1000)).toBe(false);
    expect(writeTickDue(10_000, 10_999, 1000)).toBe(false);
  });
});
