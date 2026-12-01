import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';

const STORAGE_KEY = 'noornote_wallet_balance_addon_enabled';

export function isWalletBalanceEnabled(): boolean {
  const perAccount = PerAccountLocalStorage.getInstance().get<boolean | null>(
    StorageKeys.WALLET_BALANCE_ADDON_ENABLED,
    null
  );
  if (perAccount !== null) return perAccount;
  return localStorage.getItem(STORAGE_KEY) === 'true';
}

/**
 * True when the user never decided about this addon: no per-account flag
 * and no legacy fallback that already enables it. Fresh installs land
 * here — the first successful NWC connect auto-enables the addon (see
 * NWCService.connect) so the balance widget appears without a detour
 * through the addon settings. An explicit OFF is never overridden.
 */
export function isWalletBalanceUndecided(): boolean {
  const perAccount = PerAccountLocalStorage.getInstance().get<boolean | null>(
    StorageKeys.WALLET_BALANCE_ADDON_ENABLED,
    null
  );
  if (perAccount !== null) return false;
  return !isWalletBalanceEnabled();
}

export function setWalletBalanceEnabled(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.WALLET_BALANCE_ADDON_ENABLED,
    enabled
  );
  localStorage.setItem(STORAGE_KEY, 'false');
}
