/**
 * Trending addon — flag accessors (btc-price pattern).
 *
 * The addon has NO user-facing enable switch: the object lives by SV
 * visibility (hide = off), the sidebar widget follows its own switch in
 * the object view (trending:widget-toggle). The enabled flag below is
 * the domain-shutdown seam (hide/unhide writes it) — it gates the
 * RUNTIME, not the widget slot.
 */

import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';

const STORAGE_KEY = 'noornote_trending_enabled';

export function isTrendingEnabled(): boolean {
  const perAccount = PerAccountLocalStorage.getInstance().get<boolean | null>(
    StorageKeys.TRENDING_ENABLED,
    null
  );
  if (perAccount !== null) return perAccount;
  return localStorage.getItem(STORAGE_KEY) === 'true';
}

export function setTrendingEnabled(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.TRENDING_ENABLED,
    enabled
  );
  localStorage.setItem(STORAGE_KEY, 'false');
}

/** Show the Top-10 trending widget in the FV sidebar (switch in the object view). */
export function isTrendingSidebarWidget(): boolean {
  return PerAccountLocalStorage.getInstance().get<boolean>(
    StorageKeys.TRENDING_SIDEBAR_WIDGET,
    false
  );
}

export function setTrendingSidebarWidget(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.TRENDING_SIDEBAR_WIDGET,
    enabled
  );
}

/**
 * The "GM" filter (user feature): drop bare "GM"/"Good morning" trenders
 * from the fused list. Persists per account; the view reads it live at
 * render time (toggling needs no refetch — the fused result in the
 * orchestrator TTL cache is untouched). The object view and the widget
 * filter SEPARATELY (user decision): one flag each.
 */
export function isTrendingGmFilter(): boolean {
  return PerAccountLocalStorage.getInstance().get<boolean>(
    StorageKeys.TRENDING_GM_FILTER,
    false
  );
}

export function setTrendingGmFilter(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.TRENDING_GM_FILTER,
    enabled
  );
}

/** The widget's own "No GMs" switch — independent of the object view's. */
export function isTrendingGmWidgetFilter(): boolean {
  return PerAccountLocalStorage.getInstance().get<boolean>(
    StorageKeys.TRENDING_GM_WIDGET_FILTER,
    false
  );
}

export function setTrendingGmWidgetFilter(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.TRENDING_GM_WIDGET_FILTER,
    enabled
  );
}
