/**
 * Regression test (2026-11-30): the bookmarks surface shipped WITHOUT the
 * on-open pull (`syncListType`). With the Focus UI pausing startup/periodic
 * list sync, opening the object was the ONLY pull trigger for follows/
 * mutes/tribes — bookmarks never pulled, so a fresh/remote-only bookmark
 * set stayed empty until a manual sync button. The fix wires
 * `syncListType: 'bookmarks'`; these tests pin the shared contract:
 * the pull fires on EVERY attach (re-open = re-pull).
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { syncListOnOpen } = vi.hoisted(() => ({ syncListOnOpen: vi.fn() }));

vi.mock('../services/AutoSyncService', () => ({
  AutoSyncService: {
    getInstance: () => ({ syncListOnOpen }),
  },
}));
// Keep the heavy lists module out of the test (DOM/IndexedDB side effects).
vi.mock('../lists/bookmarks', () => ({
  BookmarkManager: class {},
}));

import { bookmarksSurface } from './focusBookmarksSurface';

const flushImport = (): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, 0));

describe('bookmarksSurface on-open pull (v2 sync trigger)', () => {
  beforeEach(() => {
    syncListOnOpen.mockClear();
  });

  it('fires syncListOnOpen("bookmarks") on attach', async () => {
    const surface = await bookmarksSurface();
    surface.attach(document.createElement('div'));
    await flushImport();
    expect(syncListOnOpen).toHaveBeenCalledTimes(1);
    expect(syncListOnOpen).toHaveBeenCalledWith('bookmarks');
  });

  it('fires again on re-attach (cached re-open = re-pull)', async () => {
    const surface = await bookmarksSurface();
    const slot = document.createElement('div');
    surface.attach(slot);
    await flushImport();
    surface.attach(slot);
    await flushImport();
    expect(syncListOnOpen).toHaveBeenCalledTimes(2);
  });
});
