/**
 * DataSaverService gate tests — the EFFECTIVE state contract.
 *
 * The mode exists on Android at the phone tier only: from the tablet tier
 * on the tier gate vetoes the stored flag (which stays untouched for reload
 * parity), and the toggle event carries the effective — not stored — state.
 * Tier changes go through the real sync path: a 'layout:screen-size' event
 * updates the tier cache and re-emits the flip.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ScreenSize } from '../helpers/screenSize';

const { mockIsAndroid, mockScreenSize, mockSet, mockEmit } = vi.hoisted(() => ({
  mockIsAndroid: vi.fn(() => true),
  mockScreenSize: vi.fn<() => ScreenSize | null>(() => 'phone'),
  mockSet: vi.fn(),
  mockEmit: vi.fn(),
}));

/** Stateful stand-in for the per-account storage map (set() must be visible
 *  to get() — the toggle event carries the state AFTER the change). */
const storage = vi.hoisted(() => ({ dataSaver: true }));

const eventHandlers = new Map<string, (payload: unknown) => void>();

vi.mock('./PlatformService', () => ({
  PlatformService: {
    getInstance: () => ({ isAndroid: mockIsAndroid() }),
  },
}));

vi.mock('../helpers/screenSize', () => ({
  readScreenSizeSentinel: () => mockScreenSize(),
}));

vi.mock('./PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: {
    getInstance: () => ({
      get: () => storage.dataSaver,
      set: (_key: string, value: boolean) => {
        storage.dataSaver = value;
        mockSet(_key, value);
      },
    }),
  },
  StorageKeys: { DATA_SAVER_ENABLED: 'noornote_data_saver_enabled_map' },
}));

vi.mock('../core/TypedEventBus', () => ({
  TypedEventBus: {
    getInstance: () => ({
      emit: mockEmit,
      on: (event: string, handler: (payload: unknown) => void) => {
        eventHandlers.set(event, handler);
      },
    }),
  },
}));

import {
  isDataSaverEnabled,
  setDataSaverEnabled,
  initDataSaverTierSync,
} from './DataSaverService';

/** Cross a breakpoint tier the way LayoutService does: event first. */
function fireScreenSize(size: 'phone' | 'tablet' | 'desktop'): void {
  mockScreenSize.mockReturnValue(size);
  eventHandlers.get('layout:screen-size')?.({ screenSize: size });
}

describe('DataSaverService effective-state gate', () => {
  beforeEach(() => {
    mockIsAndroid.mockReturnValue(true);
    mockScreenSize.mockReturnValue('phone');
    storage.dataSaver = true;
    mockSet.mockClear();
    mockEmit.mockClear();
    eventHandlers.clear();
    initDataSaverTierSync();
    // Establish the tier through the sync path (the cache is event-fed).
    fireScreenSize('phone');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is ON by default on Android at the phone tier', () => {
    expect(isDataSaverEnabled()).toBe(true);
  });

  it('is OFF when the user turned it off (stored flag)', () => {
    storage.dataSaver = false;
    expect(isDataSaverEnabled()).toBe(false);
  });

  it('is OFF on non-Android platforms regardless of tier or flag', () => {
    mockIsAndroid.mockReturnValue(false);
    expect(isDataSaverEnabled()).toBe(false);
  });

  it('is OFF from the tablet tier on even with the flag stored ON', () => {
    fireScreenSize('tablet');
    expect(isDataSaverEnabled()).toBe(false);
    fireScreenSize('desktop');
    expect(isDataSaverEnabled()).toBe(false);
    // Crossing back restores the stored ON state.
    fireScreenSize('phone');
    expect(isDataSaverEnabled()).toBe(true);
  });

  it('emits the EFFECTIVE state on toggle — the tier gate vetoes above phone', () => {
    setDataSaverEnabled(false);
    expect(mockSet).toHaveBeenCalledWith(
      'noornote_data_saver_enabled_map',
      false
    );
    expect(mockEmit).toHaveBeenCalledWith('data-saver:changed', {
      enabled: false,
    });

    mockEmit.mockClear();
    fireScreenSize('tablet');
    setDataSaverEnabled(true);
    // Stored flag flips, but the tablet tier keeps the effective state OFF.
    expect(mockSet).toHaveBeenCalledWith(
      'noornote_data_saver_enabled_map',
      true
    );
    expect(mockEmit).toHaveBeenCalledWith('data-saver:changed', {
      enabled: false,
    });
  });

  it('does not cache an unreadable sentinel read — coherent reads take over', async () => {
    // Regression (poisoned-boot bug): an early invalid sentinel read used to
    // be cached as 'desktop' for the whole session — the switch then showed
    // OFF after a reload although stored=ON and the sentinel read 'phone'.
    vi.resetModules();
    mockScreenSize.mockReturnValue(null);
    const fresh = await import('./DataSaverService');
    vi.stubGlobal('requestAnimationFrame', () => 0);
    fresh.initDataSaverTierSync();
    // Unreadable sentinel = switch row visible = phone-consistent: the
    // stored flag decides, nothing is cached.
    expect(fresh.isDataSaverEnabled()).toBe(true);
    // Once the sentinel is readable, the real tier rules — the invalid read
    // must never have entered the cache (poisoned-'desktop' boot bug).
    mockScreenSize.mockReturnValue('tablet');
    expect(fresh.isDataSaverEnabled()).toBe(false);
    // Back to phone through the real sync path (event-fed cache).
    mockScreenSize.mockReturnValue('phone');
    eventHandlers.get('layout:screen-size')?.({ screenSize: 'phone' });
    expect(fresh.isDataSaverEnabled()).toBe(true);
  });

  it('boot adoption converges consumers when the readable tier lands above phone', async () => {
    // During the unreadable window the phone assumption makes consumers
    // compute the stored state; if the readable tier ends up above phone,
    // the flip must be emitted — no tier-crossing event ever fires (the
    // tier never "changed", it only became readable).
    vi.resetModules();
    mockScreenSize.mockReturnValue(null);
    const rafCbs: Array<FrameRequestCallback> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCbs.push(cb);
      return rafCbs.length;
    });
    const fresh = await import('./DataSaverService');
    fresh.initDataSaverTierSync();
    // While unreadable: phone-consistent ON, and no event fired yet.
    expect(mockEmit).not.toHaveBeenCalled();
    // The sentinel becomes readable at tablet: emit effective OFF once.
    mockScreenSize.mockReturnValue('tablet');
    rafCbs[0]?.(0);
    expect(mockEmit).toHaveBeenCalledWith('data-saver:changed', {
      enabled: false,
    });
  });
});
