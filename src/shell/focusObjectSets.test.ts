/**
 * Custom object sets (v2 workspaces) — pure-logic regression tests for
 * the user-saved workspace bundles: save (cap 3, trims to 10 chars),
 * rename, delete, and the matching of a hidden state back to a set id
 * (predefined first, then custom). See focusObjectSets.ts.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/DiagnosticLogger', () => ({ diagLog: vi.fn() }));

vi.mock('../i18n', () => ({ _: (s: string) => s }));

// The classic chain-break mocks (same as domainShutdown.test.ts — the
// focusDomains import graph pulls classic components → src/lists).
vi.mock('../services/SystemLogger', () => ({
  SystemLogger: { getInstance: () => ({ info: () => {}, error: () => {} }) },
}));
vi.mock('../helpers/focusUiSetting', () => ({
  isFocusUiEnabled: () => false,
}));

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

// The "current hidden state" the save captures — controlled, like the
// domainShutdown test's hidden store.
const hiddenStore = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('./hiddenObjectsStore', () => ({
  loadHiddenObjectIds: () => [...hiddenStore.ids],
  saveHiddenObjectIds: (ids: readonly string[]) => {
    hiddenStore.ids = [...ids];
    return [...ids];
  },
}));

import {
  FOCUS_OBJECT_SETS,
  MAX_CUSTOM_OBJECT_SETS,
  deleteCustomObjectSet,
  hiddenIdsForSet,
  loadCustomObjectSets,
  matchingObjectSetId,
  renameCustomObjectSet,
  saveCustomObjectSet,
} from './focusObjectSets';

describe('custom object sets', () => {
  beforeEach(() => {
    palStore.clear();
    hiddenStore.ids = [];
  });

  it('save captures the current hidden state, trimmed to 10 chars', () => {
    hiddenStore.ids = ['articles', 'media'];
    const set = saveCustomObjectSet('  meine Arbeit ');
    expect(set).not.toBeNull();
    expect(set!.name).toBe('meine Arbe');
    expect(set!.hidden).toEqual(['articles', 'media']);
    expect(loadCustomObjectSets()).toHaveLength(1);
  });

  it('save refuses to exceed the 3-slot cap (returns null, nothing stored)', () => {
    for (let i = 0; i < MAX_CUSTOM_OBJECT_SETS; i++) {
      hiddenStore.ids = [i % 2 === 0 ? 'articles' : 'media', 'tribes'];
      expect(saveCustomObjectSet(`set-${i}`)).not.toBeNull();
    }
    hiddenStore.ids = ['muted'];
    expect(saveCustomObjectSet('set-3')).toBeNull();
    expect(loadCustomObjectSets()).toHaveLength(MAX_CUSTOM_OBJECT_SETS);
  });

  it('matching: a custom set is found by its exact hidden state; unknown states → null', () => {
    hiddenStore.ids = ['articles', 'media', 'tribes'];
    const set = saveCustomObjectSet('read');
    expect(matchingObjectSetId(loadCustomObjectSets()[0]!.hidden)).toBe(
      set!.id
    );
    // An unmodified state matching no set at all → null (Custom state).
    expect(matchingObjectSetId(['articles'])).toBeNull();
  });

  it('matching: a state that exactly equals a PREDEFINED set resolves to the predefined id', () => {
    const predefined = FOCUS_OBJECT_SETS.find(s => s.id === 'social-minimal')!;
    expect(matchingObjectSetId(hiddenIdsForSet(predefined))).toBe(
      'social-minimal'
    );
    // ...and the full-everything state matches the "Everything" set.
    expect(
      matchingObjectSetId(
        hiddenIdsForSet(FOCUS_OBJECT_SETS.find(s => s.id === 'everything')!)
      )
    ).toBe('everything');
  });

  it('rename changes the label (10-char cap), delete removes the set', () => {
    hiddenStore.ids = ['articles'];
    const set = saveCustomObjectSet('first');
    expect(set).not.toBeNull();

    renameCustomObjectSet(set!.id, 'second');
    expect(loadCustomObjectSets()[0]!.name).toBe('second');

    // An empty rename is a no-op (keeps the old name).
    renameCustomObjectSet(set!.id, '   ');
    expect(loadCustomObjectSets()[0]!.name).toBe('second');

    deleteCustomObjectSet(set!.id);
    expect(loadCustomObjectSets()).toHaveLength(0);
    expect(loadCustomObjectSets()).toEqual([]);
  });

  it('stale/invalid persisted entries are dropped on load (sanitized)', () => {
    palStore.set('test:FOCUS_UI_CUSTOM_SETS', [
      { id: 'custom-a', name: 'ok', hidden: ['media', 'bogus-id', 42] },
      { id: 'custom-b', hidden: ['media'] }, // no name
      'garbage',
      { id: 'custom-c', name: 'no-hidden' },
    ]);
    const sets = loadCustomObjectSets();
    expect(sets).toHaveLength(1);
    expect(sets[0]!.id).toBe('custom-a');
    expect(sets[0]!.hidden).toEqual(['media']);
  });
});
