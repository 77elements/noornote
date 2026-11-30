/**
 * RawEventModal - Display Raw Nostr Event JSON
 * Shows full event JSON with copy functionality
 * Uses ModalService for modal infrastructure
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { ModalService } from '../../services/ModalService';
import { escapeHtml } from '../../helpers/escapeHtml';
import { toPlainNostrEvent } from '../../helpers/toPlainNostrEvent';
import { _ } from '../../i18n';

export class RawEventModal {
  private static instance: RawEventModal | null = null;
  private modalService: ModalService;

  private constructor() {
    this.modalService = ModalService.getInstance();
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): RawEventModal {
    if (!RawEventModal.instance) {
      RawEventModal.instance = new RawEventModal();
    }
    return RawEventModal.instance;
  }

  /**
   * Show modal with raw event JSON
   */
  public show(event: NostrEvent): void {
    // Strip NDK-internal (circular) relay refs so JSON.stringify can't throw.
    const plainEvent = toPlainNostrEvent(event);
    const content = this.renderContent(plainEvent);

    this.modalService.show({
      title: _('Raw Event'),
      content,
      width: '800px',
      height: '80vh',
      closeOnOverlay: true,
      closeOnEsc: true,
    });

    // Setup copy button handler after modal is shown
    setTimeout(() => {
      this.setupCopyButton(plainEvent);
      document
        .querySelector('[data-modal-root] [data-action="close"]')
        ?.addEventListener('click', () => this.modalService.hide());
    }, 0);
  }

  /**
   * Render modal content
   */
  private renderContent(event: NostrEvent): HTMLElement {
    const jsonString = JSON.stringify(event, null, 2);

    const container = document.createElement('div');
    container.className = 'raw-event-modal';
    container.innerHTML = `
      <div class="raw-event-modal__actions">
        <button class="btn-v2 btn-v2--filled btn--copy-json" type="button">
          <svg width="16" height="16"><use href="#icon-copy"/></svg>
          Copy JSON
        </button>
        <button class="btn-v2 btn-v2--outline" data-action="close" type="button">
          ${_('Close')}
        </button>
      </div>
      <pre class="raw-event-modal__code"><code>${escapeHtml(jsonString)}</code></pre>
    `;

    return container;
  }

  /**
   * Setup copy button functionality
   */
  private setupCopyButton(event: NostrEvent): void {
    const copyBtn = document.querySelector('.btn--copy-json');
    if (!copyBtn) return;

    const jsonString = JSON.stringify(event, null, 2);

    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(jsonString);
        copyBtn.innerHTML = `
          <svg width="16" height="16"><use href="#icon-checkmark"/></svg>
          Copied!
        `;

        setTimeout(() => {
          copyBtn.innerHTML = `
            <svg width="16" height="16"><use href="#icon-copy"/></svg>
            Copy JSON
          `;
        }, 2000);
      } catch (error) {
        console.error('Failed to copy JSON:', error);
      }
    });
  }

  /**
   * Cleanup and destroy modal
   */
  public destroy(): void {
    this.modalService.hide();
    RawEventModal.instance = null;
  }
}
