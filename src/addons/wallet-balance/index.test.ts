/**
 * Tests for the wallet-balance addon flag logic (src/addons/wallet-balance/index.ts).
 *
 * Covers the auto-enable decision input isWalletBalanceUndecided(): the
 * first successful NWC connect (NWCService.connect) enables the addon only
 * when the user never decided — per-account flag unset AND no legacy
 * fallback that already enables the widget. An explicit OFF stays off.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

// In-memory per-account storage: the real class needs a login. NO
// importOriginal: the real module pulls AuthService → migration chains
// (same pattern as domainShutdown.test.ts). StorageKeys as a name-echoing
// Proxy keeps every reference consistent without the real module's values.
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

vi.mock('../../services/PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: { getInstance: () => palMock },
  StorageKeys: storageKeysProxy,
}));

import {
  isWalletBalanceEnabled,
  isWalletBalanceUndecided,
  setWalletBalanceEnabled,
} from './index';

const LEGACY_KEY = 'noornote_wallet_balance_addon_enabled';

// node test environment — no window.localStorage: minimal in-memory shim
// for the legacy fallback reads/writes in index.ts.
const legacyStore = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) =>
    legacyStore.has(key) ? legacyStore.get(key)! : null,
  setItem: (key: string, value: string) => {
    legacyStore.set(key, value);
  },
  removeItem: (key: string) => {
    legacyStore.delete(key);
  },
});

describe('wallet-balance addon flag', () => {
  beforeEach(() => {
    palStore.clear();
    legacyStore.clear();
  });

  it('fresh install (nothing set) → undecided, disabled', () => {
    expect(isWalletBalanceUndecided()).toBe(true);
    expect(isWalletBalanceEnabled()).toBe(false);
  });

  it('legacy fallback true (per-account unset) → enabled, not undecided', () => {
    localStorage.setItem(LEGACY_KEY, 'true');
    expect(isWalletBalanceEnabled()).toBe(true);
    expect(isWalletBalanceUndecided()).toBe(false);
  });

  it('explicit OFF (per-account false) → not undecided, stays off', () => {
    setWalletBalanceEnabled(false);
    expect(isWalletBalanceUndecided()).toBe(false);
    expect(isWalletBalanceEnabled()).toBe(false);
  });

  it('explicit ON → not undecided, enabled', () => {
    setWalletBalanceEnabled(true);
    expect(isWalletBalanceUndecided()).toBe(false);
    expect(isWalletBalanceEnabled()).toBe(true);
  });
});
