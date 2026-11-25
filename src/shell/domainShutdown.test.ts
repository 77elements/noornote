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

import {
  applyDomainShutdown,
  migrateV1AddonsToHiddenStore,
  reconcileDomainShutdown,
} from './domainShutdown';
import { TypedEventBus } from '../core/TypedEventBus';
import { StorageKeys } from '../services/PerAccountLocalStorage';

const bus = TypedEventBus.getInstance();

// In-memory per-account storage: the migrate/reconcile paths read the RAW
// flag values (null = v1 never decided) — the real class needs a login.
// NO importOriginal: the real module pulls AuthService →
// PerAccountListStorageMigration → lists/storage.ts, which re-enters this
// very mock mid-evaluation (undefined StorageKeys). StorageKeys as a
// name-echoing Proxy keeps every reference consistent without the real
// module's values (irrelevant — all stores here are in-memory).
const { palStore, palMock, storageKeysProxy } = vi.hoisted(() => {
  const palStore = new Map<string, unknown>();
  const palMock = {
    get: <T>(key: string, fallback: T) =>
      palStore.has(key) ? (palStore.get(key) as T) : fallback,
    set: (key: string, value: unknown) => {
      palStore.set(key, value);
    },
  };
  const storageKeysProxy = new Proxy(
    {},
    { get: (_t, prop: string) => `test:${prop}` }
  );
  return { palStore, palMock, storageKeysProxy };
});

vi.mock('../services/PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: { getInstance: () => palMock },
  StorageKeys: storageKeysProxy,
}));

// Breaks note-taking/index → focusUiSetting → focusShell → classic
// components → src/lists (the edge that made this test graph explode).
vi.mock('../helpers/focusUiSetting', () => ({
  isFocusUiEnabled: () => false,
}));

// The hidden set lives in a controlled array — keeps the heavy
// focusDomains import chain out of the test.
const hiddenStore = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('./hiddenObjectsStore', () => ({
  loadHiddenObjectIds: () => [...hiddenStore.ids],
  saveHiddenObjectIds: (ids: readonly string[]) => {
    hiddenStore.ids = [...ids];
    return [...ids];
  },
  isDomainHidden: (id: string) => hiddenStore.ids.includes(id),
}));

// Service domains (messages/notifications): the reconcile path stops the
// module machinery via the loader — recorded here instead of loading the
// real dms/notifications runtimes.
const loader = vi.hoisted(() => {
  const fn = () => vi.fn();
  const stops: Record<string, ReturnType<typeof vi.fn>> = {
    dms: fn(),
    notifications: fn(),
  };
  const starts: Record<string, ReturnType<typeof vi.fn>> = {
    dms: fn(),
    notifications: fn(),
  };
  return {
    stops,
    starts,
    getInstance: () => ({
      getApi: (id: string) => ({ stop: stops[id] ?? fn() }),
      ensure: async (id: string) => ({ start: starts[id] ?? fn() }),
    }),
  };
});
vi.mock('../core/ModuleLoader', () => ({
  ModuleLoader: { getInstance: loader.getInstance },
}));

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

describe('reconcileDomainShutdown — boot alignment (v2 contract)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.bookmarks = true;
    flags.tribes = true;
    palStore.clear();
    hiddenStore.ids = [];
    loader.stops.dms.mockClear();
    loader.stops.notifications.mockClear();
    loader.starts.dms.mockClear();
    loader.starts.notifications.mockClear();
  });

  it('THE bug: visible circle + flag OFF → machinery goes ON (fresh profile)', () => {
    // Fresh profile: nothing hidden (every circle visible on the SV), but
    // the bookmark master flag never got written → false. The contract
    // "visible circle ⟺ machinery on" must be repaired at boot.
    flags.bookmarks = false;

    reconcileDomainShutdown([]);

    expect(setBookmarksEnabled).toHaveBeenCalledWith(true);
    expect(setTribesEnabled).not.toHaveBeenCalled(); // already ON
  });

  it('repaired flag emits the addon-toggle event (fresh lazy load)', () => {
    flags.bookmarks = false;
    const events: boolean[] = [];
    const sub = bus.on(
      'bookmarks:addon-toggle' as never,
      (data: { enabled: boolean }) => {
        events.push(data.enabled);
      }
    );

    reconcileDomainShutdown([]);

    expect(events).toEqual([true]);
    bus.off(sub);
  });

  it('hidden circle + flag ON → machinery goes OFF', () => {
    flags.bookmarks = true;

    reconcileDomainShutdown(['bookmarks']);

    expect(setBookmarksEnabled).toHaveBeenCalledWith(false);
  });

  it('aligned state → zero writes (no drift, no event storm at boot)', () => {
    flags.bookmarks = true; // visible + ON
    flags.tribes = false; // hidden + OFF

    reconcileDomainShutdown(['tribes']);

    expect(setBookmarksEnabled).not.toHaveBeenCalled();
    expect(setTribesEnabled).not.toHaveBeenCalled();
  });

  it('hidden messages → the DM machinery is stopped (opt-out survives reloads)', () => {
    reconcileDomainShutdown(['messages']);

    expect(loader.stops.dms).toHaveBeenCalledTimes(1);
    expect(loader.starts.dms).not.toHaveBeenCalled();
  });

  it('visible messages → left alone (login-time start behavior unchanged)', () => {
    reconcileDomainShutdown([]);

    expect(loader.stops.dms).not.toHaveBeenCalled();
    expect(loader.starts.dms).not.toHaveBeenCalled();
    expect(loader.stops.notifications).not.toHaveBeenCalled();
  });
});

describe('migrateV1AddonsToHiddenStore — one-time v1 → v2 path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.bookmarks = true;
    flags.tribes = true;
    palStore.clear();
    hiddenStore.ids = [];
  });

  it('explicit v1 OFF lands the circle in the hidden drawer', () => {
    palStore.set(StorageKeys.BOOKMARKS_ADDON_ENABLED, false);

    migrateV1AddonsToHiddenStore();

    expect(hiddenStore.ids).toEqual(['bookmarks']);
    expect(palStore.get(StorageKeys.FOCUS_UI_ADDON_MIGRATION_DONE)).toBe(true);
  });

  it('explicit v1 ON and never-decided (null) stay visible circles', () => {
    palStore.set(StorageKeys.BOOKMARKS_ADDON_ENABLED, true);
    // tribes: no per-account entry at all → null = v1 never decided.

    migrateV1AddonsToHiddenStore();

    expect(hiddenStore.ids).toEqual([]);
    expect(setBookmarksEnabled).not.toHaveBeenCalled();
    expect(setTribesEnabled).not.toHaveBeenCalled();
  });

  it('core objects are never mapped (no v1 switch → always visible)', () => {
    // Even a fully OFF v1 profile must not hide social/mutes/profile/…
    palStore.set(StorageKeys.BOOKMARKS_ADDON_ENABLED, false);
    palStore.set(StorageKeys.TRIBES_ADDON_ENABLED, false);

    migrateV1AddonsToHiddenStore();

    expect(hiddenStore.ids).toEqual(['bookmarks', 'tribes']);
  });

  it('marker-guarded: runs exactly once — later v2 unhides are not reverted', () => {
    palStore.set(StorageKeys.BOOKMARKS_ADDON_ENABLED, false);

    migrateV1AddonsToHiddenStore();
    expect(hiddenStore.ids).toEqual(['bookmarks']);

    // The user unhides the circle in v2 — the hidden set is now the truth.
    hiddenStore.ids = [];
    migrateV1AddonsToHiddenStore();

    expect(hiddenStore.ids).toEqual([]);
  });

  it('pre-existing hidden ids are preserved (v2 state is never deleted)', () => {
    hiddenStore.ids = ['marketplace'];
    palStore.set(StorageKeys.TRIBES_ADDON_ENABLED, false);

    migrateV1AddonsToHiddenStore();

    expect(hiddenStore.ids).toEqual(['marketplace', 'tribes']);
  });
});
