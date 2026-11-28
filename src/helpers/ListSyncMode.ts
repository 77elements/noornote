/**
 * ListSyncMode
 * List sync mode (Easy/Manual) + the ED-b sync settings section markup.
 *
 * @purpose Centralized sync-mode state and the object-settings section
 * @used-by FocusListSyncSettings (focusSettings), the 4 list managers
 */

import { TypedEventBus } from '../core/TypedEventBus';
import { _ } from '../i18n';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';

export type ListSyncMode = 'manual' | 'easy';

const MODE_CHANGED_EVENT = 'list-sync-mode:changed';

/**
 * Get current sync mode
 */
export function getListSyncMode(): ListSyncMode {
  const stored = PerAccountLocalStorage.getInstance().get<string>(
    StorageKeys.LIST_SYNC_MODE,
    'easy'
  );
  if (stored === 'manual') return 'manual';
  return 'easy';
}

/**
 * Set sync mode and emit change event
 */
export function setListSyncMode(mode: ListSyncMode): void {
  const previousMode = getListSyncMode();
  PerAccountLocalStorage.getInstance().set(StorageKeys.LIST_SYNC_MODE, mode);

  if (previousMode !== mode) {
    TypedEventBus.getInstance().emit(MODE_CHANGED_EVENT, { mode });
  }
}

/**
 * Check if Easy Mode is enabled
 */
export function isEasyMode(): boolean {
  return getListSyncMode() === 'easy';
}

/**
 * Switch sync mode and show toast notification
 * @returns The new mode
 */
export function switchSyncMode(): ListSyncMode {
  const currentMode = getListSyncMode();
  const newMode = currentMode === 'easy' ? 'manual' : 'easy';
  setListSyncMode(newMode);
  return newMode;
}

/**
 * Bind all sync action buttons in a container to their respective
 * handlers. The mode switch itself is mounted by the ED-b panel
 * (focusSettings) — the markup only carries its control container.
 */
export function bindListSyncButtons(
  container: HTMLElement,
  handlers: {
    onSyncFromRelays: () => void;
    onSyncToRelays: () => void;
    onSaveToFile: () => void;
    onRestoreFromFile: () => void;
  }
): void {
  const bind = (cls: string, handler: () => void) => {
    container
      .querySelectorAll(`.${cls}`)
      .forEach(btn => btn.addEventListener('click', handler));
  };
  bind('sync-from-relays-btn', handlers.onSyncFromRelays);
  bind('sync-to-relays-btn', handlers.onSyncToRelays);
  bind('save-to-file-btn', handlers.onSaveToFile);
  bind('restore-from-file-btn', handlers.onRestoreFromFile);
}

/**
 * Render the list-sync settings section (ED-b object settings), same
 * `section.section .setting` markup as the other settings panels.
 *
 * One .setting row: the manual-mode switch (OFF = Easy Mode, the
 * default) + mode description; below it the action rows, right-aligned
 * (.l-row--right): Easy Mode = the manual backup button, Manual Mode =
 * the four sync buttons.
 */
export function renderListSyncButtons(): string {
  const manual = getListSyncMode() === 'manual';

  const desc = manual
    ? _(
        'This list is stored in 3 places: on your hard drive - in the NoorNote app - on the relays. Use these buttons to control how the list stays synced across those three.'
      )
    : _(
        'Easy Mode active: Changes are automatically synced to and from relays. Switch to manual mode to control sync actions.'
      );

  const actions: Array<{ cls: string; label: string }> = manual
    ? [
        { cls: 'sync-from-relays-btn', label: _('Sync from Relays') },
        { cls: 'sync-to-relays-btn', label: _('Sync to Relays') },
        { cls: 'save-to-file-btn', label: _('Save to File') },
        { cls: 'restore-from-file-btn', label: _('Restore from File') },
      ]
    : [{ cls: 'save-to-file-btn', label: _('Backup list to file') }];

  return `
    <section class="section">
      <div class="setting">
        <span class="setting__label">${_('Switch to manual mode')}</span>
        <div class="setting__control" data-list-sync-mode-toggle></div>
        <p class="setting__desc">${desc}</p>
      </div>
      ${actions
        .map(
          action => `
      <div class="l-row--right">
        <button class="btn-v2 btn-v2--outline ${action.cls}">${action.label}</button>
      </div>
      `
        )
        .join('')}
    </section>
  `;
}

/** Sync actions an open list can run on behalf of its ED-b sync panel. */
export type ListSyncUiAction =
  | 'sync-from-relays'
  | 'sync-to-relays'
  | 'save-to-file'
  | 'restore-from-file';

export type ListSyncListType = 'follows' | 'bookmarks' | 'mutes' | 'tribes';

type ListSyncTarget = (action: ListSyncUiAction) => void | Promise<void>;

/**
 * Registry of the currently mounted list managers. The ED-b list-sync panel
 * (focusSettings) triggers actions through here; the surface factory
 * (focusListTabSurface) registers the manager on attach and unregisters on
 * detach/destroy, so a target exists exactly while its list view is on
 * stage. Same handlers the former in-view sync section used.
 */
const listSyncTargets = new Map<ListSyncListType, ListSyncTarget>();

export function registerListSyncTarget(
  listType: ListSyncListType,
  run: ListSyncTarget
): void {
  listSyncTargets.set(listType, run);
}

export function unregisterListSyncTarget(listType: ListSyncListType): void {
  listSyncTargets.delete(listType);
}

export function runListSyncAction(
  listType: ListSyncListType,
  action: ListSyncUiAction
): void {
  const run = listSyncTargets.get(listType);
  if (!run) {
    // Panel without a mounted list cannot happen on stage — debug only.
    console.debug('ListSyncMode: no mounted list for', listType);
    return;
  }
  void run(action);
}
