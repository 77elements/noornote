/**
 * NewMessageView Component
 * Full-page DM composer at /messages/new-message — the flat replacement
 * for the DMComposeModal in the v2 Focus UI (same elements, same
 * arrangement: recipient search, message textarea, cancel/send actions).
 * The textarea takes the remaining column height; the action row rests
 * on the bottom edge (NewNoteView's layout model).
 *
 * On send success / cancel the view reports back via the onClose
 * callback (wired by the messages surface to the surface's back action).
 */

import { View } from './View';
import { _ } from '../../i18n';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { DMsModuleApi } from '../../modules/dms/contracts';
import { ToastService } from '../../services/ToastService';
import { AuthGuard } from '../../services/AuthGuard';
import { UserSearchInput } from '../user-search/UserSearchInput';

/** Scope root for all queries (unique per view instance). */
const SCOPE = '.new-message-view';

export interface NewMessageViewOptions {
  /** Called after a successful send or a cancel — returns to the DM list. */
  onClose?: () => void;
}

export class NewMessageView extends View {
  private container: HTMLElement;
  private readonly onClose: () => void;

  /** Lazy getter (never cached in the constructor — ModuleLoader timing guard). */
  private _dmsApi?: DMsModuleApi | null;
  private get dmsApi(): DMsModuleApi | null {
    return (this._dmsApi ??=
      ModuleLoader.getInstance().getApi<DMsModuleApi>('dms'));
  }
  private userSearchInput: UserSearchInput | null = null;
  private isSending: boolean = false;

  constructor(options?: NewMessageViewOptions) {
    super();
    this.onClose = options?.onClose ?? (() => {});

    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--new-message';

    this.render();
    // Focus the recipient search after mount (the element enters the
    // column only after the constructor returns).
    setTimeout(() => this.userSearchInput?.focus(), 0);
  }

  getElement(): HTMLElement {
    return this.container;
  }

  destroy(): void {
    this.userSearchInput?.destroy();
    this.userSearchInput = null;
  }

  private render(): void {
    this.container.innerHTML = `
      <div class="new-message-view">
        <h1 class="new-message-view__title">${_('New Message')}</h1>
        <div class="new-message-view__field">
          <label class="new-message-view__label">${_('To')}</label>
          <div class="new-message-view__recipient" data-recipient-mount></div>
        </div>
        <textarea
          class="textarea new-message-view__textarea"
          data-textarea
          placeholder="${_('Write your message...')}"
        ></textarea>
        <div class="new-message-view__actions">
          <button type="button" class="btn-v2 btn-v2--outline" data-action="cancel">${_('Cancel')}</button>
          <button type="button" class="btn-v2 btn-v2--filled" data-action="send" disabled>
            <span class="btn__text">${_('Send')}</span>
            <span class="btn__loading pulsate"><svg aria-hidden="true"><use href="#icon-spinner"/></svg>${_('Sending...')}</span>
          </button>
        </div>
      </div>
    `;

    this.userSearchInput = new UserSearchInput({
      placeholder: _('Search by name or paste npub...'),
      onUserSelected: () => {
        // Focus the textarea when a recipient is picked.
        this.textarea()?.focus();
      },
    });
    this.container
      .querySelector('[data-recipient-mount]')
      ?.appendChild(this.userSearchInput.getElement());

    this.setupEventHandlers();
  }

  private textarea(): HTMLTextAreaElement | null {
    return this.container.querySelector(
      `${SCOPE} [data-textarea]`
    ) as HTMLTextAreaElement | null;
  }

  private sendButton(): HTMLButtonElement | null {
    return this.container.querySelector(
      `${SCOPE} [data-action="send"]`
    ) as HTMLButtonElement | null;
  }

  private setupEventHandlers(): void {
    const textarea = this.textarea();
    const sendBtn = this.sendButton();

    this.container
      .querySelector('[data-action="cancel"]')
      ?.addEventListener('click', () => this.onClose());

    sendBtn?.addEventListener('click', () => void this.handleSend());

    // Enable/disable send based on input.
    textarea?.addEventListener('input', () => this.updateSendButtonState());

    // Also update when the recipient is picked/cleared.
    if (this.userSearchInput) {
      const originalOnSelected = this.userSearchInput['options'].onUserSelected;
      this.userSearchInput['options'].onUserSelected = (pubkey, profile) => {
        originalOnSelected?.(pubkey, profile);
        this.updateSendButtonState();
      };
      this.userSearchInput['options'].onSelectionCleared = () => {
        this.updateSendButtonState();
      };
    }

    // Ctrl/Cmd + Enter to send.
    textarea?.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!sendBtn?.disabled) void this.handleSend();
      }
    });
  }

  private updateSendButtonState(): void {
    const btn = this.sendButton();
    if (!btn) return;
    const hasRecipient = !!this.userSearchInput?.getSelectedPubkey();
    const hasMessage = (this.textarea()?.value.trim().length ?? 0) > 0;
    btn.disabled = !hasRecipient || !hasMessage || this.isSending;
  }

  private async handleSend(): Promise<void> {
    const recipientPubkey = this.userSearchInput?.getSelectedPubkey();
    const content = this.textarea()?.value.trim() ?? '';

    if (!recipientPubkey || !content || this.isSending) return;
    if (!AuthGuard.requireAuth('send direct message')) return;

    const sendBtn = this.sendButton();
    this.isSending = true;
    this.setLoadingState(sendBtn, true);

    try {
      const success =
        (await this.dmsApi?.sendMessage(recipientPubkey, content)) ?? false;

      if (success) {
        ToastService.show(_('Message sent'), 'success');
        this.onClose();
      } else {
        this.sendFailure(_('Failed to send message'));
      }
    } catch (error) {
      this.sendFailure(_('Failed to send message'), error);
    }
  }

  /** Restore the composer after a failed send. */
  private sendFailure(message: string, error?: unknown): void {
    if (error) console.debug('NewMessageView send failed:', error);
    ToastService.show(message, 'error');
    this.isSending = false;
    this.setLoadingState(this.sendButton(), false);
  }

  private setLoadingState(
    btn: HTMLButtonElement | null,
    loading: boolean
  ): void {
    if (!btn) return;
    // The .btn-v2--processing class owns the text↔loading swap (SCSS);
    // disabled stays the caller's double-tap guard.
    btn.classList.toggle('btn-v2--processing', loading);
    btn.disabled = loading;
  }
}
