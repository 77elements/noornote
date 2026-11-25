/**
 * Client-tag opt-in across the v1 → v2 switch (SENSITIVE flag, user
 * decision 2026-11-24): the persisted per-account decision must survive
 * the v2 boot untouched — OFF stays OFF (no tag on signed events), ON
 * stays ON (signing stamps "NoorNote2"). The addon migration
 * (migrateV1AddonsToHiddenStore) must never touch this key.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const palStore = vi.hoisted(() => new Map<string, unknown>());
const palMock = vi.hoisted(() => ({
  get: <T>(key: string, fallback: T) =>
    palStore.has(key) ? (palStore.get(key) as T) : fallback,
  set: (key: string, value: unknown) => {
    palStore.set(key, value);
  },
}));
vi.mock('../services/PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: { getInstance: () => palMock },
  StorageKeys: new Proxy({}, { get: (_t, prop: string) => `test:${prop}` }),
}));

// domainShutdown's import graph (addon indexes → note-taking →
// focusUiSetting → focusShell) must stay out — same edge-breaks as
// domainShutdown.test.ts.
vi.mock('../helpers/focusUiSetting', () => ({
  isFocusUiEnabled: () => false,
}));
vi.mock('../services/SystemLogger', () => ({
  SystemLogger: { getInstance: () => ({ info: () => {}, error: () => {} }) },
}));
const hiddenStore = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../shell/hiddenObjectsStore', () => ({
  loadHiddenObjectIds: () => [...hiddenStore.ids],
  saveHiddenObjectIds: (ids: readonly string[]) => {
    hiddenStore.ids = [...ids];
    return [...ids];
  },
  isDomainHidden: (id: string) => hiddenStore.ids.includes(id),
}));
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

import {
  isClientTagEnabled,
  setClientTagEnabled,
} from '../helpers/clientTagSetting';
import { migrateV1AddonsToHiddenStore } from './domainShutdown';
import { StorageKeys } from '../services/PerAccountLocalStorage';

describe('client tag opt-in across the v1 → v2 switch', () => {
  beforeEach(() => {
    palStore.clear();
    hiddenStore.ids = [];
    localStorage.clear();
  });

  it('default OFF: unset flag → no tag (strict opt-in)', () => {
    expect(isClientTagEnabled()).toBe(false);
  });

  it('v1 OFF survives the v2 boot: migration never flips it ON', () => {
    palStore.set(StorageKeys.CLIENT_TAG_ENABLED, false);

    migrateV1AddonsToHiddenStore();

    expect(isClientTagEnabled()).toBe(false);
    expect(palStore.get(StorageKeys.CLIENT_TAG_ENABLED as string)).toBe(false);
  });

  it('v1 ON survives the v2 boot: signing keeps stamping the tag (as NoorNote2)', () => {
    palStore.set(StorageKeys.CLIENT_TAG_ENABLED, true);

    migrateV1AddonsToHiddenStore();

    expect(isClientTagEnabled()).toBe(true);
  });

  it('the migration writes only the hidden set + its marker, never the tag key', () => {
    migrateV1AddonsToHiddenStore();

    expect(palStore.has(StorageKeys.CLIENT_TAG_ENABLED as string)).toBe(false);
  });

  it('legacy global value hands off to the active account once, then is removed', () => {
    localStorage.setItem('noornote_client_tag_enabled', 'true');

    expect(isClientTagEnabled()).toBe(true);
    expect(localStorage.getItem('noornote_client_tag_enabled')).toBeNull();

    // Handoff is one-shot: later runs read the per-account value only.
    setClientTagEnabled(false);
    localStorage.setItem('noornote_client_tag_enabled', 'true');
    expect(isClientTagEnabled()).toBe(false);
  });
});
