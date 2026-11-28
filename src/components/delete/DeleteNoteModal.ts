/**
 * DeleteNoteModal - Delete Note UI Component
 * Modal for deleting notes (NIP-09)
 * Uses ModalService for modal infrastructure
 */

import { ModalService } from '../../services/ModalService';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import type { PostsModuleApi } from '../../modules/posts/contracts';
import { ToastService } from '../../services/ToastService';
import { TypedEventBus } from '../../core/TypedEventBus';
import { _ } from '../../i18n';

export interface DeleteNoteModalOptions {
  /** Event ID to delete */
  eventId: string;
}

export class DeleteNoteModal {
  private static instance: DeleteNoteModal | null = null;
  private modalService: ModalService;
  private postsApi = new LazyModuleApi<PostsModuleApi>('posts');
  private currentOptions: DeleteNoteModalOptions | null = null;

  private constructor() {
    this.modalService = ModalService.getInstance();
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): DeleteNoteModal {
    if (!DeleteNoteModal.instance) {
      DeleteNoteModal.instance = new DeleteNoteModal();
    }
    return DeleteNoteModal.instance;
  }

  /**
   * Show delete modal
   */
  public show(options: DeleteNoteModalOptions): void {
    this.currentOptions = options;
    const content = this.renderContent();

    this.modalService.show({
      title: _('Delete Note'),
      content,
      width: '500px',
      // Size to the content — the ModalService 50% viewport default
      // clamps this small confirm into a scrolling box.
      height: 'auto',
      showCloseButton: true,
      closeOnOverlay: true,
      closeOnEsc: true,
    });

    setTimeout(() => {
      this.setupEventHandlers();
    }, 0);
  }

  /**
   * Render modal content
   */
  private renderContent(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'delete-note-modal';

    container.innerHTML = `
      <div class="delete-note-modal__content">
        <p class="delete-note-modal__warning">
          This will send a deletion request to relays.
        </p>
        <p class="delete-note-modal__disclaimer">
          Note: Deletion is not guaranteed - relays may choose to ignore deletion requests.
        </p>
      </div>

      <div class="delete-note-modal__actions">
        <button class="btn-v2 btn-v2--outline modal-cancel-btn" data-action="cancel">
          Cancel
        </button>
        <button class="btn-v2 btn-v2--filled btn-v2--danger modal-confirm-btn" data-action="delete">
          Delete Note
        </button>
      </div>
    `;

    return container;
  }

  /**
   * Setup event handlers
   */
  private setupEventHandlers(): void {
    const modal = document.querySelector('.delete-note-modal');
    if (!modal) return;

    // Cancel button
    const cancelBtn = modal.querySelector('[data-action="cancel"]');
    cancelBtn?.addEventListener('click', () => {
      this.modalService.hide();
    });

    // Delete button
    const deleteBtn = modal.querySelector('[data-action="delete"]');
    deleteBtn?.addEventListener('click', async () => {
      await this.handleDelete();
    });
  }

  /**
   * Handle deletion. The publish fans out to many relays and can take
   * seconds — the modal closes INSTANTLY and the toast confirms the
   * kick-off (nothing feels frozen); the detached result only toasts
   * errors and removes the note from the timeline on success.
   */
  private async handleDelete(): Promise<void> {
    if (!this.currentOptions) return;
    const eventId = this.currentOptions.eventId;
    this.currentOptions = null;

    // Instant feedback first — the slow part runs detached below.
    this.modalService.hide();
    ToastService.show(_('Deletion request is being sent'), 'info');

    void (async () => {
      try {
        const success = await (this.postsApi.get()?.deleteEvent(eventId) ??
          Promise.resolve(false));

        if (success) {
          // Notify UI to remove note from timeline.
          TypedEventBus.getInstance().emit('note:deleted', { eventId });
        } else {
          ToastService.show(_('Failed to send deletion request'), 'error');
        }
      } catch (error) {
        console.error('Failed to delete note:', error);
        ToastService.show(
          _('An error occurred while deleting the note'),
          'error'
        );
      }
    })();
  }
}
