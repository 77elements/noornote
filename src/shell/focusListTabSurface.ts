/**
 * Focus surface factory: classic list-tab objects (v2).
 *
 * The bookmarks / follows / tribes / mutes surfaces are the same machine:
 * a classic list manager whose containerElement is the stage's column
 * slot — the manager scopes every internal query (classic tab container
 * lookups, folder grids, refreshes) to the slot. MainLayout's own manager
 * instance is untouched: the shell is a sibling of MainLayout.element, so
 * the classic instance's queries never see (or double-render) the surface
 * DOM, and no sync logic differs (docs/features/lists.md — zero changes
 * in src/lists sync behaviour).
 *
 * The content element mirrors the minimal classic tab DOM contract the
 * managers expect (`[data-tab-content="list-X"]` with
 * `tab-content--active`) — that is what their refresh*() and in-place
 * update paths target.
 *
 * Content stays CACHED across attach/detach (the manager instance is
 * preserved); view.destroy() tears the manager down and evicts the cache.
 */

import type { FocusDomainSurface } from './focusDomains';
import { createFocusViewHeader } from '../helpers/focusViewHeader';
import {
  registerListSyncTarget,
  unregisterListSyncTarget,
  type ListSyncListType,
  type ListSyncUiAction,
} from '../helpers/ListSyncMode';

/** Structural contract shared by the classic list managers. */
export interface FocusListTabManagerLike {
  renderListTab(container: HTMLElement): Promise<void> | void;
  /** ED-b list-sync bridge (see ListSyncMode.runListSyncAction). */
  handleSyncUiAction(action: ListSyncUiAction): void;
  /**
   * Progressive loaders that abort on detach (RAM principle) resume
   * here — called on every cached re-attach. Optional: only managers
   * with an auto-load implement it (follows).
   */
  resumeAutoLoad?(): void;
  destroy(): void;
}

type FocusListTabManagerCtor = new (
  container: HTMLElement
) => FocusListTabManagerLike;

export interface FocusListTabSurfaceConfig {
  /** Classic tab DOM contract id (`data-tab-content="…"`). */
  tabId: string;
  /**
   * Dynamic import → manager constructor, or null when the backing addon
   * is disabled (the empty state renders instead). The import stays in
   * the surface file — the factory never knows concrete list modules.
   */
  loadManager: () => Promise<FocusListTabManagerCtor | null>;
  /** Optional focus-view-header above the tab content (e.g. "Muted"). */
  headerTitle?: string;
  /** Focus object name for the header's .fv.fv--<object> hook. */
  headerObject?: string;
  /** Shown instead of the tab content when loadManager resolves null. */
  emptyState?: {
    /** Root class of the fallback content element. */
    className: string;
    /** Inner markup of the fallback root (paragraph(s), wrapper divs). */
    innerHTML: string;
  };
  /**
   * List type for the on-open pull (`AutoSyncService.syncListOnOpen`) —
   * the Focus UI pauses startup/periodic list sync, so the surface open
   * is the v1→v2 pull trigger. ALL FOUR list surfaces wire this: with
   * auto-triggers paused, a surface without it never pulls (bookmarks
   * shipped without one — 2026-11-30, see docs/features/lists.md).
   */
  syncListType?: 'follows' | 'mutes' | 'tribes' | 'bookmarks';
  /**
   * List identity for the ED-b list-sync panel — the surface registers
   * the mounted manager in the ListSyncMode bridge on attach and
   * unregisters on detach/destroy, so panel actions reach exactly the
   * handlers the former in-view sync section bound.
   */
  listType: ListSyncListType;
  /**
   * Selector of a manager-rendered control that rides the fv-header's
   * `__action` cell (portaled + observer-synced by the stage) — see
   * FocusDomainSurfaceView.headerLeadSelector.
   */
  headerLeadSelector?: string;
}

export const createListTabSurface = (
  config: FocusListTabSurfaceConfig
): Promise<FocusDomainSurface> => {
  let manager: FocusListTabManagerLike | null = null;
  let header: HTMLElement | null = null;
  let content: HTMLElement | null = null;

  const buildEmptyState = (): HTMLElement => {
    const el = document.createElement('div');
    el.className = config.emptyState!.className;
    el.innerHTML = config.emptyState!.innerHTML;
    return el;
  };

  const buildContent = (slot: HTMLElement): HTMLElement => {
    const el = document.createElement('div');
    el.className = 'tab-content tab-content--active';
    el.dataset.tabContent = config.tabId;
    slot.appendChild(el);
    return el;
  };

  return config.loadManager().then(Ctor => {
    const syncListType = config.syncListType;
    // ED-b list-sync bridge — the manager is reachable exactly while the
    // surface is on stage (attach registers, detach/destroy unregisters).
    const registerBridge = (): void => {
      if (manager) {
        registerListSyncTarget(config.listType, action =>
          manager?.handleSyncUiAction(action)
        );
      }
    };
    return {
      attach(slot: HTMLElement): void {
        // On-open pull — the v2 replacement for the paused startup/
        // periodic sync (no timer, no background machinery): fires on
        // EVERY attach, including cached re-attaches (re-open = re-pull).
        // Fire-and-forget: the apply emits the list's *:updated event and
        // the mounted manager refreshes in place.
        if (syncListType) {
          void import('../services/AutoSyncService').then(
            ({ AutoSyncService }) => {
              AutoSyncService.getInstance().syncListOnOpen(syncListType);
            }
          );
        }
        // Re-attach of the cached surface — hang the existing nodes back.
        if (header || content) {
          if (header) slot.appendChild(header);
          if (content) slot.appendChild(content);
          registerBridge();
          // A progressive auto-load that aborted on detach continues here.
          manager?.resumeAutoLoad?.();
          return;
        }
        if (!Ctor) {
          content = buildEmptyState();
          slot.appendChild(content);
          return;
        }
        if (config.headerTitle !== undefined) {
          header = config.headerObject
            ? createFocusViewHeader({
                title: config.headerTitle,
                object: config.headerObject,
              })
            : createFocusViewHeader({ title: config.headerTitle });
          slot.appendChild(header);
        }
        content = buildContent(slot);
        manager = new Ctor(slot);
        registerBridge();
        void manager.renderListTab(content);
      },
      detach() {
        // Content stays cached — the manager instance is preserved.
        unregisterListSyncTarget(config.listType);
        header?.remove();
        content?.remove();
      },
      view: {
        destroy(): void {
          unregisterListSyncTarget(config.listType);
          manager?.destroy();
          manager = null;
          header = null;
          content = null;
        },
        // The manager-rendered "+ New" dropdown rides the fv-header's
        // __action cell (selector-synced — see FocusDomainSurfaceView).
        ...(config.headerLeadSelector
          ? { headerLeadSelector: config.headerLeadSelector }
          : {}),
      },
    };
  });
};
