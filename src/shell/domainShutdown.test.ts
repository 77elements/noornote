/**
 * Domain shutdown (v2 hidden objects) — the addon-flag sync for the
 * list-backed domains bookmarks + tribes (2026-11-23): hiding the object
 * must flip the SAME persisted master flag the classic v1 addon toggle
 * writes (setBookmarksEnabled/setTribesEnabled), so the v1 addon switch
 * and the v2 hide state can never drift. Unhide restores the flag and
 * re-emits the toggle event (fresh lazy load).
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const flags = vi.hoisted(() => ({ bookmarks: true, tribes: true }));

const setBookmarksEnabled = vi.hoisted(() =>
  vi.fn((enabled: boolean) => {
    flags.bookmarks = enabled;
  })
);
const setTribesEnabled = vi.hoisted(() =>
  vi.fn((enabled: boolean) => {
    flags.tribes = enabled;
  })
);

vi.mock('../addons/bookmarks/index', () => ({
  isBookmarksEnabled: () => flags.bookmarks,
  setBookmarksEnabled,
  isReadSyncEnabled: () => false,
}));

vi.mock('../addons/tribes/index', () => ({
  isTribesEnabled: () => flags.tribes,
  setTribesEnabled,
}));

// The static import graph of domainShutdown pulls 17 more addon index
// files → classic components → src/lists/file.ts, whose module scope
// calls SystemLogger.getInstance() — undefined under vitest's circular
// resolution. Break the edge: the logger is irrelevant to the flag sync.
vi.mock('../services/SystemLogger', () => ({
  SystemLogger: { getInstance: () => ({ info: () => {}, error: () => {} }) },
}));

import { applyDomainShutdown } from './domainShutdown';
import { TypedEventBus } from '../core/TypedEventBus';

const bus = TypedEventBus.getInstance();

describe('applyDomainShutdown — bookmarks/tribes flag sync (2026-11-23)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.bookmarks = true;
    flags.tribes = true;
  });

  it('hide flips the persisted master flag OFF (same switch as the classic toggle)', () => {
    applyDomainShutdown([], ['bookmarks', 'tribes']);

    expect(setBookmarksEnabled).toHaveBeenCalledWith(false);
    expect(setTribesEnabled).toHaveBeenCalledWith(false);
  });

  it('hide emits the addon-toggle event the AddonLoader destroys the runtime on', () => {
    const toggles: Array<{ id: string; enabled: boolean }> = [];
    const sub1 = bus.on(
      'bookmarks:addon-toggle' as never,
      (data: { enabled: boolean }) => {
        toggles.push({ id: 'bookmarks', enabled: data.enabled });
      }
    );
    const sub2 = bus.on(
      'tribes:addon-toggle' as never,
      (data: { enabled: boolean }) => {
        toggles.push({ id: 'tribes', enabled: data.enabled });
      }
    );

    applyDomainShutdown([], ['bookmarks', 'tribes']);

    expect(toggles).toEqual([
      { id: 'bookmarks', enabled: false },
      { id: 'tribes', enabled: false },
    ]);
    bus.off(sub1);
    bus.off(sub2);
  });

  it('unhide flips the flag back ON (fresh lazy load)', () => {
    flags.bookmarks = false;
    flags.tribes = false;

    applyDomainShutdown(['bookmarks', 'tribes'], []);

    expect(setBookmarksEnabled).toHaveBeenCalledWith(true);
    expect(setTribesEnabled).toHaveBeenCalledWith(true);
  });

  it('no delta → no writes (idempotent re-announce)', () => {
    applyDomainShutdown(['bookmarks'], ['bookmarks']);

    expect(setBookmarksEnabled).not.toHaveBeenCalled();
    expect(setTribesEnabled).not.toHaveBeenCalled();
  });

  it('mutes stays absent: no addon, no flag write attempted', () => {
    // 'mutes' is not in DOMAIN_ADDONS — the call must be a harmless no-op
    // (graph-locked object, nothing to synchronize).
    expect(() => applyDomainShutdown([], ['mutes'])).not.toThrow();
    expect(setBookmarksEnabled).not.toHaveBeenCalled();
    expect(setTribesEnabled).not.toHaveBeenCalled();
  });
});
