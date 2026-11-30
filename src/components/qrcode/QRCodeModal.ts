/**
 * QRCodeModal - QR Code Display Modal
 * Shows QR code for npub (for easy profile sharing)
 * Uses ModalService for modal infrastructure
 */

import QRCode from 'qrcode';
import { ModalService } from '../../services/ModalService';
import { escapeHtml } from '../../helpers/escapeHtml';
import { _ } from '../../i18n';

export class QRCodeModal {
  private static instance: QRCodeModal | null = null;
  private modalService: ModalService;

  private constructor() {
    this.modalService = ModalService.getInstance();
  }

  /**
   * Get singleton instance (create if needed)
   */
  public static getInstance(): QRCodeModal {
    if (!QRCodeModal.instance) {
      QRCodeModal.instance = new QRCodeModal();
    }
    return QRCodeModal.instance;
  }

  /** Footer close button — every QR modal state carries its own visible
   *  Close (the header × is gone app-wide). `_()` is runtime-only → method. */
  private closeFooter(): string {
    return `
    <div class="l-row--right qrcode-modal__footer">
      <button class="btn-v2 btn-v2--outline" data-action="close" type="button">${_('Close')}</button>
    </div>
  `;
  }

  /** Attach the close-footer listener for the currently shown modal. */
  private wireCloseButton(): void {
    setTimeout(() => {
      document
        .querySelector('[data-modal-root] [data-action="close"]')
        ?.addEventListener('click', () => this.modalService.hide());
    }, 0);
  }

  /**
   * Show modal with QR code for npub
   */
  public async show(npub: string): Promise<void> {
    // Show loading state first
    const loadingContent = this.renderLoadingContent();
    this.modalService.show({
      title: _('Profile QR Code'),
      content: loadingContent,
      width: '400px',
      height: 'auto',
    });
    this.wireCloseButton();

    // Generate QR code
    try {
      const qrCodeDataUrl = await QRCode.toDataURL(npub, {
        width: 300,
        margin: 2,
        color: {
          dark: '#000000',
          light: '#FFFFFF',
        },
      });

      const qrContent = this.renderQRContent(npub, qrCodeDataUrl);
      // Update modal with QR code
      this.modalService.show({
        title: _('Profile QR Code'),
        content: qrContent,
        width: '400px',
        height: 'auto',
      });
      this.wireCloseButton();
    } catch (error) {
      console.error('❌ Failed to generate QR code:', error);
      const errorContent = this.renderErrorContent(
        'Failed to generate QR code'
      );

      // Update modal with error
      this.modalService.show({
        title: _('Profile QR Code'),
        content: errorContent,
        width: '400px',
        height: 'auto',
      });
      this.wireCloseButton();
    }
  }

  /**
   * Render loading content
   */
  private renderLoadingContent(): string {
    return `
      <div class="modal__loading">
        <div class="loading-spinner"></div>
        <p>${_('Generating QR code...')}</p>
        ${this.closeFooter()}
      </div>
    `;
  }

  /**
   * Render error content
   */
  private renderErrorContent(message: string): string {
    return `
      <div class="modal__error">
        <p>❌ ${escapeHtml(message)}</p>
        ${this.closeFooter()}
      </div>
    `;
  }

  /**
   * Render QR code content
   */
  private renderQRContent(npub: string, qrCodeDataUrl: string): HTMLElement {
    // Shorten npub for display (first 12 + last 6 chars)
    const shortNpub = `${npub.slice(0, 12)}...${npub.slice(-6)}`;

    const container = document.createElement('div');
    container.className = 'qrcode-content';
    container.innerHTML = `
      <div class="qrcode-modal__qr-container">
        <img src="${qrCodeDataUrl}" alt="QR Code for ${escapeHtml(npub)}" class="qrcode-modal__qr-image" />
        <p class="qrcode-modal__npub-text">${escapeHtml(shortNpub)}</p>
        <p class="qrcode-modal__instruction">${_('Scan for npub')}</p>
      </div>
      ${this.closeFooter()}
    `;

    return container;
  }

  /**
   * Show modal with QR code for Lightning address (lud16)
   */
  public async showLightning(lud16: string): Promise<void> {
    const loadingContent = this.renderLoadingContent();
    this.modalService.show({
      title: _('Lightning QR Code'),
      content: loadingContent,
      width: '400px',
      height: 'auto',
    });
    this.wireCloseButton();

    try {
      const qrCodeDataUrl = await QRCode.toDataURL(`lightning:${lud16}`, {
        width: 300,
        margin: 2,
        color: {
          dark: '#000000',
          light: '#FFFFFF',
        },
      });

      const container = document.createElement('div');
      container.className = 'qrcode-content';
      container.innerHTML = `
        <div class="qrcode-modal__qr-container">
          <img src="${qrCodeDataUrl}" alt="Lightning QR Code" class="qrcode-modal__qr-image" />
          <p class="qrcode-modal__npub-text">${escapeHtml(lud16)}</p>
          <p class="qrcode-modal__instruction">${_('Scan with Lightning wallet')}</p>
        </div>
        ${this.closeFooter()}
      `;

      this.modalService.show({
        title: _('Lightning QR Code'),
        content: container,
        width: '400px',
        height: 'auto',
      });
      this.wireCloseButton();
    } catch (error) {
      console.error('Failed to generate Lightning QR code:', error);
      this.modalService.show({
        title: _('Lightning QR Code'),
        content: this.renderErrorContent(_('Failed to generate QR code')),
        width: '400px',
        height: 'auto',
      });
      this.wireCloseButton();
    }
  }

  /**
   * Cleanup and destroy modal
   */
  public destroy(): void {
    this.modalService.hide();
    QRCodeModal.instance = null;
  }
}
