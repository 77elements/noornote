/**
 * UnlockNoorSignerModal
 * Modal for entering password when trust session has expired (silent mode)
 */

import { errMessage } from '../../helpers/errorMessage';
import { wireNoorSignerPasswordModal } from './noorSignerPasswordModalShared';
import { ModalService } from '../../services/ModalService';
import { _ } from '../../i18n';
import { KeySignerClient } from '../../services/KeySignerClient';

export interface UnlockNoorSignerModalOptions {
  onSuccess: () => void;
  onCancel?: () => void;
}

export class UnlockNoorSignerModal {
  private modalService: ModalService;
  private keySignerClient: KeySignerClient;
  private options: UnlockNoorSignerModalOptions;

  constructor(options: UnlockNoorSignerModalOptions) {
    this.modalService = ModalService.getInstance();
    this.keySignerClient = KeySignerClient.getInstance();
    this.options = options;
  }

  public show(): void {
    const content = this.renderContent();

    this.modalService.show({
      title: _('Unlock NoorSigner'),
      content,
      width: '400px',
      showCloseButton: true,
      closeOnOverlay: false,
      closeOnEsc: true,
    });

    setTimeout(() => {
      this.setupEventHandlers();
      const input = document.getElementById(
        'unlock-ns-password-input'
      ) as HTMLInputElement;
      input?.focus();
    }, 0);
  }

  private renderContent(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'keysigner-password-modal';

    container.innerHTML = `
      <div class="keysigner-password-modal__content">
        <p class="keysigner-password-modal__account">
          ${_('Your 24-hour trust session has expired. Enter your password to continue.')}
        </p>
        <input
          type="password"
          id="unlock-ns-password-input"
          class="input"
          placeholder="${_('Enter NoorSigner password...')}"
          autocomplete="off"
        />
        <p class="keysigner-password-modal__error" id="unlock-ns-password-error" style="display: none;"></p>
        <div class="l-row l-row--end-pair">
          <button type="button" class="btn-v2 btn-v2--outline" id="unlock-ns-cancel-btn">
            ${_('Cancel')}
          </button>
          <button type="button" class="btn-v2 btn-v2--filled" id="unlock-ns-submit-btn">
            ${_('Unlock')}
          </button>
        </div>
      </div>
    `;

    return container;
  }

  private setupEventHandlers(): void {
    const input = document.getElementById(
      'unlock-ns-password-input'
    ) as HTMLInputElement;
    const cancelBtn = document.getElementById('unlock-ns-cancel-btn');
    const submitBtn = document.getElementById('unlock-ns-submit-btn');
    const errorEl = document.getElementById('unlock-ns-password-error');

    if (!input || !cancelBtn || !submitBtn || !errorEl) return;

    wireNoorSignerPasswordModal({
      input,
      cancelBtn,
      submitBtn,
      errorEl,
      busyLabel: 'Unlocking...',
      idleLabel: 'Unlock',
      submit: async () => {
        // Daemon process is already running (started before modal appeared)
        // Submit password to it — if no process, prepare a new one first
        try {
          await this.keySignerClient.submitDaemonPassword(input.value);
        } catch (prepError) {
          const msg = errMessage(prepError);
          if (msg.includes('No daemon process')) {
            // Process died or wasn't prepared — restart and retry
            await this.keySignerClient.prepareDaemonForUnlock();
            await this.keySignerClient.submitDaemonPassword(input.value);
          } else {
            throw prepError;
          }
        }
      },
      isPasswordError: message =>
        message.includes('invalid_password') ||
        message.includes('Invalid password'),
      // Re-prepare daemon for next attempt (previous process consumed)
      onPasswordError: () =>
        this.keySignerClient.prepareDaemonForUnlock().catch(() => {}),
      hide: () => this.modalService.hide(),
      onSuccess: () => this.options.onSuccess(),
      onCancel: () => this.options.onCancel?.(),
      showError: message => this.showError(message),
    });
  }

  private showError(message: string): void {
    const errorEl = document.getElementById('unlock-ns-password-error');
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.style.display = 'block';
    }
  }
}
