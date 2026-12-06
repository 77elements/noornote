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
  applyFocusMachinery,
  isFocusMachineryActive,
  migrateV1AddonsToHiddenStore,
  reapplyFocusMachinery,
  reconcileDomainShutdown,
} from './domainShutdown';
import { FOCUS_DOMAINS } from './focusDomains';
import { FOCUS_DOMAIN_REQUIRES, LOCKED_DOMAINS } from './focusDependencyGraph';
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

// ============================================================================
// applyFocusMachinery test scaffolding (2026-11-30) — the focus driver's
// collaborators, kept out of the real modules:
// - AddonLoader: the on-demand load/unload pair is recorded instead of
//   running real dynamic runtime imports.
// - The four widget-backed addon indexes: visibleWidgetAddonIds() probes
//   them (cheap flag accessors) — flags controlled per test.
// - The side-task services (dynamic imports inside the driver): spies.
// ============================================================================
const addonLoader = vi.hoisted(() => {
  const ensureLoaded = vi.fn(async (_id: string) => {});
  const deactivateOnDemand = vi.fn(async (_id: string) => {});
  return {
    ensureLoaded,
    deactivateOnDemand,
    getInstance: () => ({ ensureLoaded, deactivateOnDemand }),
  };
});
vi.mock('../addons/AddonLoader', () => ({ AddonLoader: addonLoader }));

const widgetFlags = vi.hoisted(() => ({
  btc: false,
  btcWidget: false,
  live: false,
  liveWidget: false,
  wallet: false,
  majlisWidget: false,
  quranDaily: false,
}));
vi.mock('../addons/btc-price/index', () => ({
  isBtcPriceEnabled: () => widgetFlags.btc,
  isBtcPriceSidebarWidget: () => widgetFlags.btcWidget,
  setBtcPriceEnabled: vi.fn(),
}));
vi.mock('../addons/live-streams/index', () => ({
  isLiveStreamsEnabled: () => widgetFlags.live,
  isLiveStreamsSidebarWidget: () => widgetFlags.liveWidget,
  setLiveStreamsEnabled: vi.fn(),
}));
vi.mock('../addons/wallet-balance/index', () => ({
  isWalletBalanceEnabled: () => widgetFlags.wallet,
  setWalletBalanceEnabled: vi.fn(),
}));
vi.mock('../addons/nostr-majlis/index', () => ({
  isNostrMajlisEnabled: () => false,
  setNostrMajlisEnabled: vi.fn(),
  getNostrMajlisSettings: () => ({
    sidebarWidget: widgetFlags.majlisWidget,
    quranDaily: widgetFlags.quranDaily,
  }),
}));

const sideTaskSpies = vi.hoisted(() => ({
  bookmarkReadStateStart: vi.fn(async () => {}),
  softMutesSync: vi.fn(async () => {}),
  susSpamSync: vi.fn(async () => {}),
  petnamesSync: vi.fn(async () => {}),
  // All four list-first-publish side tasks funnel through one method —
  // the spy records the listType argument.
  firstPublish: vi.fn(async (_listType: string) => {}),
}));
vi.mock('../services/BookmarkReadStateService', () => ({
  BookmarkReadStateService: {
    getInstance: () => ({ start: sideTaskSpies.bookmarkReadStateStart }),
  },
}));
vi.mock('../services/AutoSyncService', () => ({
  AutoSyncService: {
    getInstance: () => ({
      publishListIfAbsent: sideTaskSpies.firstPublish,
    }),
  },
}));
vi.mock('../services/SoftMuteService', () => ({
  SoftMuteService: {
    getInstance: () => ({ syncFromRelays: sideTaskSpies.softMutesSync }),
  },
}));
vi.mock('../services/SusSpamService', () => ({
  SusSpamService: {
    getInstance: () => ({ syncFromRelays: sideTaskSpies.susSpamSync }),
  },
}));
vi.mock('../services/PetnameService', () => ({
  PetnameService: {
    getInstance: () => ({ syncFromRelays: sideTaskSpies.petnamesSync }),
  },
}));
vi.mock('../services/dm/DMToastNotifier', () => ({
  DMToastNotifier: { getInstance: vi.fn(), reset: vi.fn() },
}));
// follows' loadFollowListSideTask: no user → early return. Its sibling
// (firstPublishFollowListSideTask) is spied through the AutoSyncService
// mock above.
vi.mock('../services/AuthService', () => ({
  AuthService: { getInstance: () => ({ getCurrentUser: () => null }) },
}));
vi.mock('../services/UserService', () => ({
  UserService: {
    getInstance: () => ({ getUserFollowing: async () => [] as string[] }),
  },
}));
vi.mock('../services/AppState', () => ({
  AppState: { getInstance: () => ({ setState: vi.fn() }) },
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

  it('unhide flips the flag back ON — flag only, NO machinery load (focus-scoped)', () => {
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

  it('visible messages → stopped too (boot silence — machinery follows focus)', () => {
    reconcileDomainShutdown([]);

    expect(loader.stops.dms).toHaveBeenCalledTimes(1);
    expect(loader.starts.dms).not.toHaveBeenCalled();
    expect(loader.stops.notifications).toHaveBeenCalledTimes(1);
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

// ============================================================================
// applyFocusMachinery — the ONE focus machinery driver ("load/connect on
// focus", user contract 2026-11-30, 2.0.0 main feature). This principle
// must never break:
//   desired state = focus closure ∪ visible diode trio,
//   delta-applied against the last applied state (idempotent across
//   focus switches AND hidden-set changes).
// ============================================================================
describe('applyFocusMachinery — focus-scoped machinery driver (2026-11-30)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    flags.bookmarks = true;
    flags.tribes = true;
    hiddenStore.ids = [];
    widgetFlags.btc = false;
    widgetFlags.btcWidget = false;
    widgetFlags.live = false;
    widgetFlags.liveWidget = false;
    widgetFlags.wallet = false;
    widgetFlags.majlisWidget = false;
    widgetFlags.quranDaily = false;
    // Reset the driver's module state through its sanctioned paths: the
    // session boundary clears the one-shot side-task ledger, boot
    // alignment nulls the delta baseline and stops services. The boot
    // apply re-establishes the canonical baseline (visible trio) so
    // every test starts from the SAME state; afterwards the recording
    // noise is cleared and each test asserts only ITS OWN delta.
    bus.emit('user:logout' as never, undefined);
    reconcileDomainShutdown([]);
    const baseline = await applyFocusMachinery(null);
    // The side tasks run detached — settle them BEFORE clearing the
    // recording noise, so every test asserts only ITS OWN delta.
    await baseline.sideTasks;
    loader.stops.dms.mockClear();
    loader.stops.notifications.mockClear();
    loader.starts.dms.mockClear();
    loader.starts.notifications.mockClear();
    addonLoader.ensureLoaded.mockClear();
    addonLoader.deactivateOnDemand.mockClear();
    sideTaskSpies.bookmarkReadStateStart.mockClear();
    sideTaskSpies.softMutesSync.mockClear();
    sideTaskSpies.susSpamSync.mockClear();
    sideTaskSpies.petnamesSync.mockClear();
    sideTaskSpies.firstPublish.mockClear();
  });

  it('boot baseline (SV): exactly the visible diode trio is active — nothing else', async () => {
    expect(isFocusMachineryActive('notifications')).toBe(true);
    expect(isFocusMachineryActive('messages')).toBe(true);
    expect(isFocusMachineryActive('bookmarks')).toBe(true);
    expect(isFocusMachineryActive('majlis')).toBe(false);
    expect(isFocusMachineryActive('social')).toBe(false);
    // The baseline produced zero machinery work beyond the trio (noise
    // cleared in beforeEach).
    expect(addonLoader.ensureLoaded).not.toHaveBeenCalled();
    expect(loader.starts.notifications).not.toHaveBeenCalled();
    expect(loader.starts.dms).not.toHaveBeenCalled();
  });

  it('workspace "Social min." (messages hidden): ONLY notifications machinery lives', async () => {
    hiddenStore.ids = ['messages'];
    reconcileDomainShutdown(hiddenStore.ids);
    loader.stops.dms.mockClear();
    loader.stops.notifications.mockClear();

    await applyFocusMachinery(null);

    expect(loader.starts.notifications).toHaveBeenCalledTimes(1);
    expect(loader.starts.dms).not.toHaveBeenCalled();
    expect(isFocusMachineryActive('messages')).toBe(false);
    expect(isFocusMachineryActive('notifications')).toBe(true);
  });

  it('all three trio domains + the visible-addon scheduler hidden → the boot apply starts NOTHING (hidden = silent)', async () => {
    hiddenStore.ids = [
      'notifications',
      'messages',
      'bookmarks',
      // The visibility-entitled schedulers join the silence —
      // hidden = silent covers them the same way.
      'follower-notification',
      'feedback-board',
    ];
    reconcileDomainShutdown(hiddenStore.ids);
    loader.stops.dms.mockClear();
    loader.stops.notifications.mockClear();

    await applyFocusMachinery(null);

    expect(loader.starts.notifications).not.toHaveBeenCalled();
    expect(loader.starts.dms).not.toHaveBeenCalled();
    expect(isFocusMachineryActive('notifications')).toBe(false);
    expect(isFocusMachineryActive('messages')).toBe(false);
    expect(isFocusMachineryActive('bookmarks')).toBe(false);
    expect(addonLoader.ensureLoaded).not.toHaveBeenCalled();
  });

  it('focus enter loads the dependency closure; content infra rides ANY focus', async () => {
    const seen: Array<string | null> = [];
    const sub = bus.on(
      'focus:domain-focused' as never,
      (data: { id: string | null }) => seen.push(data.id)
    );

    await applyFocusMachinery('majlis');
    bus.off(sub);

    expect(seen).toEqual(['majlis']);
    expect(isFocusMachineryActive('majlis')).toBe(true);
    // majlis closure = majlis only → its addon (registry id nostr-majlis)…
    expect(addonLoader.ensureLoaded).toHaveBeenCalledWith('nostr-majlis');
    // …plus the content infra (bookmarks/custom-emojis/wordfilter pair).
    expect(addonLoader.ensureLoaded).toHaveBeenCalledWith('custom-emojis');
    expect(addonLoader.ensureLoaded).toHaveBeenCalledWith('wordfilter');
    // The live trio is NOT churned by a focus enter (no stop/restart).
    expect(loader.starts.notifications).not.toHaveBeenCalled();
    expect(loader.stops.notifications).not.toHaveBeenCalled();
    expect(loader.stops.dms).not.toHaveBeenCalled();
  });

  it('focus switch: the old focus addon unloads, the new closure applies (delta)', async () => {
    await applyFocusMachinery('majlis');
    addonLoader.ensureLoaded.mockClear();
    addonLoader.deactivateOnDemand.mockClear();

    await applyFocusMachinery('social');

    expect(addonLoader.deactivateOnDemand).toHaveBeenCalledWith('nostr-majlis');
    // social closure (social/notifications/follows/muted) has no addon of
    // its own — nothing NEW loads beyond what majlis already loaded.
    expect(addonLoader.ensureLoaded).not.toHaveBeenCalled();
    // Trio services stay untouched by the switch.
    expect(loader.stops.notifications).not.toHaveBeenCalled();
    expect(loader.stops.dms).not.toHaveBeenCalled();
  });

  it('focus leave: closure-only addons unload — trio addons and sidebar widgets stay', async () => {
    widgetFlags.wallet = true; // wallet widget enabled → protected from unload
    await applyFocusMachinery('majlis');
    addonLoader.ensureLoaded.mockClear();

    await applyFocusMachinery(null);

    expect(addonLoader.deactivateOnDemand).toHaveBeenCalledWith('nostr-majlis');
    expect(addonLoader.deactivateOnDemand).toHaveBeenCalledWith('wordfilter');
    // The widget addon must NEVER be unloaded by the driver (the stage's
    // widget ensure-load would ping-pong with it).
    expect(addonLoader.deactivateOnDemand).not.toHaveBeenCalledWith(
      'wallet-balance'
    );
    // The diode trio survives the focus leave.
    expect(isFocusMachineryActive('notifications')).toBe(true);
    expect(isFocusMachineryActive('messages')).toBe(true);
    expect(isFocusMachineryActive('bookmarks')).toBe(true);
  });

  it('idempotent re-run: applying the same state again does zero work', async () => {
    await applyFocusMachinery(null);

    expect(loader.starts.notifications).not.toHaveBeenCalled();
    expect(loader.stops.notifications).not.toHaveBeenCalled();
    expect(loader.starts.dms).not.toHaveBeenCalled();
    expect(loader.stops.dms).not.toHaveBeenCalled();
    expect(addonLoader.ensureLoaded).not.toHaveBeenCalled();
    expect(addonLoader.deactivateOnDemand).not.toHaveBeenCalled();
  });

  it('unhiding messages mid-session starts the DM machinery on the re-sync', async () => {
    hiddenStore.ids = ['messages'];
    reconcileDomainShutdown(hiddenStore.ids);
    loader.stops.dms.mockClear();
    loader.stops.notifications.mockClear();
    await applyFocusMachinery(null);
    expect(loader.starts.dms).not.toHaveBeenCalled();

    hiddenStore.ids = [];
    await applyFocusMachinery(null); // applyDomainShutdown's re-sync path

    expect(loader.starts.dms).toHaveBeenCalledTimes(1);
    expect(isFocusMachineryActive('messages')).toBe(true);
  });

  it('hiding messages mid-session stops the DM machinery on the re-sync', async () => {
    expect(isFocusMachineryActive('messages')).toBe(true); // baseline

    hiddenStore.ids = ['messages'];
    await applyFocusMachinery(null);

    expect(loader.stops.dms).toHaveBeenCalledTimes(1);
    expect(isFocusMachineryActive('messages')).toBe(false);
  });

  it('one-shot side tasks run once per session — re-armed by user:login', async () => {
    // The baseline apply (beforeEach) already ran them; a same-state
    // re-run must NOT repeat them (the one-shot ledger guards).
    await applyFocusMachinery(null);
    expect(sideTaskSpies.bookmarkReadStateStart).not.toHaveBeenCalled();
    expect(sideTaskSpies.softMutesSync).not.toHaveBeenCalled();

    bus.emit('user:login' as never, undefined);
    const rearm = await reapplyFocusMachinery();
    await rearm.sideTasks;

    expect(sideTaskSpies.bookmarkReadStateStart).toHaveBeenCalledTimes(1);
    // The full re-establishment: services restarted on the fresh baseline.
    expect(loader.starts.notifications).toHaveBeenCalledTimes(1);
    expect(loader.starts.dms).toHaveBeenCalledTimes(1);
  });

  it('hiding bookmarks mid-session: machinery + side task silenced on the re-sync', async () => {
    hiddenStore.ids = ['bookmarks'];
    await applyFocusMachinery(null);

    expect(sideTaskSpies.bookmarkReadStateStart).not.toHaveBeenCalled();
    expect(isFocusMachineryActive('bookmarks')).toBe(false);
    // The still-visible trio parts keep running untouched.
    expect(isFocusMachineryActive('notifications')).toBe(true);
    expect(loader.stops.notifications).not.toHaveBeenCalled();
  });

  it('list first publishes: each list once per session, on the first focus whose closure has it', async () => {
    // Boot baseline (SV): no focus — only the visible-object trio ran
    // (cleared above). follows/mutes/tribes never start without a focus.
    expect(sideTaskSpies.firstPublish).not.toHaveBeenCalled();

    // Timeline closure = social/notifications/follows/muted.
    const timeline = await applyFocusMachinery('social');
    await timeline.sideTasks;
    expect(sideTaskSpies.firstPublish).toHaveBeenCalledWith('follows');
    expect(sideTaskSpies.firstPublish).toHaveBeenCalledWith('mutes');
    expect(sideTaskSpies.firstPublish).not.toHaveBeenCalledWith('tribes');

    // Another follows-closure focus in the SAME session: the one-shot
    // ledger holds (no second signature request).
    const tribes = await applyFocusMachinery('tribes');
    await tribes.sideTasks;
    expect(sideTaskSpies.firstPublish).toHaveBeenCalledWith('tribes');
    expect(sideTaskSpies.firstPublish).toHaveBeenCalledTimes(3);

    // Next session: armed again.
    bus.emit('user:login' as never, undefined);
    const nextSession = await reapplyFocusMachinery();
    await nextSession.sideTasks;
    expect(sideTaskSpies.firstPublish).toHaveBeenCalledTimes(6);
  });

  it('a focus without lists in its closure never asks for a first publish', async () => {
    const before = sideTaskSpies.firstPublish.mock.calls.length;
    const enter = await applyFocusMachinery('majlis');
    await enter.sideTasks;

    expect(sideTaskSpies.firstPublish.mock.calls.length).toBe(before);
    expect(sideTaskSpies.petnamesSync).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Graph = Single Source of Truth — the machinery MUST follow
// FOCUS_DOMAIN_REQUIRES. These tests derive their expectations FROM THE
// GRAPH (independent BFS here, not the driver's own closure), so a
// broken graph edge or a broken closure implementation fails loudly:
// the graph says which objects may live together, the driver executes
// exactly that.
// ============================================================================

/** Registry ids — the REAL FOCUS_DOMAINS config (jsdom + logger mock make
 * the surface chain loadable; see the mocks at the top of this file). */
const REGISTRY_IDS = FOCUS_DOMAINS.map(d => d.id);

/** The visible diode trio — always part of the desired machinery state. */
const TRIO = new Set(['notifications', 'messages', 'bookmarks']);

/** Visibility-entitled ADDON domains (BASE_VISIBLE_ADDON_DOMAINS): their
 * machinery rides boot by visibility, exactly like the trio — part of
 * every desired state while not hidden. */
const VISIBLE_ADDONS = new Set(['follower-notification', 'feedback-board']);

/** Independent transitive closure over the graph (NOT the driver's own
 * focusClosure — same source, separate implementation, on purpose). */
function graphClosure(root: string): Set<string> {
  const out = new Set<string>();
  const visit = (cur: string): void => {
    if (out.has(cur)) return;
    out.add(cur);
    for (const dep of FOCUS_DOMAIN_REQUIRES[cur] ?? []) visit(dep);
  };
  visit(root);
  return out;
}

describe('Graph ⟷ machinery linkage (FOCUS_DOMAIN_REQUIRES drives the driver)', () => {
  beforeEach(() => {
    // Nothing hidden: the sweep asserts the FULL closure ∪ trio.
    hiddenStore.ids = [];
  });

  it('registry sync: every graph id (edge source, edge target, locked) is a registry id', () => {
    // A typo in an edge target would silently produce a closure with an
    // unknown id — no machinery, no error. This test makes it loud.
    for (const [source, targets] of Object.entries(FOCUS_DOMAIN_REQUIRES)) {
      expect(
        REGISTRY_IDS,
        `edge source "${source}" must be a registry id`
      ).toContain(source);
      for (const target of targets) {
        expect(
          REGISTRY_IDS,
          `edge target "${target}" (required by "${source}") must be a registry id`
        ).toContain(target);
      }
    }
    for (const locked of Object.keys(LOCKED_DOMAINS)) {
      expect(
        REGISTRY_IDS,
        `locked domain "${locked}" must be a registry id`
      ).toContain(locked);
    }
    // Registry itself: unique ids (a duplicate entry would double-render
    // a circle and split the machinery delta).
    expect(new Set(REGISTRY_IDS).size).toBe(REGISTRY_IDS.length);
  });

  it('transitive chain: focus "recipes" reaches notifications over TWO hops (recipes → articles → notifications)', async () => {
    await applyFocusMachinery('recipes');

    expect(isFocusMachineryActive('recipes')).toBe(true);
    expect(isFocusMachineryActive('articles')).toBe(true);
    expect(isFocusMachineryActive('notifications')).toBe(true);
    // Non-closure objects stay cold.
    expect(isFocusMachineryActive('majlis')).toBe(false);
    expect(isFocusMachineryActive('marketplace')).toBe(false);
  });

  it.each(REGISTRY_IDS)(
    'sweep %s: machinery = graph closure ∪ trio ∪ visible-addons on enter, base on leave',
    async id => {
      const expectedOnEnter = new Set([
        ...graphClosure(id),
        ...TRIO,
        ...VISIBLE_ADDONS,
      ]);
      const expectedOnLeave = new Set([...TRIO, ...VISIBLE_ADDONS]);

      await applyFocusMachinery(id);
      for (const check of REGISTRY_IDS) {
        expect(
          isFocusMachineryActive(check),
          `after focusing "${id}", "${check}" must be ` +
            `${expectedOnEnter.has(check) ? 'ACTIVE' : 'cold'}`
        ).toBe(expectedOnEnter.has(check));
      }

      await applyFocusMachinery(null);
      for (const check of REGISTRY_IDS) {
        expect(
          isFocusMachineryActive(check),
          `after leaving "${id}", "${check}" must be ` +
            `${expectedOnLeave.has(check) ? 'ACTIVE' : 'cold'}`
        ).toBe(expectedOnLeave.has(check));
      }
    }
  );

  it('visible-addon scheduler: follower-notification runs while visible — also with NO focus', async () => {
    // Fresh baseline: whatever an earlier test applied, re-derive from
    // scratch so the addon delta is observable (the reapply itself IS
    // the fresh-baseline apply — its load is the assertion).
    addonLoader.ensureLoaded.mockClear();
    await reapplyFocusMachinery();

    expect(isFocusMachineryActive('follower-notification')).toBe(true);
    expect(addonLoader.ensureLoaded).toHaveBeenCalledWith(
      'follower-notification'
    );
  });

  it('hidden follower-notification: scheduler unloaded on the re-sync (RAM principle)', async () => {
    hiddenStore.ids = [];
    await reapplyFocusMachinery();
    expect(isFocusMachineryActive('follower-notification')).toBe(true);

    hiddenStore.ids = ['follower-notification'];
    await applyFocusMachinery(null);

    expect(isFocusMachineryActive('follower-notification')).toBe(false);
    expect(addonLoader.deactivateOnDemand).toHaveBeenCalledWith(
      'follower-notification'
    );
  });
});
