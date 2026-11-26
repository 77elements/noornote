/**
 * FolderCard
 * Renders a folder (bookmark category/set) as a draggable card
 *
 * @purpose Display folder with name, item count, and drop target for bookmarks
 * @used-by BookmarkSecondaryManager
 */

import { ICON_TRASH_14 } from '../../helpers/svgIcons';
import { escapeHtml } from '../../helpers/escapeHtml';
import { _, tn } from '../../i18n';

export interface FolderData {
  id: string; // d-tag identifier
  name: string; // title tag or d-tag
  itemCount: number; // Number of bookmarks in folder
  isMounted?: boolean; // Mounted on PV inline (Profile-checkbox)
}

export interface FolderCardOptions {
  onClick: (folderId: string) => void;
  onEdit?: (folderId: string) => void;
  onDelete: (folderId: string) => Promise<void>;
  onDrop: (bookmarkId: string, folderId: string) => Promise<void>;
  onDragStart?: (folderId: string, element: HTMLElement) => void;
  onDragEnd?: () => void;
  onMountToggle?: (folderId: string, folderName: string) => void;
  showMountCheckbox?: boolean; // Profile-checkbox (PV inline mount)
}

export class FolderCard {
  private data: FolderData;
  private options: FolderCardOptions;
  private element: HTMLElement | null = null;

  constructor(data: FolderData, options: FolderCardOptions) {
    this.data = data;
    this.options = options;
  }

  public render(): HTMLElement {
    const { id, name, itemCount, isMounted } = this.data;
    const showMount =
      this.options.showMountCheckbox && this.options.onMountToggle;

    const card = document.createElement('div');
    card.className = 'nn-card';
    card.dataset.folder = '';
    card.dataset.folderId = id;
    card.draggable = true;

    card.innerHTML = `
      <div class="actions">
        <button class="edit" aria-label="${_('Rename folder')}" title="${_('Rename folder')}">
          <svg width="14" height="14"><use href="#icon-pencil-16"/></svg>
        </button>
        <button class="delete" aria-label="${_('Delete folder')}" title="${_('Delete folder (items move to root)')}">
          ${ICON_TRASH_14}
        </button>
      </div>
      <div class="nn-card__content">
        <div class="icon">
          <svg width="24" height="24"><use href="#icon-folder-24"/></svg>
        </div>
        <h3>${escapeHtml(name)}</h3>
        <div class="count">${tn('%s item', '%s items', itemCount)}</div>
      </div>
      ${
        showMount
          ? `
        <div class="mounts">
          <label class="mount nn-checkbox nn-checkbox--plain" data-mount="profile" title="${_('Show this folder inline on your Profile View')}">
            <span>${_('Profile')}</span>
            <input type="checkbox" ${isMounted ? 'checked' : ''} />
          </label>
        </div>
      `
          : ''
      }
    `;

    this.bindEvents(card);
    this.element = card;
    return card;
  }

  private bindEvents(card: HTMLElement): void {
    const { id, name } = this.data;

    // Click on folder (except actions and mount checkboxes) opens it
    card.addEventListener('click', e => {
      const target = e.target as HTMLElement;
      if (target.closest('.actions')) return;
      if (target.closest('.mount')) return;
      if (target.closest('.mounts')) return;
      this.options.onClick(id);
    });

    // Edit button
    const editBtn = card.querySelector('button.edit');
    editBtn?.addEventListener('click', e => {
      e.stopPropagation();
      this.options.onEdit?.(id);
    });

    // Delete button
    const deleteBtn = card.querySelector('button.delete');
    deleteBtn?.addEventListener('click', async e => {
      e.stopPropagation();
      await this.options.onDelete(id);
      card.remove();
    });

    // Profile mount checkbox
    const profileLabel = card.querySelector(
      '.mount[data-mount="profile"]'
    ) as HTMLElement | null;
    const profileCheckbox = profileLabel?.querySelector(
      'input'
    ) as HTMLInputElement | null;
    if (profileCheckbox && this.options.onMountToggle) {
      profileCheckbox.addEventListener('change', e => {
        e.stopPropagation();
        this.options.onMountToggle!(id, name);
      });
      profileLabel?.addEventListener('click', e => {
        e.stopPropagation();
      });
    }

    // Drag & Drop - as draggable
    card.addEventListener('dragstart', e => {
      card.classList.add('dragging');
      e.dataTransfer?.setData('text/plain', id);
      e.dataTransfer?.setData('application/x-folder-id', id);
      this.options.onDragStart?.(id, card);
    });

    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      this.options.onDragEnd?.();
    });

    // Drag & Drop - as drop target
    card.addEventListener('dragover', e => {
      e.preventDefault();
      // Only accept bookmark drops, not folder drops
      if (e.dataTransfer?.types.includes('application/x-bookmark-id')) {
        card.classList.add('drag-over');
      }
    });

    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over');
    });

    card.addEventListener('drop', async e => {
      e.preventDefault();
      card.classList.remove('drag-over');

      const bookmarkId = e.dataTransfer?.getData('application/x-bookmark-id');
      if (bookmarkId) {
        await this.options.onDrop(bookmarkId, id);
      }
    });
  }

  public getElement(): HTMLElement | null {
    return this.element;
  }

  public getFolderId(): string {
    return this.data.id;
  }

  public updateCount(count: number): void {
    this.data.itemCount = count;
    const countEl = this.element?.querySelector('.count');
    if (countEl) {
      countEl.textContent = tn('%s item', '%s items', count);
    }
  }

  public updateMountStatus(isMounted: boolean): void {
    this.data.isMounted = isMounted;
    const checkbox = this.element?.querySelector(
      '.mount[data-mount="profile"] input'
    ) as HTMLInputElement;
    if (checkbox) {
      checkbox.checked = isMounted;
    }
  }
}
