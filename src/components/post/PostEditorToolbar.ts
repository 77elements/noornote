/**
 * PostEditorToolbar Component
 * Reusable toolbar for post editor with Upload and Emoji buttons
 *
 * Features:
 * - File upload with progress indicator
 * - Emoji picker integration
 * - Modular and reusable
 */

import { _, tn } from '../../i18n';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import type { MediaModuleApi } from '../../modules/media/contracts';
import { SystemLogger } from '../../services/SystemLogger';
import { ModalService } from '../../services/ModalService';
import { escapeHtml } from '../../helpers/escapeHtml';
import { EmojiPicker, type CustomEmojiEntry } from '../emoji/EmojiPicker';
import { AddonLoader } from '../../addons/AddonLoader';
import { GifPicker } from '../gif/GifPicker';
import type { GifItem } from '../../services/GifSearchService';
import { isCustomEmojisEnabled } from '../../addons/custom-emojis/index';
import { isFocusDomainHidden } from '../../helpers/focusUiSetting';
import { Tooltip } from '../ui/Tooltip';

export interface PostEditorToolbarConfig {
  onMediaUploaded: (url: string) => void;
  onEmojiSelected: (emoji: string) => void;
  /** GIF picked from the gifs.nostr.build picker (original URL + metadata). */
  onGifSelected?: (gif: GifItem) => void;
  onPollToggle?: () => void;
  onScheduleClick?: () => void;
  textareaSelector: string;
  showPoll?: boolean; // Default: true
  showSchedule?: boolean; // Default: false — caller sets via isScheduledPostsEnabled()
  /**
   * v2 on-demand custom emojis: the picker gets the custom pack whenever
   * the addon runtime is loaded (ensureLoaded), independent of the stored
   * preference — the preference stays untouched and keeps gating v1.
   */
  onDemandCustomEmojis?: boolean;
  /**
   * Rootless render: NO .post-note-toolbar wrapper — the hidden file
   * input and the icon buttons land flat in the caller's container
   * (v2 article composer: the footer IS the one l-row--split row, the
   * icons are its left cluster). Wiring needs the host element passed
   * to setupEventListeners; setScheduleVisible works on the same host.
   */
  bare?: boolean;
}

export class PostEditorToolbar {
  /** Close footer for error modals (the header × is gone app-wide). `_()` is runtime-only, so a method, not a static. */
  private errorFooter(): string {
    return `
    <div class="l-row--right">
      <button class="btn-v2 btn-v2--outline" data-action="close" type="button">${_('Close')}</button>
    </div>
  `;
  }

  /** Shared upload-error modal: message + Close footer, wired on show. */
  private showUploadErrorModal(title: string, messageHtml: string): void {
    this.modalService.show({
      title,
      content: `<div class="upload-error">${messageHtml}${this.errorFooter()}</div>`,
    });
    setTimeout(() => {
      document
        .querySelector('[data-modal-root] [data-action="close"]')
        ?.addEventListener('click', () => this.modalService.hide());
    }, 0);
  }

  private config: PostEditorToolbarConfig;
  private mediaApi = new LazyModuleApi<MediaModuleApi>('media');
  private systemLogger: SystemLogger;
  private modalService: ModalService;
  private emojiPicker: EmojiPicker | null = null;
  private gifPicker: GifPicker | null = null;
  private container: HTMLElement | null = null;
  /** nn-tooltip disposers (one per icon control) — torn down in destroy(). */
  private tooltipDisposers: Array<() => void> = [];

  constructor(config: PostEditorToolbarConfig) {
    this.config = config;
    this.systemLogger = SystemLogger.getInstance();
    this.modalService = ModalService.getInstance();
  }

  /**
   * Render toolbar HTML
   */
  public render(): string {
    const showPoll = this.config.showPoll !== false; // Default: true
    const pollButtonHtml = showPoll
      ? `<button class="btn-v2 btn-v2--outline btn-v2--circle" data-action="poll" title="${_('Create poll')}">
          <svg width="20" height="20"><use href="#icon-bar-chart"/></svg>
        </button>`
      : '';
    const scheduleButtonHtml = this.config.showSchedule
      ? this.scheduleButtonHtml()
      : '';

    // Join the row children without whitespace: .post-note-toolbar uses
    // the inline pattern (margins do the spacing; the row must be able to
    // wrap), so a collapsed template space stacks ~4px on top of the 8px
    // margin — uneven gaps vs the JS-appended chrome trio, which carries
    // no text nodes between its elements.
    const inner = [
      '<input type="file" accept="image/*,video/*,audio/*" multiple style="display: none;" data-file-input />',
      `<button class="btn-v2 btn-v2--outline btn-v2--circle" data-action="upload" title="${_('Upload media')}">
          <svg width="20" height="20"><use href="#icon-upload"/></svg>
        </button>`,
      `<button class="btn-v2 btn-v2--outline btn-v2--circle" data-action="emoji" title="${_('Insert emoji')}">
          <svg width="20" height="20"><use href="#icon-emoji"/></svg>
        </button>`,
      this.config.onGifSelected
        ? `<button class="btn-v2 btn-v2--outline btn-v2--circle" data-action="gif" title="${_('Add a GIF')}">
          <svg width="20" height="20"><use href="#icon-image-play"/></svg>
        </button>`
        : '',
      pollButtonHtml,
      scheduleButtonHtml,
    ].join('');

    // bare: no .post-note-toolbar root — the markup lands flat in the
    // caller's container (the v2 footer row). The hidden file input keeps
    // its inline display:none, so the l-row--split > :first-child grid
    // rule cannot make it visible.
    if (this.config.bare) return inner;

    return `<div class="post-note-toolbar">${inner}</div>`;
  }

  /** The schedule button markup (render + live gate toggle share it). */
  private scheduleButtonHtml(): string {
    return `<button class="btn-v2 btn-v2--outline btn-v2--circle" data-action="schedule" title="${_('Schedule post')}">
          <svg width="20" height="20"><use href="#icon-calendar"/></svg>
        </button>`;
  }

  /**
   * Live gate reaction (v2 workspace switch while the composer is open):
   * show/hide the schedule button without rebuilding the toolbar. The
   * schedule action sits last in the row, so insert = append. The
   * container IS the toolbar row (setupEventListeners receives it) —
   * accept both shapes for robustness.
   */
  public setScheduleVisible(visible: boolean): void {
    const row = this.container?.classList.contains('post-note-toolbar')
      ? this.container
      : this.container?.querySelector('.post-note-toolbar');
    // bare mode: no toolbar row exists — the container itself hosts the
    // buttons (the v2 footer's left cluster).
    const host = row ?? (this.config.bare ? this.container : null);
    if (!host) return;
    const btn = host.querySelector(
      '[data-action="schedule"]'
    ) as HTMLElement | null;
    if (visible && !btn) {
      const wrap = document.createElement('div');
      wrap.innerHTML = this.scheduleButtonHtml();
      const fresh = wrap.firstElementChild as HTMLElement;
      host.appendChild(fresh);
      if (this.config.onScheduleClick) {
        fresh.addEventListener('click', () => {
          this.config.onScheduleClick?.();
        });
      }
      this.attachButtonTooltip(fresh);
    } else if (!visible && btn) {
      btn.remove();
    }
  }

  /**
   * Setup event listeners after rendering
   */
  public setupEventListeners(container: HTMLElement): void {
    this.container = container;

    // Upload button
    const uploadBtn = container.querySelector('[data-action="upload"]');
    const fileInput = container.querySelector(
      '[data-file-input]'
    ) as HTMLInputElement;

    if (uploadBtn && fileInput) {
      uploadBtn.addEventListener('click', () => {
        fileInput.click();
      });

      fileInput.addEventListener('change', e => {
        const target = e.target as HTMLInputElement;
        if (target.files && target.files.length > 0) {
          void this.handleFileUpload(Array.from(target.files));
        }
      });
    }

    // Emoji button
    const emojiBtn = container.querySelector('[data-action="emoji"]');
    if (emojiBtn) {
      emojiBtn.addEventListener('click', () => {
        void this.handleEmojiPicker();
      });
    }

    // GIF button (only rendered when onGifSelected is configured)
    const gifBtn = container.querySelector('[data-action="gif"]');
    if (gifBtn) {
      gifBtn.addEventListener('click', () => {
        this.handleGifPicker();
      });
    }

    // Poll button
    const pollBtn = container.querySelector('[data-action="poll"]');
    if (pollBtn && this.config.onPollToggle) {
      pollBtn.addEventListener('click', () => {
        this.config.onPollToggle?.();
      });
    }

    // Schedule button (only rendered when showSchedule is true)
    const scheduleBtn = container.querySelector('[data-action="schedule"]');
    if (scheduleBtn && this.config.onScheduleClick) {
      scheduleBtn.addEventListener('click', () => {
        this.config.onScheduleClick?.();
      });
    }

    // nn-tooltips on every icon control of the row — the same toolbar
    // serves both flat editors (new note, reply) and the v1 modal.
    this.attachRowTooltips(container);
  }

  /**
   * Attach nn-tooltips to every icon control inside the toolbar row.
   * The action buttons carry their label as the render-time `title` —
   * it becomes the accessible name plus the tooltip content, and the
   * native title goes away (it would double with the nn-tooltip). The
   * icon dropdown triggers riding the row (relay selector, expiry)
   * speak through their aria-label — as a getter, so the live label
   * (e.g. the relay count) stays in sync.
   */
  private attachRowTooltips(row: HTMLElement): void {
    row
      .querySelectorAll<HTMLElement>('button[data-action]')
      .forEach(btn => this.attachButtonTooltip(btn));
    row
      .querySelectorAll<HTMLElement>('.nn-dropdown__trigger')
      .forEach(trigger => {
        const label = trigger.getAttribute('aria-label');
        if (!label) return;
        this.tooltipDisposers.push(
          Tooltip.attach(
            trigger,
            () => trigger.getAttribute('aria-label') ?? label
          )
        );
      });
  }

  /** One action button's tooltip: title → aria-label + nn-tooltip. */
  private attachButtonTooltip(btn: HTMLElement): void {
    const label = btn.getAttribute('title');
    if (!label) return;
    btn.removeAttribute('title');
    if (!btn.getAttribute('aria-label')) btn.setAttribute('aria-label', label);
    this.tooltipDisposers.push(Tooltip.attach(btn, label));
  }

  /**
   * Handle file upload (single or multiple files). Public so other entry points
   * (e.g. paste-to-upload in the editor) can reuse the exact same upload + insert
   * + progress + error path as the upload button.
   */
  public async handleFileUpload(files: File[]): Promise<void> {
    if (!this.container || files.length === 0) return;

    const uploadBtn = this.container.querySelector(
      '[data-action="upload"]'
    ) as HTMLButtonElement;
    if (!uploadBtn) return;

    // Show uploading state: a transparent ring whose green border fills as the
    // upload progresses. Kept INLINE on purpose (not a sprite <use>): the bar's
    // stroke-dashoffset is animated from updateUploadProgress(), which can't reach
    // a circle inside a <use> shadow tree.
    const originalHTML = uploadBtn.innerHTML;
    uploadBtn.disabled = true;
    uploadBtn.innerHTML = `
      <svg width="20" height="20" viewBox="0 0 24 24" class="upload-progress">
        <circle class="upload-progress-bg" cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2" opacity="0.2"></circle>
        <circle class="upload-progress-bar" cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="62.83" stroke-dashoffset="62.83"></circle>
      </svg>
    `;

    try {
      const api = this.mediaApi.get();
      if (!api) {
        this.systemLogger.error('PostEditorToolbar', 'Media module not loaded');
        this.showUploadErrorModal(
          _('Upload Failed'),
          `<p>${_('Media module is not available. Please try again later.')}</p>`
        );
        return;
      }

      const firstFile = files[0];
      if (files.length === 1 && firstFile) {
        // Single file upload
        const result = await api.uploadFile(firstFile, progress => {
          this.updateUploadProgress(progress);
        });

        if (result.success && result.url) {
          this.config.onMediaUploaded(result.url);
          this.systemLogger.info(
            'PostEditorToolbar',
            'Media uploaded successfully'
          );
        } else {
          this.systemLogger.error(
            'PostEditorToolbar',
            `Upload failed: ${result.error}`
          );
          this.showUploadErrorModal(
            _('Upload Failed'),
            `<p>${escapeHtml(result.error || _('Unknown error occurred'))}</p>`
          );
        }
      } else {
        // Multiple files upload
        const results = await api.uploadFiles(files, progress => {
          this.updateUploadProgress(Math.min(progress, 99));
        });

        // Insert all successful URLs
        const successfulUploads = results.filter(r => r.success && r.url);
        if (successfulUploads.length > 0) {
          const urls = successfulUploads.map(r => r.url).join('\n\n');
          this.config.onMediaUploaded(urls);
          this.systemLogger.info(
            'PostEditorToolbar',
            `${successfulUploads.length}/${files.length} files uploaded successfully`
          );
        }

        // Show errors if any
        const failures = results.filter(r => !r.success);
        if (failures.length > 0) {
          const errorMessages = failures.map(r => r.error).join('<br>');
          this.showUploadErrorModal(
            _('Some Uploads Failed'),
            `<p>${tn('1 file failed:', '%s files failed:', failures.length)}</p><p style="font-size: 0.9rem;">${errorMessages}</p>`
          );
        }
      }
    } catch (error) {
      console.error('Upload error:', error);
      this.systemLogger.error(
        'PostEditorToolbar',
        `Upload error: ${String(error)}`
      );
      this.showUploadErrorModal(
        _('Upload Failed'),
        `<p>${_('Upload failed. Please try again.')}</p>`
      );
    } finally {
      // Restore button state
      uploadBtn.disabled = false;
      uploadBtn.innerHTML = originalHTML;

      // Reset file input
      const fileInput = this.container?.querySelector(
        '[data-file-input]'
      ) as HTMLInputElement;
      if (fileInput) {
        fileInput.value = '';
      }
    }
  }

  /**
   * Update upload progress circle
   */
  private updateUploadProgress(progress: number): void {
    if (!this.container) return;

    const progressBar = this.container.querySelector(
      '.upload-progress-bar'
    ) as SVGCircleElement;
    if (!progressBar) return;

    // Circle circumference: 2 * PI * radius = 2 * PI * 10 = 62.83
    const circumference = 62.83;
    const offset = circumference - (progress / 100) * circumference;

    progressBar.style.strokeDashoffset = offset.toString();
  }

  /**
   * Handle emoji picker
   */
  private async handleEmojiPicker(): Promise<void> {
    const textarea = document.querySelector(
      this.config.textareaSelector
    ) as HTMLTextAreaElement;
    const emojiBtn = this.container?.querySelector(
      '[data-action="emoji"]'
    ) as HTMLElement;
    if (!textarea || !emojiBtn) return;

    // Toggle: a second tap on the emoji button closes the open picker
    // (destroy + recreate would just blink it open again).
    if (this.emojiPicker?.isOpen()) {
      this.emojiPicker.destroy();
      this.emojiPicker = null;
      return;
    }

    // Always destroy old picker and create fresh one to ensure correct positioning
    if (this.emojiPicker) {
      this.emojiPicker.destroy();
      this.emojiPicker = null;
    }

    // Custom emojis (NIP-30) — loaded when the addon is enabled (v1) or
    // when the on-demand runtime is active (v2 composer session). A
    // hidden Custom Emojis object suppresses BOTH paths (dependency
    // graph — the pack never loads).
    let customEmojis: CustomEmojiEntry[] | undefined;
    const onDemandEmojis = this.config.onDemandCustomEmojis === true;
    const emojiGate = onDemandEmojis
      ? !isFocusDomainHidden('custom-emojis')
      : isCustomEmojisEnabled();
    if (emojiGate) {
      try {
        if (onDemandEmojis) {
          await AddonLoader.getInstance().ensureLoaded('custom-emojis');
        }
        const { EmojiService } = await import(
          '../../addons/custom-emojis/EmojiService'
        );
        const service = EmojiService.getInstance();
        // Fire-and-forget refresh in background — initial render uses cached pack
        void service.refreshFromRelays();
        customEmojis = service.getEmojis();
      } catch (err) {
        this.systemLogger.warn(
          'PostEditorToolbar',
          `Custom emoji load failed: ${String(err)}`
        );
      }
    }

    // Create new picker with current DOM element
    this.emojiPicker = new EmojiPicker({
      triggerElement: emojiBtn,
      ...(customEmojis ? { customEmojis } : {}),
      onSelect: (emoji: string) => {
        this.config.onEmojiSelected(emoji);
        this.emojiPicker?.hide();
      },
    });

    // Show picker
    this.emojiPicker.show();
  }

  /**
   * Handle GIF picker (gifs.nostr.build). Same lifecycle as the emoji picker:
   * destroy any open instance and create a fresh one for correct positioning.
   */
  private handleGifPicker(): void {
    const gifBtn = this.container?.querySelector(
      '[data-action="gif"]'
    ) as HTMLElement | null;
    if (!gifBtn || !this.config.onGifSelected) return;

    // Toggle: a second tap on the GIF button closes the open picker.
    if (this.gifPicker?.isOpen()) {
      this.gifPicker.destroy();
      this.gifPicker = null;
      return;
    }

    this.gifPicker?.destroy();
    this.gifPicker = new GifPicker({
      triggerElement: gifBtn,
      onSelect: (gif: GifItem) => {
        this.config.onGifSelected?.(gif);
        this.gifPicker?.hide();
      },
    });
    this.gifPicker.show();
  }

  /**
   * Hide emoji picker if open
   */
  public hideEmojiPicker(): void {
    if (this.emojiPicker) {
      this.emojiPicker.hide();
    }
    if (this.gifPicker) {
      this.gifPicker.hide();
    }
  }

  /**
   * Cleanup resources
   */
  public destroy(): void {
    this.tooltipDisposers.forEach(dispose => dispose());
    this.tooltipDisposers = [];
    if (this.emojiPicker) {
      this.emojiPicker.destroy();
      this.emojiPicker = null;
    }
    if (this.gifPicker) {
      this.gifPicker.destroy();
      this.gifPicker = null;
    }
    this.container = null;
  }
}
