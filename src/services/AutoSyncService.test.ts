/* eslint-disable camelcase -- Nostr protocol event fields are snake_case by spec */
/** @vitest-environment jsdom */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

const TEST_PK = 'aa'.repeat(32);
const NOW = 1_800_000_000;

const authState = vi.hoisted(() => ({
  currentUser: { pubkey: 'aa'.repeat(32), npub: 'npub1testuser' },
  isBunkerAuth: false,
}));
const connectivityState = vi.hoisted(() => ({ online: true }));
// Stable object — module-level consumers (file.ts etc.) capture getInstance()
// once, so flipping a property must be visible through the captured reference.
const platformState = vi.hoisted(() => ({
  isDesktop: false,
  isBrowser: true,
  isMobile: false,
  isNative: false,
}));
const addonState = vi.hoisted(() => ({ bookmarks: true, tribes: true }));

const relay = vi.hoisted(() => ({
  kind3Events: [] as unknown[],
  mutesEvents: [] as unknown[],
  bookmarkSetEvents: [] as unknown[],
  bookmarkDeletionEvents: [] as unknown[],
  bookmarkOrderEvents: [] as unknown[],
  bookmarkDeletionRecord: [] as unknown[],
  tribeSetEvents: [] as unknown[],
  tribeDeletionEvents: [] as unknown[],
  tribeOrderEvents: [] as unknown[],
  tribeDeletionRecord: [] as unknown[],
  published: [] as Array<{ kind: number; tags: string[][]; content: string }>,
  // First-publish absence check (publishListIfAbsent): the write
  // relays asked and the answer each relay URL gives. A URL without an entry
  // never answers (timed out) — the same as a relay that is offline.
  writeRelays: ['wss://relay'],
  fetchAnswers: {} as Record<string, { events: unknown[]; timedOut: boolean }>,
  fetchCount: 0,
  // In-flight fetchWithMeta calls: peak shows how many were asked at once.
  inFlight: 0,
  peakInFlight: 0,
  beforeFetch: null as null | (() => void),
  // The list sync paths go through fetchEvents: an optional fake-timer hold
  // (ms) keeps a pull in flight across timer advances, and the hook fires at
  // fetch start (the classic "user changes the list mid-pull" window).
  fetchHoldMs: 0,
  beforeListFetch: null as null | (() => void),
}));

function resetRelay(): void {
  relay.kind3Events = [];
  relay.mutesEvents = [];
  relay.bookmarkSetEvents = [];
  relay.bookmarkDeletionEvents = [];
  relay.bookmarkOrderEvents = [];
  relay.bookmarkDeletionRecord = [];
  relay.tribeSetEvents = [];
  relay.tribeDeletionEvents = [];
  relay.tribeOrderEvents = [];
  relay.tribeDeletionRecord = [];
  relay.published = [];
  relay.writeRelays = ['wss://relay'];
  relay.fetchAnswers = {};
  relay.fetchCount = 0;
  relay.inFlight = 0;
  relay.peakInFlight = 0;
  relay.beforeFetch = null;
  relay.fetchHoldMs = 0;
  relay.beforeListFetch = null;
}

vi.mock('./AuthService', () => ({
  AuthService: {
    getInstance: () => ({
      getCurrentUser: () => authState.currentUser,
      isBunkerAuth: () => authState.isBunkerAuth,
    }),
  },
}));

vi.mock('./ConnectivityService', () => ({
  ConnectivityService: {
    getInstance: () => ({ isOnline: () => connectivityState.online }),
  },
}));

vi.mock('./PlatformService', () => ({
  PlatformService: {
    getInstance: () => platformState,
  },
}));

vi.mock('./DataSaverService', () => ({
  isDataSaverEnabled: () => false,
}));

vi.mock('../addons/bookmarks/index', () => ({
  isBookmarksEnabled: () => addonState.bookmarks,
  isReadSyncEnabled: () => false,
  setBookmarksEnabled: () => {},
}));

vi.mock('../addons/tribes/index', () => ({
  isTribesEnabled: () => addonState.tribes,
  setTribesEnabled: () => {},
}));

vi.mock('../lists/relays', () => ({
  getTransport: () => ({
    fetchWithMeta: async (
      relays: string[]
    ): Promise<{ events: unknown[]; timedOut: boolean }> => {
      relay.fetchCount++;
      relay.inFlight++;
      relay.peakInFlight = Math.max(relay.peakInFlight, relay.inFlight);
      relay.beforeFetch?.();
      // One microtask hop: calls issued together are then in flight at the
      // same time (the concurrency bound under test).
      await Promise.resolve();
      relay.inFlight--;
      return (
        relay.fetchAnswers[relays[0] ?? ''] ?? { events: [], timedOut: true }
      );
    },
  }),
  getReadRelays: () => [],
  getWriteRelays: () => relay.writeRelays,
  getCurrentUserPubkey: () => 'aa'.repeat(32),
  requireAuth: () => ({ pubkey: 'aa'.repeat(32) }),
  fetchEvents: async (
    filters: Array<{ kinds?: number[]; '#d'?: string[] }>
  ): Promise<unknown[]> => {
    relay.beforeListFetch?.();
    if (relay.fetchHoldMs > 0) {
      await new Promise(resolve => setTimeout(resolve, relay.fetchHoldMs));
    }
    const f = filters[0] ?? {};
    const dTags = f['#d'] ?? [];
    if (dTags.includes('noornote:bookmark-deletions'))
      return relay.bookmarkDeletionRecord;
    if (dTags.includes('noornote:bookmark-folders-order'))
      return relay.bookmarkOrderEvents;
    if (dTags.includes('noornote:tribe-deletions'))
      return relay.tribeDeletionRecord;
    if (dTags.includes('noornote:tribe-folders-order'))
      return relay.tribeOrderEvents;
    switch (f.kinds?.[0]) {
      case 3:
        return relay.kind3Events;
      case 10000:
        return relay.mutesEvents;
      case 30003:
        return relay.bookmarkSetEvents;
      case 30000:
        return relay.tribeSetEvents;
      case 5:
        return relay.bookmarkDeletionEvents;
      default:
        return [];
    }
  },
  publishEvent: async (event: {
    kind: number;
    tags: string[][];
    content: string;
  }) => {
    relay.published.push(event);
    return new Set(['wss://relay']);
  },
  signEvent: async (event: {
    kind: number;
    tags: string[][];
    content: string;
  }) => ({
    ...event,
    id: 'de'.repeat(32),
    sig: 'ff'.repeat(64),
  }),
  encryptContent: async () => '',
  decryptContent: async () => null,
}));

import { AutoSyncService } from './AutoSyncService';
import { TypedEventBus } from '../core/TypedEventBus';
import { getListLastModified, setListLastModified } from '../lists/storage';
import { getFollowItems, type FollowItem } from '../lists/follows';
import { getMuteItems } from '../lists/mutes';
import {
  readBrowserBookmarks,
  getBookmarkFolderService,
  type BookmarkItem,
} from '../lists/bookmarks';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';
import { SystemLogger } from './SystemLogger';

const storage = PerAccountLocalStorage.getInstance();
const bus = TypedEventBus.getInstance();

const PK_OLD = '01'.repeat(32);
const PK_NEW = '02'.repeat(32);
const PK_EXTRA = '03'.repeat(32);
const ITEM_A = 'a1'.padEnd(64, '0');
const ITEM_B = 'b1'.padEnd(64, '0');

function follow(pubkey: string): FollowItem {
  return { id: pubkey, pubkey, addedAt: NOW, isPrivate: false };
}

function kind3Event(created_at: number, pubkeys: string[]): NostrEvent {
  return {
    kind: 3,
    id: `k3-${created_at}`,
    pubkey: TEST_PK,
    created_at,
    tags: pubkeys.map(pk => ['p', pk]),
    content: '',
    sig: 'ff'.repeat(64),
  } as unknown as NostrEvent;
}

function muteEvent(created_at: number, pubkeys: string[]): NostrEvent {
  return {
    kind: 10000,
    id: `k10000-${created_at}`,
    pubkey: TEST_PK,
    created_at,
    tags: pubkeys.map(pk => ['p', pk]),
    content: '',
    sig: 'ff'.repeat(64),
  } as unknown as NostrEvent;
}

function bookmarkSetEvent(
  dTag: string,
  created_at: number,
  itemIds: string[]
): NostrEvent {
  return {
    kind: 30003,
    id: `bm-${dTag}-${created_at}`,
    pubkey: TEST_PK,
    created_at,
    tags: [['d', dTag], ...itemIds.map(id => ['e', id])],
    content: '',
    sig: 'ff'.repeat(64),
  } as unknown as NostrEvent;
}

function bookmarkOrderEvent(created_at: number, order: string[]): NostrEvent {
  return {
    kind: 30078,
    id: `bmo-${created_at}`,
    pubkey: TEST_PK,
    created_at,
    tags: [
      ['d', 'noornote:bookmark-folders-order'],
      ...order.map(d => ['a', `30003:${TEST_PK}:${d}`]),
    ],
    content: JSON.stringify({ order }),
    sig: 'ff'.repeat(64),
  } as unknown as NostrEvent;
}

function bookmarkDeletionEvent(created_at: number, folder: string): NostrEvent {
  return {
    kind: 5,
    id: `bmdel-${created_at}-${folder}`,
    pubkey: TEST_PK,
    created_at,
    tags: [['a', `30003:${TEST_PK}:${folder}`]],
    content: '',
    sig: 'ff'.repeat(64),
  } as unknown as NostrEvent;
}

function bookmarkItem(id: string): BookmarkItem {
  return { id, type: 'e', value: id, addedAt: NOW };
}

/** Seed follows WITHOUT emitting follow:updated (would trigger the push path). */
function seedFollowsSilently(items: FollowItem[]): void {
  storage.set(StorageKeys.FOLLOWS, items);
}

/** Seed two local bookmark folders A + B with one item each. */
function seedBookmarkFolders(): void {
  const folders = [
    { id: 'folder_A', name: 'A', createdAt: (NOW - 5000) * 1000 },
    { id: 'folder_B', name: 'B', createdAt: (NOW - 5000) * 1000 },
  ];
  storage.set(StorageKeys.BOOKMARK_FOLDERS, folders);
  storage.set(StorageKeys.BOOKMARK_FOLDER_ASSIGNMENTS, [
    { bookmarkId: ITEM_A, folderId: 'folder_A', order: 0 },
    { bookmarkId: ITEM_B, folderId: 'folder_B', order: 0 },
  ]);
  storage.set(StorageKeys.BOOKMARK_ROOT_ORDER, [
    { type: 'folder', id: 'folder_A' },
    { type: 'folder', id: 'folder_B' },
  ]);
  const write = (items: BookmarkItem[]) =>
    storage.set(StorageKeys.BOOKMARKS, items);
  write([bookmarkItem(ITEM_A), bookmarkItem(ITEM_B)]);
}

function publishedKinds(kind: number): number {
  return relay.published.filter(p => p.kind === kind).length;
}

async function runScheduledSync(): Promise<void> {
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW * 1000));
  localStorage.clear();
  resetRelay();
  connectivityState.online = true;
  platformState.isDesktop = false;
  addonState.bookmarks = true;
  addonState.tribes = true;
  authState.currentUser = { pubkey: TEST_PK, npub: 'npub1testuser' };
  authState.isBunkerAuth = false;
  const service = AutoSyncService.getInstance();
  // No public resume API exists (v2 keeps the pause permanently), so tests
  // reset the singleton flag directly to stay order-independent.
  (service as unknown as { focusUiPaused: boolean }).focusUiPaused = false;
  // Cancel the constructor's startup-sync timer so tests start from a clean slate.
  bus.emit('user:logout');
  void service;
});

afterEach(() => {
  bus.emit('user:logout');
  vi.useRealTimers();
  localStorage.clear();
});

// ===========================================================================
// Pull path (Easy Mode): startup / periodic / scheduled sync
// ===========================================================================

describe('AutoSyncService pull (timestamp-based, no modal)', () => {
  it('relay newer → applies the relay version and adopts its timestamp', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 200);
    relay.kind3Events = [kind3Event(NOW, [PK_NEW])];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();

    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_NEW]);
    expect(getListLastModified('follows')).toBe(NOW);
  });

  it('local newer → pushes the local version to the relays (local state untouched)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW);
    relay.kind3Events = [kind3Event(NOW - 100, [PK_NEW])];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();

    expect(publishedKinds(3)).toBe(1);
    const kind3 = relay.published.find(p => p.kind === 3)!;
    expect(kind3.tags).toContainEqual(['p', PK_OLD]);
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD]);
  });

  it('equal timestamps → pushes local (else-branch documents current behavior)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW);
    relay.kind3Events = [kind3Event(NOW, [PK_NEW])];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();

    expect(publishedKinds(3)).toBe(1);
  });

  it('relay empty + local items would be removed → skipped (empty-relay safety)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 200);
    relay.kind3Events = [];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();

    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD]);
    expect(getListLastModified('follows')).toBe(NOW - 200);
    expect(publishedKinds(3)).toBe(0);
  });

  it('no differences at all → no action, no publish', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 200);
    relay.kind3Events = [kind3Event(NOW - 200, [PK_OLD])];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();

    expect(publishedKinds(3)).toBe(0);
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD]);
  });

  it('mutes: relay newer → overwrite applied', async () => {
    storage.set(StorageKeys.MUTES, [
      { type: 'user', id: PK_OLD, isPrivate: false, addedAt: NOW - 500 },
    ]);
    setListLastModified('mutes', NOW - 200);
    relay.mutesEvents = [muteEvent(NOW, [PK_NEW])];

    AutoSyncService.getInstance().scheduleSyncForList('mutes');
    await runScheduledSync();

    expect(getMuteItems().map(i => i.id)).toEqual([PK_NEW]);
    expect(getListLastModified('mutes')).toBe(NOW);
  });
});

// ===========================================================================
// applyOverwrite sanity check (Mass-Deletion protection, 2026-04-30)
// ===========================================================================

describe('AutoSyncService bookmark applyOverwrite sanity check', () => {
  it('refuses the overwrite when folders would vanish without kind:5 proof', async () => {
    seedBookmarkFolders();
    setListLastModified('bookmarks', NOW - 200);
    // Relay only knows folder A — B is missing WITHOUT a deletion marker.
    relay.bookmarkSetEvents = [bookmarkSetEvent('A', NOW, [ITEM_A])];
    relay.bookmarkOrderEvents = [bookmarkOrderEvent(NOW, ['A'])];

    AutoSyncService.getInstance().scheduleSyncForList('bookmarks');
    await runScheduledSync();

    // Nothing was applied: both items and both folders survive untouched.
    expect(
      readBrowserBookmarks()
        .map(i => i.id)
        .sort()
    ).toEqual([ITEM_A, ITEM_B].sort());
    expect(
      getBookmarkFolderService()
        .getFolders()
        .map(f => f.name)
    ).toEqual(['A', 'B']);
    expect(getListLastModified('bookmarks')).toBe(NOW - 200);
    expect(publishedKinds(30003)).toBe(0);
  });

  it('applies the overwrite when the removal has kind:5 proof', async () => {
    seedBookmarkFolders();
    setListLastModified('bookmarks', NOW - 200);
    relay.bookmarkSetEvents = [bookmarkSetEvent('A', NOW, [ITEM_A])];
    relay.bookmarkOrderEvents = [bookmarkOrderEvent(NOW, ['A'])];
    relay.bookmarkDeletionEvents = [bookmarkDeletionEvent(NOW - 100, 'B')];

    AutoSyncService.getInstance().scheduleSyncForList('bookmarks');
    await runScheduledSync();

    expect(readBrowserBookmarks().map(i => i.id)).toEqual([ITEM_A]);
    expect(
      getBookmarkFolderService()
        .getFolders()
        .map(f => f.name)
    ).toEqual(['A']);
    expect(getListLastModified('bookmarks')).toBe(NOW);
  });

  it('the apply-emitted bookmark:updated does not schedule a redundant push (loop safety)', async () => {
    seedBookmarkFolders();
    setListLastModified('bookmarks', NOW - 200);
    // A legitimate overwrite (folder B removal has kind:5 proof) — the
    // apply's setBrowserItems emits bookmark:updated while isSyncing is
    // held AND while the relay state is being applied. That emission is
    // loop-safety: no timestamp flip, no scheduled push.
    relay.bookmarkSetEvents = [bookmarkSetEvent('A', NOW, [ITEM_A])];
    relay.bookmarkOrderEvents = [bookmarkOrderEvent(NOW, ['A'])];
    relay.bookmarkDeletionEvents = [bookmarkDeletionEvent(NOW - 100, 'B')];

    AutoSyncService.getInstance().scheduleSyncForList('bookmarks');
    await runScheduledSync();
    await vi.advanceTimersByTimeAsync(3000); // would fire any scheduled push

    expect(readBrowserBookmarks().map(i => i.id)).toEqual([ITEM_A]);
    expect(getListLastModified('bookmarks')).toBe(NOW); // relay stamp stands
    expect(publishedKinds(30003)).toBe(0);
  });

  it('a change stamped between the compare and the apply → pushes instead of overwriting (ms-race hardening)', async () => {
    seedBookmarkFolders();
    setListLastModified('bookmarks', NOW - 200);
    relay.bookmarkSetEvents = [bookmarkSetEvent('A', NOW, [ITEM_A])];
    relay.bookmarkOrderEvents = [bookmarkOrderEvent(NOW, ['A'])];
    relay.bookmarkDeletionEvents = [bookmarkDeletionEvent(NOW - 100, 'B')];
    // A change lands in the ms-window between the timestamp compare and the
    // apply (the folder capture's dynamic import is the only yield there).
    // Simulate it by stamping the list from a microtask queued off the
    // sync's own 'diff' log call — the last one before the compare — so the
    // stamp fires exactly at that yield, before the recheck.
    const logger = SystemLogger.getInstance();
    const infoSpy = vi
      .spyOn(logger, 'info')
      .mockImplementation((...args: unknown[]) => {
        const msg = args[1];
        if (typeof msg === 'string' && msg.includes('diff - added')) {
          queueMicrotask(() => setListLastModified('bookmarks', NOW));
        }
      });

    AutoSyncService.getInstance().scheduleSyncForList('bookmarks');
    await runScheduledSync();
    infoSpy.mockRestore();
    await vi.advanceTimersByTimeAsync(3000);

    // NOT overwritten: both items survived; the local state was pushed.
    expect(
      readBrowserBookmarks()
        .map(i => i.id)
        .sort()
    ).toEqual([ITEM_A, ITEM_B].sort());
    expect(publishedKinds(30003)).toBeGreaterThanOrEqual(1);
    expect(getListLastModified('bookmarks')).toBeGreaterThanOrEqual(NOW);
  });
});

// ===========================================================================
// Push path (Easy Mode): change → file + relay
// ===========================================================================

describe('AutoSyncService push (change-driven)', () => {
  it('follows changes are pushed with a 2.5s debounce and collapsed', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    bus.emit('follow:updated');
    bus.emit('follow:updated'); // within the debounce window → collapses

    await vi.advanceTimersByTimeAsync(2600);

    expect(publishedKinds(3)).toBe(1);
    expect(getListLastModified('follows')).toBe(NOW);
  });

  it('mutes are pushed immediately (no debounce — unmute protection)', async () => {
    storage.set(StorageKeys.MUTES, [
      { type: 'user', id: PK_OLD, isPrivate: false, addedAt: NOW },
    ]);
    bus.emit('mute:updated');
    await vi.advanceTimersByTimeAsync(0);

    expect(publishedKinds(10000)).toBe(1);
  });

  it('saves the list to file first on desktop', async () => {
    const writes: string[] = [];
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      getHomeDir: async () => '/home/test',
      fsExists: async () => false,
      fsMkdir: async () => undefined,
      writeTextFile: async (path: string) => {
        writes.push(path);
      },
      readTextFile: async () => '[]',
    };
    platformState.isDesktop = true;
    seedFollowsSilently([follow(PK_OLD)]);

    bus.emit('follow:updated');
    await vi.advanceTimersByTimeAsync(2600);

    expect(writes.length).toBeGreaterThanOrEqual(2); // public + private follows file
    expect(writes.some(p => p.includes('follows-public.json'))).toBe(true);
    expect(publishedKinds(3)).toBe(1);
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('manual mode → change events trigger nothing', async () => {
    storage.set(StorageKeys.LIST_SYNC_MODE, 'manual');
    seedFollowsSilently([follow(PK_OLD)]);
    bus.emit('follow:updated');
    await vi.advanceTimersByTimeAsync(3000);
    expect(publishedKinds(3)).toBe(0);
  });

  it('disabled bookmarks addon → bookmark changes are not synced', async () => {
    addonState.bookmarks = false;
    readBrowserBookmarks();
    bus.emit('bookmark:updated');
    await vi.advanceTimersByTimeAsync(3000);
    expect(publishedKinds(30003)).toBe(0);
  });

  it('offline → relay sync skipped', async () => {
    connectivityState.online = false;
    seedFollowsSilently([follow(PK_OLD)]);
    bus.emit('follow:updated');
    await vi.advanceTimersByTimeAsync(3000);
    expect(publishedKinds(3)).toBe(0);
  });

  it('v2 regression: follow:updated publishes even with focusUiPaused — background fetch stays paused', async () => {
    // 2026-12-06 first-publish bug: pauseForFocusUi() blocked the ENTIRE
    // event-driven push, so user list changes never reached the relays
    // ("Followed publicly (local)"). The push is a user-action consequence
    // and must always run; only the background FETCH machinery stays paused.
    const service = AutoSyncService.getInstance();
    service.pauseForFocusUi();
    seedFollowsSilently([follow(PK_OLD)]);

    bus.emit('follow:updated');
    await vi.advanceTimersByTimeAsync(2600);

    expect(publishedKinds(3)).toBe(1);
    expect(getListLastModified('follows')).toBe(NOW);

    // The pause still silences the background FETCH machinery: an explicit
    // sync schedule performs no relay fetch under v2.
    relay.kind3Events = [kind3Event(NOW, [PK_NEW])];
    service.scheduleSyncForList('follows');
    await runScheduledSync();
    expect(relay.fetchCount).toBe(0);
  });

  it('apply-emitted follow:updated during a running sync does not republish (loop safety)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 200);
    // Relay is newer → the sync applies the relay version. The apply mutates
    // local storage, whose adapter emits follow:updated synchronously while
    // isSyncing is held — that emission is loop-safety, not a user change,
    // and must not schedule a redundant push.
    relay.kind3Events = [kind3Event(NOW, [PK_NEW])];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();
    await vi.advanceTimersByTimeAsync(3000); // would fire any scheduled push

    expect(publishedKinds(3)).toBe(0);
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_NEW]);
  });

  it('a change during an in-flight pull is stamped and pushed instead of silently dropped', async () => {
    // The divergence killer (2026-12-10 audit): a change landing while a
    // pull held the list was dropped with no timestamp and no push — the
    // running compare then read the relay as "newer" and the next
    // applyOverwrite destroyed the local-only change. It must be stamped
    // immediately and pushed once the sync releases the list.
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 200);
    relay.kind3Events = [kind3Event(NOW, [PK_NEW])];
    relay.beforeListFetch = () => {
      bus.emit('follow:updated');
    };

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await runScheduledSync();
    await vi.advanceTimersByTimeAsync(3000); // the rescheduled push fires

    // The local state was never overwritten by the relay version, and the
    // change reached the relays (in-pull push + the rescheduled push).
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD]);
    expect(publishedKinds(3)).toBe(2);
    // Stamped at change time (now() ≥ the relay stamp) — the next pull
    // reads the local list as "newer or equal" and pushes instead of wiping.
    expect(getListLastModified('follows')).toBeGreaterThanOrEqual(NOW);
  });

  it('a push scheduled during an in-flight sync re-arms and fires after the sync releases the list', async () => {
    relay.fetchHoldMs = 6000;
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 200);
    relay.kind3Events = [kind3Event(NOW, [PK_NEW])];

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await vi.advanceTimersByTimeAsync(10_000); // sync starts, fetch held
    // Change mid-fetch → stamped + debounced push scheduled.
    seedFollowsSilently([follow(PK_OLD), follow(PK_EXTRA)]);
    bus.emit('follow:updated');
    await vi.advanceTimersByTimeAsync(2_500); // debounce fire → re-arm 1
    await vi.advanceTimersByTimeAsync(2_500); // re-arm 2
    await vi.advanceTimersByTimeAsync(1_000); // fetch completes → push branch
    await vi.advanceTimersByTimeAsync(2_500); // re-armed timer fires, free

    // The local-only change survived AND reached the relays (the in-pull
    // push carried it; the re-armed push re-confirmed the full state).
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD, PK_EXTRA]);
    expect(publishedKinds(3)).toBe(2);
    const last = relay.published.filter(p => p.kind === 3).at(-1)!;
    expect(last.tags).toContainEqual(['p', PK_EXTRA]);
  });

  it('the push re-arm is bounded: a sync that never ends stops the chain', async () => {
    // The hold outlasts the re-arm chain (11 × 2.5s) but is released right
    // after, so the in-flight sync still finishes and does not leak
    // isSyncing into later tests (logout clears timers, not the set).
    relay.fetchHoldMs = 40_000;
    seedFollowsSilently([follow(PK_OLD)]);

    AutoSyncService.getInstance().scheduleSyncForList('follows');
    await vi.advanceTimersByTimeAsync(10_000); // sync starts, fetch held
    bus.emit('follow:updated'); // stamped + scheduled while isSyncing held
    for (let i = 0; i < 11; i++) {
      await vi.advanceTimersByTimeAsync(2_500); // 10 re-arms + the give-up
    }
    expect(publishedKinds(3)).toBe(0);

    // Release the held fetch: the pull settles on the empty-relay safety
    // (nothing applied, nothing published) and releases the list.
    await vi.advanceTimersByTimeAsync(12_500);
    await vi.advanceTimersByTimeAsync(0);
    expect(publishedKinds(3)).toBe(0);
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD]);
  });
});

// ===========================================================================
// First publish of the lists (v2): a fresh account's locally applied list
// items (follow packs, automatic mutes, bookmarks, tribes) historically never
// reached the relays (pre-2026-12-06 the Focus UI paused the event-driven
// push, and the on-open sync never pushes onto an unproven empty relay
// answer). The one-shot first publish stays as belt-and-braces for changes
// that predate the login listeners.
// ===========================================================================

const RELAY_A = 'wss://a';
const RELAY_B = 'wss://b';

/** Two write relays, each answering on its own; `silent` relays never answer. */
function seedWriteRelayAnswers(
  options: { withKind3?: boolean; silent?: string[] } = {}
): void {
  relay.writeRelays = [RELAY_A, RELAY_B];
  relay.fetchAnswers = {
    [RELAY_A]: { events: [], timedOut: false },
    [RELAY_B]: options.withKind3
      ? { events: [kind3Event(NOW - 100, [PK_NEW])], timedOut: false }
      : { events: [], timedOut: false },
  };
  for (const url of options.silent ?? []) delete relay.fetchAnswers[url];
}

/** `count` write relays, each answering with an empty kind:3 result. */
function seedManyWriteRelays(count: number): string[] {
  const urls = Array.from({ length: count }, (_, i) => `wss://r${i}`);
  relay.writeRelays = urls;
  relay.fetchAnswers = Object.fromEntries(
    urls.map(url => [url, { events: [], timedOut: false }])
  );
  return urls;
}

describe('AutoSyncService first publish of the lists (v2, Easy Mode)', () => {
  it('no write relay holds a kind:3 + local public follows → the local list is published once', async () => {
    seedFollowsSilently([
      follow(PK_OLD),
      { ...follow(PK_NEW), isPrivate: true },
    ]);
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(publishedKinds(3)).toBe(1);
    const kind3 = relay.published.find(p => p.kind === 3)!;
    expect(kind3.tags).toContainEqual(['p', PK_OLD]);
    // Private follows never enter the public kind:3.
    expect(kind3.tags.some(tag => tag[1] === PK_NEW)).toBe(false);
    expect(relay.published.filter(p => p.kind === 30000)).toHaveLength(0);
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD, PK_NEW]);
  });

  it('after the first publish: a follow added later survives the next list sync and is pushed', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers();
    await AutoSyncService.getInstance().publishListIfAbsent('follows');
    // The relays now hold exactly the list that was published.
    relay.kind3Events = [kind3Event(NOW, [PK_OLD])];

    // A new follow — local only (the Focus UI has no event-driven push).
    seedFollowsSilently([follow(PK_OLD), follow(PK_NEW)]);
    // Opening the follows list pulls from the relays.
    AutoSyncService.getInstance().syncListOnOpen('follows');
    for (let i = 0; i < 10; i++) await Promise.resolve();

    // Not wiped by the "relay is newer" rule — pushed instead.
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD, PK_NEW]);
    expect(publishedKinds(3)).toBe(2);
    expect(relay.published.filter(p => p.kind === 3)[1]!.tags).toContainEqual([
      'p',
      PK_NEW,
    ]);
  });

  it('a write relay holds a kind:3 → nothing is published (an existing list is never replaced)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers({ withKind3: true });

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(publishedKinds(3)).toBe(0);
    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD]);
  });

  it('no write relay answers → nothing is published (a failed fetch is no proof)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers({ silent: [RELAY_A, RELAY_B] });

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(relay.fetchCount).toBe(2);
    expect(publishedKinds(3)).toBe(0);
  });

  it('one write relay stays silent, another answers empty → published (a dead relay must not block)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers({ silent: [RELAY_B] });

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(publishedKinds(3)).toBe(1);
  });

  it('at most 4 write relays are asked at a time, whatever the relay list size', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedManyWriteRelays(10);

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(relay.peakInFlight).toBe(4);
    expect(relay.fetchCount).toBe(10);
    expect(publishedKinds(3)).toBe(1);
  });

  it('a write relay holds a kind:3 → the relays behind it are not asked', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    const urls = seedManyWriteRelays(10);
    relay.fetchAnswers[urls[1]!] = {
      events: [kind3Event(NOW - 100, [PK_NEW])],
      timedOut: false,
    };

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(relay.fetchCount).toBe(4); // the first batch settles it
    expect(publishedKinds(3)).toBe(0);
  });

  it('focus change during the check → the interrupted round is discarded and asked again', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers();
    // The transport aborts in-flight fetches on a focus change and settles
    // them with whatever arrived — here: nothing, which looks like an
    // empty answer.
    relay.beforeFetch = () => {
      if (relay.fetchCount === 1) {
        bus.emit('focus:domain-focused' as never, { id: 'search' } as never);
      }
    };

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(relay.fetchCount).toBe(4); // 2 relays × 2 rounds
    expect(publishedKinds(3)).toBe(1);
  });

  it('a focus change in every round → no publish (bounded)', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers();
    relay.beforeFetch = () => {
      bus.emit('focus:domain-focused' as never, { id: 'search' } as never);
    };

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(relay.fetchCount).toBe(6); // 3 rounds
    expect(publishedKinds(3)).toBe(0);
  });

  it.each([
    [
      'only private follows',
      () => seedFollowsSilently([{ ...follow(PK_OLD), isPrivate: true }]),
    ],
    ['no follows', () => seedFollowsSilently([])],
  ])(
    '%s locally → no relay is asked, nothing published',
    async (_case, arrange) => {
      arrange();
      seedWriteRelayAnswers();

      await AutoSyncService.getInstance().publishListIfAbsent('follows');

      expect(relay.fetchCount).toBe(0);
      expect(publishedKinds(3)).toBe(0);
    }
  );

  it.each([
    ['manual mode', () => storage.set(StorageKeys.LIST_SYNC_MODE, 'manual')],
    ['bunker session', () => void (authState.isBunkerAuth = true)],
    ['offline', () => void (connectivityState.online = false)],
  ])('%s → no relay is asked, nothing published', async (_case, arrange) => {
    arrange();
    seedFollowsSilently([follow(PK_OLD)]);
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('follows');

    expect(relay.fetchCount).toBe(0);
    expect(publishedKinds(3)).toBe(0);
  });

  it('after a pull-driven push: a follow added later survives the next list sync', async () => {
    seedFollowsSilently([follow(PK_OLD)]);
    setListLastModified('follows', NOW - 100);
    relay.kind3Events = [kind3Event(NOW - 200, [PK_NEW])];

    // Relay is older → the on-open sync pushes local (the else branch).
    AutoSyncService.getInstance().syncListOnOpen('follows');
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(publishedKinds(3)).toBe(1);
    // The relays now hold exactly what was pushed (created_at: now()).
    relay.kind3Events = [kind3Event(NOW, [PK_OLD])];

    // A local-only follow AFTER the push — the next pull must not wipe it.
    seedFollowsSilently([follow(PK_OLD), follow(PK_NEW)]);
    AutoSyncService.getInstance().syncListOnOpen('follows');
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(getFollowItems().map(i => i.pubkey)).toEqual([PK_OLD, PK_NEW]);
    expect(publishedKinds(3)).toBe(2);
  });
});

describe('AutoSyncService first publish of mutes/tribes/bookmarks (v2, Easy Mode)', () => {
  const T_COORD = `30000:${TEST_PK}:A`;
  const BM_COORD = `30003:${TEST_PK}:A`;

  function deletionEvent(created_at: number, coord: string): NostrEvent {
    return {
      kind: 5,
      id: `del-${created_at}`,
      pubkey: TEST_PK,
      created_at,
      tags: [['a', coord]],
      content: '',
      sig: 'ff'.repeat(64),
    } as unknown as NostrEvent;
  }

  it('mutes: no write relay holds a kind:10000 + a local mute → published once', async () => {
    storage.set(StorageKeys.MUTES, [
      { type: 'user', id: PK_OLD, isPrivate: false, addedAt: NOW },
    ]);
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('mutes');

    expect(publishedKinds(10000)).toBe(1);
    expect(relay.published.find(p => p.kind === 10000)!.tags).toContainEqual([
      'p',
      PK_OLD,
    ]);
  });

  it('mutes: a write relay holds a kind:10000 → nothing is published', async () => {
    storage.set(StorageKeys.MUTES, [
      { type: 'user', id: PK_OLD, isPrivate: false, addedAt: NOW },
    ]);
    seedWriteRelayAnswers();
    relay.fetchAnswers[RELAY_A] = {
      events: [muteEvent(NOW - 100, [PK_NEW])],
      timedOut: false,
    };

    await AutoSyncService.getInstance().publishListIfAbsent('mutes');

    expect(publishedKinds(10000)).toBe(0);
  });

  it('mutes: no local mutes → no relay is asked', async () => {
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('mutes');

    expect(relay.fetchCount).toBe(0);
    expect(publishedKinds(10000)).toBe(0);
  });

  it('mutes: only private mutes → published (they travel encrypted in the content)', async () => {
    storage.set(StorageKeys.MUTES, [
      { type: 'user', id: PK_OLD, isPrivate: true, addedAt: NOW },
    ]);
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('mutes');

    expect(publishedKinds(10000)).toBe(1);
  });

  it('tribes: no write relay holds the list + a local folder with a member → published once', async () => {
    storage.set(StorageKeys.TRIBES, [
      { id: PK_OLD, pubkey: PK_OLD, addedAt: NOW },
    ]);
    storage.set(StorageKeys.TRIBE_FOLDERS, [
      { id: 'folder_A', name: 'A', createdAt: NOW * 1000 },
    ]);
    storage.set(StorageKeys.TRIBE_MEMBER_ASSIGNMENTS, [
      { memberId: PK_OLD, folderId: 'folder_A', order: 0 },
    ]);
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('tribes');

    expect(publishedKinds(30000)).toBeGreaterThanOrEqual(1);
  });

  it('tribes: a write relay holds only kind:5 deletions → nothing is published (unknown deletion state blocks)', async () => {
    storage.set(StorageKeys.TRIBES, [
      { id: PK_OLD, pubkey: PK_OLD, addedAt: NOW },
    ]);
    storage.set(StorageKeys.TRIBE_FOLDERS, [
      { id: 'folder_A', name: 'A', createdAt: NOW * 1000 },
    ]);
    seedWriteRelayAnswers();
    relay.fetchAnswers[RELAY_A] = {
      events: [deletionEvent(NOW - 100, T_COORD)],
      timedOut: false,
    };

    await AutoSyncService.getInstance().publishListIfAbsent('tribes');

    expect(publishedKinds(30000)).toBe(0);
  });

  it('tribes: nothing local → no relay is asked', async () => {
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('tribes');

    expect(relay.fetchCount).toBe(0);
    expect(publishedKinds(30000)).toBe(0);
  });

  it('bookmarks: no write relay holds the list + local folders → published once', async () => {
    seedBookmarkFolders();
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('bookmarks');

    expect(publishedKinds(30003)).toBeGreaterThanOrEqual(1);
  });

  it('bookmarks: a write relay holds only kind:5 deletions → nothing is published (unknown deletion state blocks)', async () => {
    seedBookmarkFolders();
    seedWriteRelayAnswers();
    relay.fetchAnswers[RELAY_A] = {
      events: [deletionEvent(NOW - 100, BM_COORD)],
      timedOut: false,
    };

    await AutoSyncService.getInstance().publishListIfAbsent('bookmarks');

    expect(publishedKinds(30003)).toBe(0);
  });

  it('bookmarks: nothing local → no relay is asked', async () => {
    seedWriteRelayAnswers();

    await AutoSyncService.getInstance().publishListIfAbsent('bookmarks');

    expect(relay.fetchCount).toBe(0);
    expect(publishedKinds(30003)).toBe(0);
  });
});
