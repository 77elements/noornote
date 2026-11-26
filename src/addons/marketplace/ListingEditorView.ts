/**
 * ListingEditorView - Full-page editor for NIP-99 classified listings
 *
 * Create mode: /write-listing
 * Edit mode: /write-listing/:naddr (loads existing listing data)
 *
 * Pattern: Follows ArticleEditorView structure.
 */

import { View } from '../../components/views/View';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import { Router } from '../../services/Router';
import { ListingService } from './ListingService';
import { RelayConfig } from '../../services/RelayConfig';
import { AuthGuard } from '../../services/AuthGuard';
import { loadEditorRelayConfig } from '../../helpers/editorRelayConfig';
import { insertTextAtCursor } from '../../helpers/insertTextAtCursor';
import { SystemLogger } from '../../services/SystemLogger';
import { RelaySelector } from '../../components/post/RelaySelector';
import { PostEditorToolbar } from '../../components/post/PostEditorToolbar';
import { setupPasteUpload } from '../../helpers/pasteUpload';
import { MentionAutocomplete } from '../../components/mentions/MentionAutocomplete';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { ProfileModuleApi } from '../../modules/profile/contracts';
import type { MediaModuleApi } from '../../modules/media/contracts';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { parseListingMetadata } from './marketplace-helpers';
import { marked } from 'marked';
import { switchTab } from '../../helpers/TabsHelper';
import {
  setupEditorChrome,
  createEditorRelaySelector,
} from '../../components/post/editorChrome';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { _ } from '../../i18n';
import { NnDropdown } from '../../components/ui/NnDropdown';

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'BTC', 'SAT'].map(c => ({
  value: c,
  label: c,
}));
const FREQUENCY_OPTIONS = [
  // i18n-ok (translated at use site: FREQUENCY_OPTIONS.map)
  { value: '', label: 'One-time' }, // i18n-ok (translated at use site: FREQUENCY_OPTIONS.map)
  { value: 'hour', label: 'per hour' }, // i18n-ok (translated at use site: FREQUENCY_OPTIONS.map)
  { value: 'day', label: 'per day' }, // i18n-ok (translated at use site: FREQUENCY_OPTIONS.map)
  { value: 'month', label: 'per month' }, // i18n-ok (translated at use site: FREQUENCY_OPTIONS.map)
  { value: 'year', label: 'per year' },
];

// Listing status values + UI labels (kind 30402 marketplace listing).
const STATUS_VALUES = ['active', 'sold', 'inactive'];
const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  sold: 'Sold',
  inactive: 'Inactive',
};

type TabMode = 'edit' | 'preview';

/** Optional exit seam: Focus UI (v2) closes the composer column instead of a classic router navigation. */
export interface ListingEditorViewOptions {
  /**
   * Called on publish success (with the listing's naddr — the surface
   * opens the published listing as its detail) instead of the classic
   * navigation to /listing/:naddr.
   */
  onClose?: (naddr?: string) => void;
  /**
   * Button chrome ('v1' classic .btn system default | 'v2' btn-v2
   * molecule). The v2 focus surface passes 'v2'; classic mounts keep
   * the classic look. v2 also swaps the labeled "Post to" relay pill
   * for the note-composer globe icon, mounted into the footer's
   * toolbar row.
   */
  chrome?: 'v1' | 'v2';
}

export class ListingEditorView extends View {
  private container: HTMLElement;
  private router: Router;
  private listingService: ListingService;
  private relayConfig: RelayConfig;
  private systemLogger: SystemLogger;
  private mediaApi = new LazyModuleApi<MediaModuleApi>('media');

  // Sub-components
  private relaySelector: RelaySelector | null = null;
  private toolbar: PostEditorToolbar | null = null;
  private mentionAutocomplete: MentionAutocomplete | null = null;
  private currencyDropdown: NnDropdown | null = null;
  private frequencyDropdown: NnDropdown | null = null;
  private statusDropdown: NnDropdown | null = null;

  // State
  private currentTab: TabMode = 'edit';
  private title: string = '';
  private content: string = '';
  private summary: string = '';
  private price: string = '';
  private priceCurrency: string = 'USD';
  private priceFrequency: string = '';
  private location: string = '';
  private tags: string = '';
  private identifier: string = '';
  private images: string[] = [];
  private status: string = 'active';
  private selectedRelays: Set<string> = new Set();
  private availableRelays: string[] = [];
  private isTestMode: boolean = false;
  private isPublishing: boolean = false;
  private isImageUploading: boolean = false;

  // Edit mode
  private editNaddr: string | null;
  private isEditMode: boolean = false;
  private readonly onClose: ((naddr?: string) => void) | null;
  private readonly options: ListingEditorViewOptions | null;

  constructor(naddr?: string, options?: ListingEditorViewOptions) {
    super();
    this.editNaddr = naddr || null;
    this.onClose = options?.onClose ?? null;
    this.options = options ?? null;
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--listing-editor';
    this.router = Router.getInstance();
    this.listingService = ListingService.getInstance();
    this.relayConfig = RelayConfig.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.identifier = ListingService.generateIdentifier();
    this.loadRelayConfiguration();

    if (this.editNaddr) {
      void this.loadExistingListing();
    } else {
      this.render();
    }
  }

  private loadRelayConfiguration(): void {
    const cfg = loadEditorRelayConfig(this.relayConfig);
    this.isTestMode = cfg.isTestMode;
    this.availableRelays = cfg.availableRelays;
    this.selectedRelays = cfg.selectedRelays;
  }

  /**
   * Load existing listing for edit mode
   */
  private async loadExistingListing(): Promise<void> {
    this.container.innerHTML = `<div class="marketplace-timeline__empty pulsate"><p>${_('Loading listing...')}</p></div>`;

    try {
      const articlesApi =
        ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
      const event =
        (await articlesApi?.fetchAddressableEvent(this.editNaddr!)) ?? null;

      if (!event) {
        this.container.innerHTML = `<div class="marketplace-timeline__error"><p>${_('Listing not found')}</p></div>`;
        return;
      }

      const meta = parseListingMetadata(event);

      this.isEditMode = true;
      this.title = meta.title;
      this.content = event.content || '';
      this.summary = meta.summary;
      this.price = meta.price;
      this.priceCurrency = meta.priceCurrency || 'USD';
      this.priceFrequency = meta.priceFrequency;
      this.location = meta.location;
      this.tags = meta.tags.join(', ');
      this.identifier = meta.identifier;
      this.images = meta.images;
      this.status = meta.status || 'active';

      this.render();
    } catch (error) {
      this.systemLogger.error(
        'ListingEditorView',
        'Failed to load listing:',
        error
      );
      this.container.innerHTML = `<div class="marketplace-timeline__error"><p>${_('Failed to load listing')}</p></div>`;
    }
  }

  private render(): void {
    this.relaySelector = createEditorRelaySelector({
      // v2: the note-composer globe icon instead of the labeled pill.
      icon: this.options?.chrome === 'v2',
      availableRelays: this.availableRelays,
      selectedRelays: this.selectedRelays,
      isTestMode: this.isTestMode,
      onChange: selectedRelays => {
        this.selectedRelays = selectedRelays;
        this.updateButtonStates();
      },
    });

    this.toolbar = new PostEditorToolbar({
      onMediaUploaded: url => this.handleMediaUploaded(url),
      onEmojiSelected: emoji => this.insertAtCursor(emoji),
      textareaSelector: '.listing-editor-content',
      showPoll: false,
      ...(this.options?.chrome === 'v2'
        ? {
            chrome: 'v2' as const,
            bare: true,
          }
        : {}),
    });

    this.container.innerHTML = `
        <div class="back-padder focus-flow-root">
        <div class="article-editor">
          <header class="l-spread">
            <h1>${this.isEditMode ? _('Edit Listing') : _('New Listing')}</h1>
          </header>

          <div class="article-editor__toolbar">
            <!-- data-tabs-collapse: short labels always fit the fit-check,
                 the forced collapse buys the typing area on phone (composer
                 parity, composerShared.composerTabsHtml). -->
            <div class="tabs" data-tabs-collapse="phone">
              <button class="tab tab--active" data-tab="edit">${_('Edit')}</button>
              <button class="tab" data-tab="preview">${_('Preview')}</button>
            </div>
            ${this.options?.chrome === 'v2' ? '' : this.relaySelector.render()}
          </div>

          <div class="article-editor__body">
            ${this.renderEditMode()}
          </div>

          ${
            this.options?.chrome === 'v2'
              ? // v2: ONE split footer row — the icon row (bare toolbar
                // render, no .post-note-toolbar wrapper) groups left, the
                // publish button groups right in a bare div (l-row--split
                // contract: exactly one element per side).
                `<footer class="article-editor__footer l-row--split">
              <div data-editor-toolbar-host>${this.toolbar.render()}</div>
              <div data-listing-editor-actions>
                <button class="btn-v2 btn-v2--filled" data-action="publish">${this.isEditMode ? _('Update Listing') : _('Publish Listing')}</button>
              </div>
            </footer>`
              : `<footer class="article-editor__footer">
            ${this.toolbar.render()}
            <div class="article-editor__actions l-row--right">
              <button class="btn" data-action="publish">${this.isEditMode ? _('Update Listing') : _('Publish Listing')}</button>
            </div>
          </footer>`
          }
        </div>
    
        </div>
    `;

    // v2: the relay globe joins the footer's toolbar icon cluster, right
    // next to upload + emoji (note-composer parity). The host is the bare
    // toolbar cluster (data hook — no .post-note-toolbar wrapper exists
    // in v2). setupEditorChrome below wires it via the same hook.
    if (this.options?.chrome === 'v2') {
      const toolbarRow = this.container.querySelector(
        '.post-note-toolbar, [data-editor-toolbar-host]'
      ) as HTMLElement | null;
      if (toolbarRow && this.relaySelector) {
        const relayDiv = document.createElement('div');
        relayDiv.innerHTML = this.relaySelector.render();
        const relayEl = relayDiv.firstElementChild as HTMLElement;
        toolbarRow.appendChild(relayEl);
      }
    }

    this.setupEventListeners();
  }

  private renderEditMode(): string {
    return `
      <div class="article-editor__form">
        <div class="form__row">
          <label for="listing-title">${_('Title *')}</label>
          <input type="text" id="listing-title" class="input input--title" placeholder="${_('Product name...')}" value="${escapeHtml(this.title)}" data-field="title" />
        </div>

        <div class="form__row">
          <label for="listing-price">${_('Price *')}</label>
          <div class="listing-editor__price-row" style="display: grid; grid-template-columns: minmax(0, 1fr) auto auto;">
            <input type="text" id="listing-price" class="input" placeholder="50" value="${escapeHtml(this.price)}" data-field="price" />
            <div data-currency-mount class="listing-editor__currency-select"></div>
            <div data-frequency-mount class="listing-editor__frequency-select"></div>
          </div>
        </div>

        <div class="form__row">
          <label for="listing-image-url">${_('Images')}</label>
          <div class="listing-editor__images">
            <div class="listing-editor__image-list">
              ${this.images
                .map(
                  (url, i) => `
                <div class="listing-editor__image-item" data-index="${i}">
                  <img src="${escapeHtmlAttr(url)}" alt="" />
                  <button type="button" class="btn-icon listing-editor__image-remove" data-remove-image="${i}" title="${_('Remove')}">
                    <svg width="14" height="14"><use href="#icon-close"/></svg>
                  </button>
                </div>
              `
                )
                .join('')}
            </div>
            <div class="listing-editor__image-add">
              <input type="text" id="listing-image-url" class="input" placeholder="${_('https://... or upload')}" data-field="image-url" />
              <button type="button" class="${this.options?.chrome === 'v2' ? 'btn-v2 btn-v2--outline btn-v2--circle' : 'btn-icon'}" data-action="add-image-url" title="${_('Add URL')}">
                <svg><use href="#icon-plus"/></svg>
              </button>
              <button type="button" class="${this.options?.chrome === 'v2' ? 'btn-v2 btn-v2--outline btn-v2--circle' : 'btn-icon'}" data-action="upload-image" title="${_('Upload image')}">
                <svg><use href="#icon-upload"/></svg>
              </button>
              <input type="file" accept="image/*" data-image-file style="display: none;" />
            </div>
          </div>
        </div>

        <div class="form__row">
          <label for="listing-content">${_('Description (Markdown)')}</label>
          <textarea id="listing-content" class="textarea textarea--large listing-editor-content" placeholder="${_('Describe your product...')}" data-field="content">${escapeHtml(this.content)}</textarea>
        </div>

        <section class="nn-ui-toggle">
          <div class="nn-ui-toggle__header">
            <div class="nn-ui-toggle__info">
              <h2 class="nn-ui-toggle__title">${_('Details')}</h2>
            </div>
            <button class="nn-ui-toggle__toggle" aria-label="${_('Toggle section')}">
              <svg width="24" height="24"><use href="#icon-chevron-down"/></svg>
            </button>
          </div>
          <div class="nn-ui-toggle__content">
            <div class="form__row">
              <label for="listing-summary">${_('Summary')}</label>
              <textarea id="listing-summary" class="textarea textarea--small" placeholder="${_('Brief description for listing cards...')}" data-field="summary">${escapeHtml(this.summary)}</textarea>
            </div>

            <div class="form__row">
              <label for="listing-location">${_('Location')}</label>
              <input type="text" id="listing-location" class="input" placeholder="Berlin, DE" value="${escapeHtml(this.location)}" data-field="location" /><!-- i18n-ok: the placeholder is an example value, not UI copy -->
            </div>

            <div class="form__row">
              <label for="listing-tags">${_('Tags')}</label>
              <input type="text" id="listing-tags" class="input" placeholder="${_('electronics, vintage (comma separated)')}" value="${escapeHtml(this.tags)}" data-field="tags" />
            </div>

            ${
              this.isEditMode
                ? `
              <div class="form__row">
                <label>${_('Status')}</label>
                <div data-status-mount></div>
              </div>
            `
                : ''
            }

            <div class="form__row">
              <label for="listing-identifier">${_('Slug / Identifier')}</label>
              <span class="form__note">(${this.isEditMode ? _('auto-generated, do not change') : _('auto-generated')})</span>
              <input type="text" id="listing-identifier" class="input" value="${escapeHtml(this.identifier)}" data-field="identifier" ${this.isEditMode ? 'disabled' : ''} />
            </div>
          </div>
        </section>
      </div>
    `;
  }

  private renderPreviewMode(): string {
    const priceDisplay =
      this.price && this.priceCurrency
        ? `${this.price} ${this.priceCurrency}${this.priceFrequency ? `/${this.priceFrequency}` : ''}`
        : '';

    let htmlContent = '';
    try {
      marked.setOptions({ breaks: true, gfm: true });
      htmlContent = (marked.parse(this.content) as string).replace(
        /<a href=/g,
        '<a rel="noopener noreferrer" href='
      );
    } catch {
      htmlContent = `<p>${escapeHtml(this.content)}</p>`;
    }

    return `
      <div class="article-editor__preview">
        ${this.images.length > 0 && this.images[0] ? `<img src="${escapeHtmlAttr(this.images[0])}" alt="${escapeHtml(this.title)}" class="article-editor__preview-image" />` : ''}
        <h1 class="article-editor__preview-title">${escapeHtml(this.title) || _('Untitled')}</h1>
        ${priceDisplay ? `<div class="timeline-listing-card__price">${escapeHtml(priceDisplay)}</div>` : ''}
        ${this.location ? `<div class="listing-card__location">${escapeHtml(this.location)}</div>` : ''}
        ${this.summary ? `<p class="article-editor__preview-summary">${escapeHtml(this.summary)}</p>` : ''}
        <div class="article-editor__preview-content">${htmlContent}</div>
        ${
          this.tags
            ? `
          <div class="article-editor__preview-tags">
            ${this.tags
              .split(',')
              .map(
                tag =>
                  `<span class="listing-card__tag">#${escapeHtml(tag.trim())}</span>`
              )
              .join(' ')}
          </div>
        `
            : ''
        }
      </div>
    `;
  }

  private setupEventListeners(): void {
    // Tabs, accordion, relay selector, footer toolbar (shared editor chrome)
    setupEditorChrome({
      container: this.container,
      relaySelector: this.relaySelector,
      toolbar: this.toolbar,
      onTabSwitch: tabId => this.switchTab(tabId as TabMode),
    });

    // Fields
    this.setupFieldListeners();

    // Paste-to-upload into the listing description.
    const pasteTarget = this.container.querySelector(
      '.listing-editor-content'
    ) as HTMLElement | null;
    if (pasteTarget)
      setupPasteUpload(
        pasteTarget,
        files => void this.toolbar?.handleFileUpload(files)
      );

    // Mention autocomplete
    this.mentionAutocomplete = new MentionAutocomplete({
      textareaSelector: '.listing-editor-content',
      onMentionInserted: () => {},
    });
    this.mentionAutocomplete.init();

    // Publish
    this.container
      .querySelector('[data-action="publish"]')
      ?.addEventListener('click', () => this.handlePublish());

    // Image management
    this.setupImageHandlers();

    // Auto-generate slug from title (only in create mode)
    if (!this.isEditMode) {
      const titleInput = this.container.querySelector(
        '[data-field="title"]'
      ) as HTMLInputElement;
      titleInput?.addEventListener('blur', () => {
        if (this.title && !this.identifier.includes('-')) {
          this.identifier = ListingService.generateIdentifier(this.title);
          const identifierInput = this.container.querySelector(
            '[data-field="identifier"]'
          ) as HTMLInputElement;
          if (identifierInput) identifierInput.value = this.identifier;
        }
      });
    }
  }

  private setupFieldListeners(): void {
    const fields = this.container.querySelectorAll('[data-field]');
    fields.forEach(field => {
      const eventType = field.tagName === 'SELECT' ? 'change' : 'input';
      field.addEventListener(eventType, e => {
        const target = e.target as
          | HTMLInputElement
          | HTMLTextAreaElement
          | HTMLSelectElement;
        const fieldName = target.dataset.field;

        switch (fieldName) {
          case 'title':
            this.title = target.value;
            break;
          case 'content':
            this.content = target.value;
            break;
          case 'summary':
            this.summary = target.value;
            break;
          case 'price':
            this.price = target.value;
            break;
          case 'location':
            this.location = target.value;
            break;
          case 'tags':
            this.tags = target.value;
            break;
          case 'identifier':
            this.identifier = target.value;
            break;
        }

        this.updateButtonStates();
      });
    });

    this.mountPriceDropdowns();
  }

  /**
   * Mount the currency + frequency NnDropdowns into their slots.
   * Re-runs after every renderEditMode() (initial + tab-switch back to
   * edit), so destroy any previous instances first to avoid leaks.
   */
  private mountPriceDropdowns(): void {
    this.currencyDropdown?.destroy();
    this.frequencyDropdown?.destroy();
    this.statusDropdown?.destroy();

    const currencyMount = this.container.querySelector<HTMLElement>(
      '[data-currency-mount]'
    );
    if (currencyMount) {
      this.currencyDropdown = new NnDropdown({
        options: CURRENCY_OPTIONS,
        selectedValue: this.priceCurrency,
        onChange: value => {
          this.priceCurrency = value;
          this.updateButtonStates();
        },
      });
      currencyMount.appendChild(this.currencyDropdown.getElement());
    }

    const frequencyMount = this.container.querySelector<HTMLElement>(
      '[data-frequency-mount]'
    );
    if (frequencyMount) {
      this.frequencyDropdown = new NnDropdown({
        options: FREQUENCY_OPTIONS.map(o => ({ ...o, label: _(o.label) })),
        selectedValue: this.priceFrequency,
        onChange: value => {
          this.priceFrequency = value;
          this.updateButtonStates();
        },
      });
      frequencyMount.appendChild(this.frequencyDropdown.getElement());
    }

    const statusMount = this.container.querySelector<HTMLElement>(
      '[data-status-mount]'
    );
    if (statusMount) {
      this.statusDropdown?.destroy();
      this.statusDropdown = new NnDropdown({
        options: STATUS_VALUES.map(value => ({
          value,
          label: _(STATUS_LABELS[value] ?? value),
        })),
        selectedValue: this.status,
        onChange: value => {
          this.status = value;
          this.updateButtonStates();
        },
      });
      statusMount.appendChild(this.statusDropdown.getElement());
    }
  }

  private setupImageHandlers(): void {
    // Remove image buttons
    this.container.querySelectorAll('[data-remove-image]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.preventDefault();
        const index = parseInt(
          (e.currentTarget as HTMLElement).dataset.removeImage || '0'
        );
        this.images.splice(index, 1);
        this.refreshImageList();
      });
    });

    // Add image from URL
    this.container
      .querySelector('[data-action="add-image-url"]')
      ?.addEventListener('click', () => {
        const input = this.container.querySelector(
          '[data-field="image-url"]'
        ) as HTMLInputElement;
        const url = input?.value.trim();
        if (url && url.startsWith('http')) {
          this.images.push(url);
          input.value = '';
          this.refreshImageList();
        }
      });

    // Upload image
    const uploadBtn = this.container.querySelector(
      '[data-action="upload-image"]'
    );
    const fileInput = this.container.querySelector(
      '[data-image-file]'
    ) as HTMLInputElement;

    uploadBtn?.addEventListener('click', () => {
      if (!this.isImageUploading) fileInput?.click();
    });

    fileInput?.addEventListener('change', async e => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (file) {
        await this.handleImageUpload(file);
        (e.target as HTMLInputElement).value = '';
      }
    });
  }

  private async handleImageUpload(file: File): Promise<void> {
    if (!file.type.startsWith('image/') || this.isImageUploading) return;

    this.isImageUploading = true;
    const uploadBtn = this.container.querySelector(
      '[data-action="upload-image"]'
    ) as HTMLButtonElement;
    if (uploadBtn) uploadBtn.disabled = true;

    try {
      const api = this.mediaApi.get();
      if (!api) return;

      const result = await api.uploadFile(file);
      if (result.success && result.url) {
        this.images.push(result.url);
        this.refreshImageList();
      }
    } catch (error) {
      this.systemLogger.error(
        'ListingEditorView',
        'Image upload failed:',
        error
      );
    } finally {
      this.isImageUploading = false;
      if (uploadBtn) uploadBtn.disabled = false;
    }
  }

  private refreshImageList(): void {
    const listEl = this.container.querySelector('.listing-editor__image-list');
    if (!listEl) return;

    listEl.innerHTML = this.images
      .map(
        (url, i) => `
      <div class="listing-editor__image-item" data-index="${i}">
        <img src="${escapeHtmlAttr(url)}" alt="" />
        <button type="button" class="btn-icon listing-editor__image-remove" data-remove-image="${i}" title="${_('Remove')}">
          <svg width="14" height="14"><use href="#icon-close"/></svg>
        </button>
      </div>
    `
      )
      .join('');

    // Re-bind remove handlers
    listEl.querySelectorAll('[data-remove-image]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.preventDefault();
        const index = parseInt(
          (e.currentTarget as HTMLElement).dataset.removeImage || '0'
        );
        this.images.splice(index, 1);
        this.refreshImageList();
      });
    });
  }

  private switchTab(tab: TabMode): void {
    if (tab === this.currentTab) return;
    this.currentTab = tab;

    switchTab(this.container, tab);

    const body = this.container.querySelector('.article-editor__body');
    if (body) {
      if (tab === 'edit') {
        body.innerHTML = this.renderEditMode();
        this.setupFieldListeners();
        this.setupImageHandlers();
        if (this.mentionAutocomplete) this.mentionAutocomplete.destroy();
        this.mentionAutocomplete = new MentionAutocomplete({
          textareaSelector: '.listing-editor-content',
          onMentionInserted: () => {},
        });
        this.mentionAutocomplete.init();
      } else {
        body.innerHTML = this.renderPreviewMode();
      }
    }
  }

  private updateButtonStates(): void {
    const isValid =
      this.title.trim().length > 0 &&
      this.price.trim().length > 0 &&
      this.priceCurrency.trim().length > 0 &&
      this.selectedRelays.size > 0;

    const publishBtn = this.container.querySelector(
      '[data-action="publish"]'
    ) as HTMLButtonElement;
    if (publishBtn) publishBtn.disabled = !isValid || this.isPublishing;
  }

  private insertAtCursor(text: string): void {
    const textarea = this.container.querySelector(
      '.listing-editor-content'
    ) as HTMLTextAreaElement;
    if (!textarea) return;
    this.content = insertTextAtCursor(textarea, this.content, text);
    this.updateButtonStates();
  }

  private handleMediaUploaded(url: string): void {
    const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(url);
    this.insertAtCursor(isImage ? `\n![](${url})\n` : `\n${url}\n`);
  }

  private async handlePublish(): Promise<void> {
    if (!AuthGuard.requireAuth('publish a listing')) return;
    if (this.isPublishing) return;

    this.isPublishing = true;
    this.updateButtonStates();

    const btn = this.container.querySelector(
      '[data-action="publish"]'
    ) as HTMLButtonElement;
    const originalText = btn?.textContent || '';
    if (btn)
      btn.textContent = this.isEditMode ? _('Updating...') : _('Publishing...');

    try {
      const topics = this.tags
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);

      const options: Parameters<typeof this.listingService.publishListing>[0] =
        {
          title: this.title,
          content: this.content,
          identifier:
            this.identifier || ListingService.generateIdentifier(this.title),
          price: this.price,
          priceCurrency: this.priceCurrency,
          relays: Array.from(this.selectedRelays),
        };

      if (this.summary) options.summary = this.summary;
      if (this.images.length > 0) options.images = this.images;
      if (this.priceFrequency) options.priceFrequency = this.priceFrequency;
      if (this.location) options.location = this.location;
      if (this.status !== 'active') options.status = this.status;
      if (topics.length > 0) options.topics = topics;

      const naddr = await this.listingService.publishListing(options);

      if (naddr) {
        ModuleLoader.getInstance()
          .getApi<ProfileModuleApi>('profile')
          ?.invalidateCarouselCacheForCurrentUser();
        if (this.onClose) this.onClose(naddr);
        else this.router.navigate(`/listing/${naddr}`);
      }
    } finally {
      this.isPublishing = false;
      if (btn) btn.textContent = originalText;
      this.updateButtonStates();
    }
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    if (this.relaySelector) {
      this.relaySelector.destroy();
      this.relaySelector = null;
    }
    if (this.toolbar) {
      this.toolbar.destroy();
      this.toolbar = null;
    }
    if (this.mentionAutocomplete) {
      this.mentionAutocomplete.destroy();
      this.mentionAutocomplete = null;
    }
    if (this.currencyDropdown) {
      this.currencyDropdown.destroy();
      this.currencyDropdown = null;
    }
    if (this.frequencyDropdown) {
      this.frequencyDropdown.destroy();
      this.frequencyDropdown = null;
    }
    if (this.statusDropdown) {
      this.statusDropdown.destroy();
      this.statusDropdown = null;
    }
    this.container.innerHTML = '';
  }
}
