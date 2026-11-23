/**
 * ArticleEditorView Component
 * Full-page editor for creating and publishing long-form articles (NIP-23)
 *
 * Features:
 * - Edit/Preview tabs
 * - Markdown content with preview
 * - Markdown formatting toolbar (bold, italic, heading, quote, image)
 * - Cover image upload + URL input
 * - Media upload & emoji picker (via PostEditorToolbar)
 * - Relay selector
 * - Save as Draft (kind 30024) or Publish (kind 30023)
 * - Unsaved changes confirmation on back navigation and tab close
 */

import { View } from './View';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import { _ } from '../../i18n';
import { Router } from '../../services/Router';

/** Optional exit seam: Focus UI (v2) closes the composer column instead of a classic router navigation. */
export interface ArticleEditorViewOptions {
  /**
   * Called on back-button exit (no arg, after the unsaved-changes dialog)
   * and on publish success (with the new article's naddr — the surface
   * opens the published article as its detail).
   */
  onClose?: (naddr?: string) => void;
  /**
   * Button chrome ('v1' classic .btn system default | 'v2' btn-v2
   * molecule — composerShared parity: outline passive, filled primary).
   * The v2 focus surface passes 'v2'; classic mounts keep the glass
   * buttons.
   */
  chrome?: 'v1' | 'v2';
}
import { NavigationDispatcher } from '../../services/NavigationDispatcher';
// ArticleService accessed via articles module API
import { RelayConfig } from '../../services/RelayConfig';
import { AuthGuard } from '../../services/AuthGuard';
import { loadEditorRelayConfig } from '../../helpers/editorRelayConfig';
import { insertTextAtCursor } from '../../helpers/insertTextAtCursor';
import { SystemLogger } from '../../services/SystemLogger';
import { RelaySelector } from '../post/RelaySelector';
import { PostEditorToolbar } from '../post/PostEditorToolbar';
import { setupPasteUpload } from '../../helpers/pasteUpload';
import { MentionAutocomplete } from '../mentions/MentionAutocomplete';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { MediaModuleApi } from '../../modules/media/contracts';
import type { ProfileModuleApi } from '../../modules/profile/contracts';
import type {
  ArticlesModuleApi,
  ArticleOptions,
} from '../../modules/articles/contracts';
import { ModalService } from '../../services/ModalService';
import { marked } from 'marked';
import { switchTab } from '../../helpers/TabsHelper';
import {
  setupEditorChrome,
  createEditorRelaySelector,
} from '../post/editorChrome';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { FullscreenOverlay } from '../ui/FullscreenOverlay';
import { MarkdownToolbar } from '../ui/MarkdownToolbar';
import { npubToUsername } from '../../helpers/npubToUsername';
import {
  upgradeInlineMentions,
  setupUserMentionHandlers,
} from '../../helpers/UserMentionHelper';
import { upgradeArticleImages } from '../../helpers/upgradeArticleImages';
import { extractQuotedReferences } from '../../helpers/extractQuotedReferences';
import {
  formatQuotedReferences,
  type QuotedReference,
} from '../../helpers/formatQuotedReferences';
import { unwrapSolitaryParagraph } from '../../helpers/unwrapSolitaryParagraph';
import { processFootnotes } from '../../helpers/processFootnotes';
import { sanitizeArticleHtml } from '../../helpers/sanitizeUserHtml';
import { ContentProcessor } from '../../services/ContentProcessor';
import { QuotedNoteRenderer } from '../ui/note-rendering/QuotedNoteRenderer';
import { ArticlePreviewRenderer } from '../ui/note-rendering/ArticlePreviewRenderer';
import { isScheduledPostsEnabled } from '../../addons/scheduled-posts/index';
import { Switch } from '../ui/Switch';
import { ToastService } from '../../services/ToastService';
import { diagLog } from '../../services/DiagnosticLogger';
import {
  RECIPE_DISCOVERY_TAG,
  RECIPE_TEMPLATE_MARKDOWN,
  RECIPE_TOPIC_SUGGESTIONS,
  missingRecipeSections,
} from '../../helpers/recipeTemplate';

type TabMode = 'edit' | 'preview';

interface EditorSnapshot {
  title: string;
  content: string;
  summary: string;
  image: string;
  tags: string;
  publishedAt: number | null;
}

export class ArticleEditorView extends View {
  private container: HTMLElement;
  private router: Router;
  private articlesApi = new LazyModuleApi<ArticlesModuleApi>('articles');
  private relayConfig: RelayConfig;
  private systemLogger: SystemLogger;
  private mediaApi = new LazyModuleApi<MediaModuleApi>('media');

  // Sub-components
  private relaySelector: RelaySelector | null = null;
  private toolbar: PostEditorToolbar | null = null;
  private mentionAutocomplete: MentionAutocomplete | null = null;

  // State
  private currentTab: TabMode = 'edit';
  private title: string = '';
  private content: string = '';
  private summary: string = '';
  private image: string = '';
  private tags: string = '';
  private identifier: string = '';
  private selectedRelays: Set<string> = new Set();
  private availableRelays: string[] = [];
  private isTestMode: boolean = false;
  private isPublishing: boolean = false;
  private isCoverUploading: boolean = false;
  private isEditMode: boolean = false;
  private isDraftMode: boolean = false;
  private editPubkey: string = '';
  private publishedAt: number | null = null;
  // Recipe mode (zap.cooking-compatible recipe article): injects the
  // discovery tag on publish and offers the recipe Markdown template.
  private isRecipeMode: boolean = false;
  private recipeSwitch: Switch | null = null;
  private fullscreenOverlay: FullscreenOverlay | null = null;
  private previewQuotedRefs: QuotedReference[] = [];

  // Shared Markdown formatting toolbar (main editor + focus mode)
  private readonly mdToolbar: MarkdownToolbar;
  private focusMdToolbar: MarkdownToolbar | null = null;

  // Dirty-state tracking
  private snapshot: EditorSnapshot = {
    title: '',
    content: '',
    summary: '',
    image: '',
    tags: '',
    publishedAt: null,
  };
  private beforeUnloadHandler = (e: BeforeUnloadEvent): void => {
    if (this.isDirty()) {
      e.preventDefault();
    }
  };
  /** True once an exit path (back/publish) is on its way — confirmBack no longer vetoes (see NewNoteView's closing flag). */
  private exiting = false;

  /** Exit via the v2 seam (onClose) or the classic navigation stack. */
  private exitEditor(naddr?: string): void {
    this.exiting = true;
    if (this.onClose) this.onClose(naddr);
    else if (naddr) this.router.navigate(`/article/${naddr}`);
    else NavigationDispatcher.goBack();
  }

  /**
   * Surface-back veto (v2): an unsaved-changes dialog defers the exit —
   * same contract as the note composer's confirmBack.
   */
  confirmBack(): boolean {
    if (this.exiting || !this.isDirty()) return true;
    queueMicrotask(() => void this.handleBack());
    return false;
  }

  private readonly onClose: ((naddr?: string) => void) | null;

  constructor(
    editNaddr?: string,
    private options?: ArticleEditorViewOptions
  ) {
    super();
    this.onClose = options?.onClose ?? null;
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--article-editor';
    this.router = Router.getInstance();
    this.relayConfig = RelayConfig.getInstance();
    this.systemLogger = SystemLogger.getInstance();

    // Main-editor Markdown toolbar — operates on the content textarea; the
    // existing input listener keeps this.content + button states in sync.
    this.mdToolbar = new MarkdownToolbar({
      getTextarea: () =>
        this.container.querySelector(
          '.article-editor-content'
        ) as HTMLTextAreaElement | null,
      onImageUpload: file => this.uploadContentImage(file),
    });

    // Generate initial identifier
    this.identifier = this.articlesApi.get()?.generateIdentifier() ?? '';

    this.loadRelayConfiguration();

    if (editNaddr) {
      this.isEditMode = true;
      void this.loadExistingArticle(editNaddr);
    } else {
      this.render();
    }
  }

  /**
   * Load existing article for editing
   */
  private async loadExistingArticle(naddr: string): Promise<void> {
    // Show loading state
    this.container.innerHTML = `
        <div class="back-padder focus-flow-root">
        <div class="article-view-loading">
          <div class="loading-spinner"></div>
          <p>${_('Loading article...')}</p>
        </div>
    
        </div>
    `;

    try {
      this.systemLogger.info(
        'ArticleEditorView',
        `Loading article: ${naddr.slice(0, 30)}...`
      );
      const event =
        (await this.articlesApi.get()?.fetchAddressableEvent(naddr)) ?? null;

      if (!event) {
        this.systemLogger.error(
          'ArticleEditorView',
          'Article not found on relays'
        );
        this.container.innerHTML = `<div class="article-view-error"><p>${_('Article not found')}</p></div>`;
        return;
      }

      // Extract metadata and pre-fill fields
      const metadata = this.articlesApi
        .get()
        ?.extractArticleMetadata(event) ?? {
        title: '',
        image: '',
        summary: '',
        publishedAt: 0,
        identifier: '',
        topics: [],
      };
      this.title = metadata.title;
      this.content = event.content;
      this.summary = metadata.summary;
      this.image = metadata.image;
      this.identifier = metadata.identifier;
      this.tags = metadata.topics.join(', ');
      this.publishedAt = metadata.publishedAt;
      this.isDraftMode = event.kind === 30024;
      this.editPubkey = event.pubkey;

      this.systemLogger.info(
        'ArticleEditorView',
        `Article loaded: "${metadata.title}"`
      );
      this.render();
    } catch (error) {
      this.systemLogger.error(
        'ArticleEditorView',
        `Failed to load article: ${String(error)}`
      );
      this.container.innerHTML = `<div class="article-view-error"><p>${_('Failed to load article')}</p></div>`;
    }
  }

  /**
   * Load relay configuration
   */
  private loadRelayConfiguration(): void {
    const cfg = loadEditorRelayConfig(this.relayConfig);
    this.isTestMode = cfg.isTestMode;
    this.availableRelays = cfg.availableRelays;
    this.selectedRelays = cfg.selectedRelays;
  }

  /**
   * Save a snapshot of the current editor state for dirty-checking
   */
  private saveSnapshot(): void {
    this.snapshot = {
      title: this.title,
      content: this.content,
      summary: this.summary,
      image: this.image,
      tags: this.tags,
      publishedAt: this.publishedAt,
    };
  }

  /**
   * Check if the editor has unsaved changes compared to the snapshot
   */
  private isDirty(): boolean {
    return (
      this.title !== this.snapshot.title ||
      this.content !== this.snapshot.content ||
      this.summary !== this.snapshot.summary ||
      this.image !== this.snapshot.image ||
      this.tags !== this.snapshot.tags ||
      this.publishedAt !== this.snapshot.publishedAt
    );
  }

  /**
   * Render the editor view
   */
  /**
   * Button classes by role and chrome: v2 surfaces speak the btn-v2
   * molecule (composerShared parity — outline passive, filled primary);
   * classic mounts keep the v1 glass .btn system. Sizes are each
   * system's own (btn--medium is v1-only).
   */
  private btnClasses(kind: 'passive' | 'primary' | 'danger'): string {
    if (this.options?.chrome === 'v2') {
      return kind === 'primary'
        ? 'btn-v2 btn-v2--filled'
        : 'btn-v2 btn-v2--outline';
    }
    if (kind === 'danger') return 'btn btn--danger btn--medium';
    if (kind === 'primary') return 'btn';
    return 'btn btn--passive btn--medium';
  }

  private render(): void {
    // Create relay selector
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

    // Create toolbar (no poll button for articles). v2: bare render (the
    // footer row hosts the icons directly — no .post-note-toolbar
    // wrapper) + the note-composer circle molecule + the schedule icon
    // joins the row. The schedule click keeps the editor's own handler.
    this.toolbar = new PostEditorToolbar({
      onMediaUploaded: url => this.handleMediaUploaded(url),
      onEmojiSelected: emoji => this.handleEmojiSelected(emoji),
      textareaSelector: '.article-editor-content',
      showPoll: false,
      ...(this.options?.chrome === 'v2'
        ? {
            chrome: 'v2' as const,
            bare: true,
            showSchedule: isScheduledPostsEnabled(),
            onScheduleClick: () => this.handleSchedulePublish(),
          }
        : {}),
    });

    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
      <div class="article-editor">
        ${
          this.options?.chrome === 'v2'
            ? // v2: no in-content header — the fv-header carries the title
              // and the Back action (with the confirmBack veto); the h1 +
              // Back pill would be v1 chrome duplication.
              ''
            : `
        <header class="l-spread">
          <h1>${this.isEditMode ? _('Edit Article') : _('Write Article')}</h1>
          <button class="${this.btnClasses('passive')}" data-action="back">${_('Back')}</button>
        </header>
        `
        }

        <div class="article-editor__toolbar">
          <!-- data-tabs-collapse: short labels always fit the fit-check,
               the forced collapse buys the typing area on phone (composer
               parity, composerShared.composerTabsHtml). -->
          <div class="tabs" data-tabs-collapse="phone">
            <button class="tab tab--active" data-tab="edit">${_('Edit')}</button>
            <button class="tab" data-tab="preview">${_('Preview')}</button>
          </div>
          <button class="${this.btnClasses('passive')}" data-action="enter-focus" title="${_('Distraction-free writing (Esc to exit)')}">${_('Focus mode')}</button>
          ${this.options?.chrome === 'v2' ? '' : this.relaySelector.render()}
        </div>

        ${
          this.options?.chrome === 'v2'
            ? // v2: the v1 glass section box is gone — the content sits
              // directly on the column slot; the bare data hook keeps the
              // tab switch working.
              `<div data-article-editor-body>${this.renderEditMode()}</div>`
            : `<div class="article-editor__body section">${this.renderEditMode()}</div>`
        }

        ${
          this.options?.chrome === 'v2'
            ? // v2: ONE split footer row — the icon row (toolbar root,
              // still the component's JS anchor) groups left, the action
              // buttons group right in a bare div (l-row--split
              // contract: exactly one element per side).
              `<footer class="article-editor__footer l-row--split">
          <div data-editor-toolbar-host>${this.toolbar.render()}</div>
          <div data-article-editor-actions>
            ${this.isDraftMode ? `<button class="${this.btnClasses('danger')}" data-action="delete-draft">${_('Delete Draft')}</button>` : ''}
            <button class="${this.btnClasses('passive')}" data-action="save-draft">${_('Save Draft')}</button>
            <button class="${this.btnClasses('primary')}" data-action="publish">${this.isEditMode ? _('Update') : _('Publish')}</button>
          </div>
        </footer>`
            : `<footer class="article-editor__footer">
          ${this.toolbar.render()}
          <div class="article-editor__actions">
            ${this.isDraftMode ? `<button class="${this.btnClasses('danger')}" data-action="delete-draft">${_('Delete Draft')}</button>` : ''}
            <button class="${this.btnClasses('passive')}" data-action="save-draft">${_('Save Draft')}</button>
            ${isScheduledPostsEnabled() ? `<button class="${this.btnClasses('passive')}" data-action="schedule-publish">${_('Schedule Publish')}</button>` : ''}
            <button class="${this.btnClasses('primary')}" data-action="publish">${this.isEditMode ? _('Update') : _('Publish')}</button>
          </div>
        </footer>`
        }
      </div>
      </div>
    `;

    // v2: the relay globe joins the toolbar icon row as its 4th icon
    // (note-composer parity — NewNoteView mounts the same way). The
    // host is the bare toolbar cluster (data hook — no
    // .post-note-toolbar wrapper exists in v2). setupEditorChrome below
    // wires everything via the same hook.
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
    this.saveSnapshot();
  }

  /**
   * Render Markdown formatting toolbar
   */
  /**
   * Render edit mode content
   */
  private renderEditMode(): string {
    return `
      <div class="form__row">
          <label for="article-title">${_('Title')}</label>
          <input
            type="text"
            id="article-title"
            class="input input--title"
            placeholder="${_('Article title...')}"
            value="${escapeHtml(this.title)}"
            data-field="title"
          />
        </div>

        <div class="form__row">
          <label for="article-content">${_('Content (Markdown)')}</label>
          ${this.mdToolbar.render()}
          <textarea
            id="article-content"
            class="textarea textarea--large article-editor-content"
            placeholder="${_('Write your article in Markdown...')}"
            data-field="content"
          >${escapeHtml(this.content)}</textarea>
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
              <label for="article-image">${_('Cover Image')}</label>
              <div class="article-editor__cover-input">
                <input
                  type="text"
                  id="article-image"
                  class="input"
                  placeholder="${_('https://... or upload')}"
                  value="${escapeHtml(this.image)}"
                  data-field="image"
                />
                <button type="button" class="article-editor__upload-btn" data-action="upload-cover" title="${_('Upload image')}">
                  <svg width="18" height="18"><use href="#icon-upload"/></svg>
                </button>
                <input type="file" accept="image/*" class="article-editor__cover-file" data-cover-file style="display: none;" />
              </div>
            </div>

            <div class="form__row">
              <label for="article-summary">${_('Summary')}</label>
              <textarea
                id="article-summary"
                class="textarea textarea--small"
                placeholder="${_('Brief description of your article...')}"
                data-field="summary"
              >${escapeHtml(this.summary)}</textarea>
            </div>

            <div class="form__row">
              <label for="article-tags">${_('Tags')}</label>
              <input
                type="text"
                id="article-tags"
                class="input"
                placeholder="${_('nostr, bitcoin, technology (comma separated)')}"
                value="${escapeHtml(this.tags)}"
                data-field="tags"
              />
            </div>

            <div class="article-editor__recipe" data-recipe-block>
              <div data-recipe-switch></div>
              <p class="form__note">
                ${_('Publish as a recipe: adds the <code>zapcooking</code> tag so recipe clients list this article. Content should follow the recipe template (Details / Ingredients / Directions).')}
              </p>
              <p class="l-row--right">
                <button
                  type="button"
                  class="${this.btnClasses('passive')}"
                  data-action="insert-recipe-template"
                  disabled
                >
                  ${_('Insert recipe template')}
                </button>
              </p>
              <div class="article-editor__recipe-tags" data-recipe-tags hidden>
                <span class="article-editor__recipe-tags-label">
                  ${_('Discovery tags')}
                  <span class="form__note">(${_('click to add to Tags')})</span>
                </span>
                <div class="article-editor__recipe-chips" data-recipe-chips>
                  ${RECIPE_TOPIC_SUGGESTIONS.map(
                    tag =>
                      `<button type="button" class="btn btn--mini btn--secondary" data-recipe-topic="${escapeHtmlAttr(tag)}">${escapeHtml(tag)}</button>`
                  ).join('')}
                </div>
              </div>
            </div>

            <div class="form__row">
              <label>
                ${_('Published at')}
                <span class="form__note">(${_("set a past date for older articles you're re-publishing")})</span>
              </label>
              <div class="l-spread">
                <span data-published-at-label>${this.renderPublishedAtLabel()}</span>
                <div>
                  <button type="button" class="${this.btnClasses('passive')}" data-action="pick-published-at">${_('Pick date')}</button>
                  ${this.publishedAt ? `<button type="button" class="${this.btnClasses('passive')}" data-action="clear-published-at">${_('Reset')}</button>` : ''}
                </div>
              </div>
            </div>

            <div class="form__row">
              <label for="article-identifier">
                ${_('Slug / Identifier')}
                <span class="form__note">(${_("auto-generated, change only if you know what you're doing")})</span>
              </label>
              <input
                type="text"
                id="article-identifier"
                class="input"
                placeholder="my-article-slug"
                value="${escapeHtml(this.identifier)}"
                data-field="identifier"
                title="${_('Unique identifier for this article. Changing this after publishing creates a new article instead of updating.')}"
              />
            </div>
          </div>
        </section>
    `;
  }

  private renderPublishedAtLabel(): string {
    if (!this.publishedAt) return `<em>${_('Now (on publish)')}</em>`;
    const date = new Date(this.publishedAt * 1000);
    return date.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }

  private refreshPublishedAtUI(): void {
    const label = this.container.querySelector('[data-published-at-label]');
    if (label) label.innerHTML = this.renderPublishedAtLabel();
    // Re-render the whole row's actions so the Reset button toggles correctly
    const row = this.container.querySelector(
      '[data-action="pick-published-at"]'
    )?.parentElement;
    if (row) {
      const hasReset = !!row.querySelector(
        '[data-action="clear-published-at"]'
      );
      if (this.publishedAt && !hasReset) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = this.btnClasses('passive');
        btn.dataset.action = 'clear-published-at';
        btn.textContent = _('Reset');
        btn.addEventListener('click', () => this.handleClearPublishedAt());
        row.appendChild(btn);
      } else if (!this.publishedAt && hasReset) {
        row.querySelector('[data-action="clear-published-at"]')?.remove();
      }
    }
  }

  private async handlePickPublishedAt(): Promise<void> {
    const { pickDate } = await import('../../helpers/datePickerModal');
    const picked = await pickDate({
      title: _('Published at'),
      initial: this.publishedAt
        ? new Date(this.publishedAt * 1000)
        : new Date(),
      max: new Date(),
      confirmLabel: _('Set date'),
    });
    if (!picked) return;
    this.publishedAt = Math.floor(picked.getTime() / 1000);
    this.refreshPublishedAtUI();
    this.updateButtonStates();
  }

  private handleClearPublishedAt(): void {
    this.publishedAt = null;
    this.refreshPublishedAtUI();
    this.updateButtonStates();
  }

  /**
   * Render preview mode content
   */
  private renderPreviewMode(): string {
    const htmlContent = this.renderMarkdownContent(this.content);

    return `
      <div class="article-editor__preview">
        ${this.image ? `<img src="${escapeHtmlAttr(this.image)}" alt="${escapeHtml(this.title)}" class="article-editor__preview-image" />` : ''}
        <h1 class="article-editor__preview-title">${escapeHtml(this.title) || 'Untitled'}</h1>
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
                  `<span class="article-editor__preview-tag">#${escapeHtml(tag.trim())}</span>`
              )
              .join('')}
          </div>
        `
            : ''
        }
      </div>
    `;
  }

  /**
   * Setup event listeners
   */
  private setupEventListeners(): void {
    // Back button
    const backBtn = this.container.querySelector('[data-action="back"]');
    backBtn?.addEventListener('click', () => this.handleBack());

    // Tabs, accordion, relay selector, footer toolbar (shared editor chrome)
    setupEditorChrome({
      container: this.container,
      relaySelector: this.relaySelector,
      toolbar: this.toolbar,
      onTabSwitch: tabId => this.switchTab(tabId as TabMode),
    });

    // Field inputs
    this.setupFieldListeners();

    // Recipe mode (zap.cooking-compatible recipe article)
    this.setupRecipeMode();

    // Paste-to-upload into the article body.
    const pasteTarget = this.container.querySelector(
      '.article-editor-content'
    ) as HTMLElement | null;
    if (pasteTarget)
      setupPasteUpload(
        pasteTarget,
        files => void this.toolbar?.handleFileUpload(files)
      );

    // Markdown toolbar
    this.setupMarkdownToolbar();

    // Cover image upload
    this.setupCoverUpload();

    // Mention autocomplete
    this.mentionAutocomplete = new MentionAutocomplete({
      textareaSelector: '.article-editor-content',
      onMentionInserted: (_npub, username) => {
        this.systemLogger.info(
          'ArticleEditorView',
          `Mention inserted: @${username}`
        );
      },
    });
    this.mentionAutocomplete.init();

    // Action buttons
    const saveDraftBtn = this.container.querySelector(
      '[data-action="save-draft"]'
    );
    saveDraftBtn?.addEventListener('click', () => this.handleSaveDraft());

    const publishBtn = this.container.querySelector('[data-action="publish"]');
    publishBtn?.addEventListener('click', () => this.handlePublish());

    const schedulePublishBtn = this.container.querySelector(
      '[data-action="schedule-publish"]'
    );
    schedulePublishBtn?.addEventListener('click', () =>
      this.handleSchedulePublish()
    );

    const deleteDraftBtn = this.container.querySelector(
      '[data-action="delete-draft"]'
    );
    deleteDraftBtn?.addEventListener('click', () => this.handleDeleteDraft());

    const focusBtn = this.container.querySelector(
      '[data-action="enter-focus"]'
    );
    focusBtn?.addEventListener('click', () => this.enterFocusMode());

    const pickPublishedAtBtn = this.container.querySelector(
      '[data-action="pick-published-at"]'
    );
    pickPublishedAtBtn?.addEventListener('click', () =>
      this.handlePickPublishedAt()
    );
    const clearPublishedAtBtn = this.container.querySelector(
      '[data-action="clear-published-at"]'
    );
    clearPublishedAtBtn?.addEventListener('click', () =>
      this.handleClearPublishedAt()
    );

    // Auto-generate slug from title (only for new articles, not when editing)
    if (!this.isEditMode) {
      const titleInput = this.container.querySelector(
        '[data-field="title"]'
      ) as HTMLInputElement;
      titleInput?.addEventListener('blur', () => {
        if (this.title && !this.identifier.includes('-')) {
          // Only auto-generate if identifier hasn't been customized
          this.identifier =
            this.articlesApi.get()?.generateIdentifier(this.title) ?? '';
          const identifierInput = this.container.querySelector(
            '[data-field="identifier"]'
          ) as HTMLInputElement;
          if (identifierInput) {
            identifierInput.value = this.identifier;
          }
        }
      });
    }

    // Unsaved changes: warn on browser tab close / reload
    window.addEventListener('beforeunload', this.beforeUnloadHandler);
  }

  /**
   * Setup Markdown toolbar event listeners
   */
  private setupMarkdownToolbar(): void {
    const root = this.container.querySelector(
      '.md-toolbar'
    ) as HTMLElement | null;
    if (root) this.mdToolbar.attach(root);
  }

  /**
   * Upload an image for the Markdown toolbar, returning its URL (or null).
   * Shared by the main editor and focus-mode toolbars.
   */
  private async uploadContentImage(file: File): Promise<string | null> {
    try {
      const mediaApi = this.mediaApi.get();
      if (!mediaApi) return null;
      const result = await mediaApi.uploadFile(file);
      if (result.success && result.url) {
        this.systemLogger.info(
          'ArticleEditorView',
          'Image uploaded and inserted'
        );
        return result.url;
      }
    } catch (_error) {
      this.systemLogger.error(
        'ArticleEditorView',
        'Image upload failed:',
        _error
      );
    }
    return null;
  }

  /**
   * Setup cover image upload
   */
  private setupCoverUpload(): void {
    const uploadBtn = this.container.querySelector(
      '[data-action="upload-cover"]'
    );
    const fileInput = this.container.querySelector(
      '[data-cover-file]'
    ) as HTMLInputElement;

    uploadBtn?.addEventListener('click', () => {
      if (!this.isCoverUploading) {
        fileInput?.click();
      }
    });

    fileInput?.addEventListener('change', async e => {
      const target = e.target as HTMLInputElement;
      const file = target.files?.[0];
      if (file) {
        await this.handleCoverUpload(file);
        target.value = '';
      }
    });
  }

  /**
   * Handle cover image upload
   */
  private async handleCoverUpload(file: File): Promise<void> {
    if (!file.type.startsWith('image/') || this.isCoverUploading) return;

    this.isCoverUploading = true;
    const uploadBtn = this.container.querySelector(
      '[data-action="upload-cover"]'
    ) as HTMLButtonElement;
    const imageInput = this.container.querySelector(
      '[data-field="image"]'
    ) as HTMLInputElement;

    // Show loading state
    if (uploadBtn) {
      uploadBtn.innerHTML = `
        <svg class="spin" width="18" height="18"><use href="#icon-spin-loader"/></svg>
      `;
      uploadBtn.disabled = true;
    }

    try {
      const mediaApi = this.mediaApi.get();
      if (!mediaApi) return;

      const result = await mediaApi.uploadFile(file);

      if (result.success && result.url) {
        this.image = result.url;
        if (imageInput) {
          imageInput.value = result.url;
        }
        this.systemLogger.info('ArticleEditorView', 'Cover image uploaded');
      }
    } catch (_error) {
      this.systemLogger.error(
        'ArticleEditorView',
        'Cover upload failed:',
        _error
      );
    } finally {
      this.isCoverUploading = false;
      if (uploadBtn) {
        uploadBtn.innerHTML = `
          <svg width="18" height="18"><use href="#icon-upload"/></svg>
        `;
        uploadBtn.disabled = false;
      }
    }
  }

  /**
   * Recipe mode: switch, template-insert button and discovery-tag chips.
   * Publishing itself only injects the tag (see submitArticle).
   */
  private setupRecipeMode(): void {
    const host = this.container.querySelector(
      '[data-recipe-switch]'
    ) as HTMLElement | null;
    const insertBtn = this.container.querySelector(
      '[data-action="insert-recipe-template"]'
    ) as HTMLButtonElement | null;
    const tagsBlock = this.container.querySelector(
      '[data-recipe-tags]'
    ) as HTMLElement | null;
    if (!host) return;

    this.recipeSwitch = new Switch({
      label: _('Recipe (zap.cooking)'),
      checked: this.isRecipeMode,
      onChange: checked => {
        this.isRecipeMode = checked;
        if (insertBtn) insertBtn.disabled = !checked;
        // Discovery tags only make sense in recipe mode — show/hide.
        if (tagsBlock) tagsBlock.hidden = !checked;
      },
    });
    host.innerHTML = this.recipeSwitch.render();
    this.recipeSwitch.setupEventListeners(host);

    insertBtn?.addEventListener('click', () => this.insertRecipeTemplate());

    // Discovery-tag chips: append to the Tags field (single write path —
    // set value + dispatch input so the field listener updates state).
    const tagsInput = this.container.querySelector(
      '[data-field="tags"]'
    ) as HTMLInputElement | null;
    const chips = this.container.querySelector('[data-recipe-chips]');
    chips?.addEventListener('click', e => {
      const btn = (e.target as HTMLElement).closest(
        '[data-recipe-topic]'
      ) as HTMLElement | null;
      const tag = btn?.dataset.recipeTopic;
      if (!tag || !tagsInput) return;
      const current = tagsInput.value
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
      if (current.some(t => t.toLowerCase() === tag.toLowerCase())) return;
      tagsInput.value = [...current, tag].join(', ');
      tagsInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  /**
   * Append the recipe Markdown skeleton (Details / Ingredients / Directions)
   * to the article body at the cursor position.
   */
  private insertRecipeTemplate(): void {
    const textarea = this.container.querySelector(
      '.article-editor-content'
    ) as HTMLTextAreaElement | null;
    if (!textarea) return;

    insertTextAtCursor(textarea, textarea.value, RECIPE_TEMPLATE_MARKDOWN);
    // Keep state in sync — programmatic inserts don't fire input events.
    this.content = textarea.value;
  }

  /**
   * Recipe-mode extras at publish time: inject the discovery tag into the
   * topic list and softly remind about what recipe clients expect
   * (never blocks — the article is valid NIP-23 either way).
   */
  private applyRecipeMode(topics: string[], isDraft: boolean): void {
    if (!this.isRecipeMode) return;

    if (!topics.some(t => t.toLowerCase() === RECIPE_DISCOVERY_TAG)) {
      topics.push(RECIPE_DISCOVERY_TAG);
    }

    if (isDraft) return;
    diagLog('system', 'Publishing article as recipe', {
      identifier: this.identifier,
      topics: topics.length,
    });
    if (!this.image) {
      ToastService.show(
        _('Recipe hint: add a cover image, recipe clients expect one.'),
        'warning'
      );
    }
    const missing = missingRecipeSections(this.content);
    if (missing.length > 0) {
      ToastService.show(
        _(
          'Recipe hint: add a %s section so recipe clients can parse it.',
          missing.join(_(' and '))
        ),
        'warning'
      );
    }
  }

  /**
   * Setup field input listeners
   */
  private setupFieldListeners(): void {
    const fields = this.container.querySelectorAll('[data-field]');
    fields.forEach(field => {
      field.addEventListener('input', e => {
        const target = e.target as HTMLInputElement | HTMLTextAreaElement;
        const fieldName = target.dataset.field;

        if (fieldName === 'title') this.title = target.value;
        else if (fieldName === 'content') this.content = target.value;
        else if (fieldName === 'summary') this.summary = target.value;
        else if (fieldName === 'image') this.image = target.value;
        else if (fieldName === 'tags') this.tags = target.value;
        else if (fieldName === 'identifier') this.identifier = target.value;

        this.updateButtonStates();
      });
    });
  }

  /**
   * Switch between edit/preview tabs
   */
  private switchTab(tab: TabMode): void {
    if (tab === this.currentTab) return;

    this.currentTab = tab;

    // Update tab buttons
    switchTab(this.container, tab);

    // Update body content (the v2 bare hook renders without the v1
    // section wrapper — see render()).
    const body = this.container.querySelector('[data-article-editor-body]');
    if (body) {
      if (tab === 'edit') {
        body.innerHTML = this.renderEditMode();
        this.setupFieldListeners();
        this.setupMarkdownToolbar();
        this.setupCoverUpload();

        // Re-init mention autocomplete
        if (this.mentionAutocomplete) {
          this.mentionAutocomplete.destroy();
        }
        this.mentionAutocomplete = new MentionAutocomplete({
          textareaSelector: '.article-editor-content',
          onMentionInserted: (_npub, _username) => {},
        });
        this.mentionAutocomplete.init();
      } else {
        body.innerHTML = this.renderPreviewMode();
        const previewContent = body.querySelector<HTMLElement>(
          '.article-editor__preview-content'
        );
        if (previewContent) {
          upgradeInlineMentions(previewContent);
          setupUserMentionHandlers(previewContent);
          upgradeArticleImages(previewContent);
          this.hydratePreviewQuotes(previewContent);
        }
      }
    }
  }

  /**
   * Update button states based on form validity
   */
  private updateButtonStates(): void {
    const hasTitle = this.title.trim().length > 0;
    const hasContent = this.content.trim().length > 0;
    const hasRelays = this.selectedRelays.size > 0;
    const isValid = hasTitle && hasContent && hasRelays;

    const publishBtn = this.container.querySelector(
      '[data-action="publish"]'
    ) as HTMLButtonElement;
    const saveDraftBtn = this.container.querySelector(
      '[data-action="save-draft"]'
    ) as HTMLButtonElement;

    if (publishBtn) {
      publishBtn.disabled = !isValid || this.isPublishing;
    }
    if (saveDraftBtn) {
      saveDraftBtn.disabled = !isValid || this.isPublishing;
    }
  }

  /**
   * Handle back navigation with unsaved changes confirmation
   */
  private async handleBack(): Promise<void> {
    if (!this.isDirty()) {
      this.exitEditor();
      return;
    }

    const discard = await ModalService.getInstance().confirm({
      title: _('Unsaved Changes'),
      message: _('You have unsaved changes. Discard them?'),
      confirmText: _('Discard'),
      cancelText: _('Keep Editing'),
      confirmDestructive: true,
    });

    if (discard) {
      this.exitEditor();
    }
  }

  /**
   * Insert text at the current cursor position in the content textarea
   */
  private insertAtCursor(text: string): void {
    const textarea = this.container.querySelector(
      '.article-editor-content'
    ) as HTMLTextAreaElement;
    if (!textarea) return;
    this.content = insertTextAtCursor(textarea, this.content, text);
    this.updateButtonStates();
  }

  /**
   * Handle media uploaded (from footer toolbar)
   */
  private handleMediaUploaded(url: string): void {
    const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(url);
    const insertion = isImage ? `\n![](${url})\n` : `\n${url}\n`;
    this.insertAtCursor(insertion);
  }

  /**
   * Handle emoji selected
   */
  private handleEmojiSelected(emoji: string): void {
    this.insertAtCursor(emoji);
  }

  /**
   * Handle save draft
   */
  private async handleSaveDraft(): Promise<void> {
    if (!AuthGuard.requireAuth('save a draft')) return;

    await this.submitArticle(true);
  }

  /**
   * Handle publish
   */
  private async handlePublish(): Promise<void> {
    if (!AuthGuard.requireAuth('publish an article')) return;

    await this.submitArticle(false);
  }

  /**
   * Handle schedule publish — pick date/time, then hand the article off to
   * the scheduler addon. Only available when the Scheduled Posts addon is on.
   */
  private async handleSchedulePublish(): Promise<void> {
    if (!AuthGuard.requireAuth('schedule an article')) return;
    if (this.isPublishing) return;

    const { pickDateTime } = await import('../../helpers/datePickerModal');
    const picked = await pickDateTime({
      title: _('Schedule Article'),
      initial: new Date(Date.now() + 60 * 60 * 1000),
      min: new Date(Date.now() + 60 * 1000),
      max: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      confirmLabel: _('Schedule'),
    });
    if (!picked) return;

    const scheduledAt = Math.floor(picked.getTime() / 1000);

    this.isPublishing = true;
    this.updateButtonStates();
    const btn = this.container.querySelector(
      '[data-action="schedule-publish"]'
    ) as HTMLButtonElement;
    const originalText = btn?.textContent || '';
    if (btn) btn.textContent = _('Scheduling...');

    try {
      const topics = this.tags
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
      const { scheduleArticle } = await import(
        '../../addons/scheduled-posts/scheduleArticle'
      );

      this.applyRecipeMode(topics, false);

      const naddr = await scheduleArticle({
        title: this.title,
        content: this.content,
        identifier:
          this.identifier ||
          this.articlesApi.get()?.generateIdentifier(this.title) ||
          '',
        relays: Array.from(this.selectedRelays),
        scheduledAt,
        ...(this.summary ? { summary: this.summary } : {}),
        ...(this.image ? { image: this.image } : {}),
        ...(topics.length > 0 ? { topics } : {}),
        ...(this.publishedAt ? { publishedAt: this.publishedAt } : {}),
      });

      if (naddr) {
        this.saveSnapshot();
        NavigationDispatcher.goBack();
      }
    } finally {
      this.isPublishing = false;
      if (btn) btn.textContent = originalText;
      this.updateButtonStates();
    }
  }

  /**
   * Handle delete draft via NIP-09
   */
  private async handleDeleteDraft(): Promise<void> {
    if (!AuthGuard.requireAuth('delete this draft')) return;

    const confirmed = await ModalService.getInstance().confirmNip09Delete(
      _('Delete Draft')
    );

    if (!confirmed) return;

    const { ModuleLoader } = await import('../../core/ModuleLoader');
    const postsApi =
      ModuleLoader.getInstance().getApi<
        import('../../modules/posts/contracts').PostsModuleApi
      >('posts');
    const coordinate = `30024:${this.editPubkey}:${this.identifier}`;
    const deleted = await (postsApi?.deleteByCoordinates([coordinate]) ??
      Promise.resolve(false));

    if (deleted) {
      this.saveSnapshot(); // Prevent unsaved changes warning
      NavigationDispatcher.goBack();
    }
  }

  /**
   * Submit article (draft or publish)
   */
  private async submitArticle(isDraft: boolean): Promise<void> {
    if (this.isPublishing) return;

    this.isPublishing = true;
    this.updateButtonStates();

    const btn = this.container.querySelector(
      isDraft ? '[data-action="save-draft"]' : '[data-action="publish"]'
    ) as HTMLButtonElement;
    const originalText = btn?.textContent || '';
    if (btn) {
      btn.textContent = isDraft ? _('Saving...') : _('Publishing...');
    }

    try {
      const topics = this.tags
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
      this.applyRecipeMode(topics, isDraft);

      const articleData: ArticleOptions = {
        title: this.title,
        content: this.content,
        identifier:
          this.identifier ||
          this.articlesApi.get()?.generateIdentifier(this.title) ||
          '',
        relays: Array.from(this.selectedRelays),
      };

      // Only add optional properties if they have values (exactOptionalPropertyTypes)
      if (this.summary) articleData.summary = this.summary;
      if (this.image) articleData.image = this.image;
      if (topics.length > 0) articleData.topics = topics;
      if (this.publishedAt) articleData.publishedAt = this.publishedAt;

      const naddr = isDraft
        ? ((await this.articlesApi.get()?.saveDraft(articleData)) ?? null)
        : ((await this.articlesApi.get()?.publishArticle(articleData)) ?? null);

      // After successful save, update snapshot so dirty-check won't trigger
      this.saveSnapshot();

      // Refresh the author's profile carousel cache so the new article/draft
      // shows immediately instead of waiting out the orchestrator TTL.
      if (naddr) {
        ModuleLoader.getInstance()
          .getApi<ProfileModuleApi>('profile')
          ?.invalidateCarouselCacheForCurrentUser();
      }

      if (naddr && !isDraft) {
        if (this.onClose) this.exitEditor(naddr);
        else this.router.navigate(`/article/${naddr}`);
      }
    } finally {
      this.isPublishing = false;
      if (btn) {
        btn.textContent = originalText;
      }
      this.updateButtonStates();
    }
  }

  /**
   * Render markdown content
   */
  private renderMarkdownContent(content: string): string {
    if (!content) {
      this.previewQuotedRefs = [];
      return `<p class="article-editor__preview-empty">${_('No content yet...')}</p>`;
    }

    try {
      marked.setOptions({
        breaks: true,
        gfm: true,
      });

      // Extract quoted nostr references before markdown parsing (NIP-27)
      const quotedReferences = extractQuotedReferences(
        content
      ) as QuotedReference[];
      this.previewQuotedRefs = quotedReferences;

      // Same pipeline as ArticleView.renderMarkdown: footnotes + sanitize with
      // the shared whitelist, so the preview shows exactly the published result.
      const { bodyMd, footnotesHtml } = processFootnotes(content);
      let html = sanitizeArticleHtml(
        (marked.parse(bodyMd) as string) + footnotesHtml
      );
      // Add rel for security - global handler in App.ts opens external links
      html = html.replace(/<a href=/g, '<a rel="noopener noreferrer" href=');

      if (quotedReferences.length > 0) {
        html = formatQuotedReferences(html, quotedReferences);
      }

      // Convert nostr:npub / nostr:nprofile mentions to profile links (same as ArticleView)
      const contentProcessor = ContentProcessor.getInstance();
      const profileResolver = (hexPubkey: string) => {
        const profile = contentProcessor.getNonBlockingProfile(hexPubkey);
        return profile
          ? {
              ...(profile.name !== undefined && { name: profile.name }),
              ...(profile.display_name !== undefined && {
                display_name: profile.display_name,
              }),
              ...(profile.picture !== undefined && {
                picture: profile.picture,
              }),
            }
          : null;
      };
      return npubToUsername(html, 'html-multi', profileResolver, {
        forceFullMode: true,
      });
    } catch (_err) {
      this.previewQuotedRefs = [];
      return `<p>${escapeHtml(content)}</p>`;
    }
  }

  /**
   * Replace quote-marker spans in the preview with actual quoted-note boxes.
   * Mirrors the hydration ArticleView does post-mount so Preview matches the
   * final render (including the collapsible Show More behavior).
   */
  private hydratePreviewQuotes(previewContent: HTMLElement): void {
    if (this.previewQuotedRefs.length === 0) return;

    const quotedNoteRenderer = QuotedNoteRenderer.getInstance();
    const articleRenderer = ArticlePreviewRenderer.getInstance();

    this.previewQuotedRefs.forEach(ref => {
      const marker = previewContent.querySelector(
        `.quote-marker[data-quote-ref="${CSS.escape(ref.fullMatch)}"]`
      );
      if (!marker) return;

      // Lift the marker out of a solitary <p> so the quote-box isn't block-in-<p>.
      unwrapSolitaryParagraph(marker);

      if (ref.type === 'addr') {
        articleRenderer.renderArticlePreview(
          ref.fullMatch,
          marker.parentElement!
        );
        marker.remove();
      } else {
        const skeleton = quotedNoteRenderer.createQuoteSkeleton();
        marker.replaceWith(skeleton);
        void quotedNoteRenderer.fetchAndRenderQuote(ref, skeleton, true);
      }
    });
  }

  /**
   * Get element
   */
  public getElement(): HTMLElement {
    return this.container;
  }

  private enterFocusMode(): void {
    if (this.fullscreenOverlay?.isMounted()) return;

    const body = document.createElement('div');
    body.className = 'article-editor-focus-body';

    // Focus-mode Markdown toolbar — same component, bound to the focus textarea.
    this.focusMdToolbar = new MarkdownToolbar({
      getTextarea: () =>
        body.querySelector(
          '[data-focus-field="content"]'
        ) as HTMLTextAreaElement | null,
      onImageUpload: file => this.uploadContentImage(file),
    });

    // The fields are identical in both chromes; v2 drops the v1 glass
    // section box — the content sits directly on the overlay body.
    const fields = `
      <div class="form__row">
        <label for="focus-title">${_('Title')}</label>
        <input type="text" id="focus-title" class="input input--title" placeholder="${_('Article title...')}" data-focus-field="title" />
      </div>
      <div class="form__row">
        <label for="focus-content">${_('Content (Markdown)')}</label>
        ${this.focusMdToolbar.render()}
        <textarea id="focus-content" class="textarea textarea--large" placeholder="${_('Write your article in Markdown...')}" data-focus-field="content"></textarea>
      </div>
    `;
    body.innerHTML =
      this.options?.chrome === 'v2'
        ? fields
        : `<section class="section">${fields}</section>`;

    const titleInput = body.querySelector(
      '[data-focus-field="title"]'
    ) as HTMLInputElement;
    const contentInput = body.querySelector(
      '[data-focus-field="content"]'
    ) as HTMLTextAreaElement;
    titleInput.value = this.title;
    contentInput.value = this.content;

    titleInput.addEventListener('input', () => {
      this.title = titleInput.value;
    });
    contentInput.addEventListener('input', () => {
      this.content = contentInput.value;
    });

    const focusToolbarRoot = body.querySelector(
      '.md-toolbar'
    ) as HTMLElement | null;
    if (focusToolbarRoot) this.focusMdToolbar.attach(focusToolbarRoot);

    this.fullscreenOverlay = new FullscreenOverlay({
      title: this.isEditMode ? 'Edit Article' : 'Write Article',
      exitLabel: 'Exit Focus Mode',
      body,
      onExit: () => {
        const realTitle = this.container.querySelector(
          '[data-field="title"]'
        ) as HTMLInputElement | null;
        const realContent = this.container.querySelector(
          '[data-field="content"]'
        ) as HTMLTextAreaElement | null;
        if (realTitle) {
          realTitle.value = this.title;
          realTitle.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (realContent) {
          realContent.value = this.content;
          realContent.dispatchEvent(new Event('input', { bubbles: true }));
        }
        this.focusMdToolbar?.destroy();
        this.focusMdToolbar = null;
        this.fullscreenOverlay = null;
      },
    });
    this.fullscreenOverlay.mount();
    contentInput.focus();
  }

  /**
   * Destroy view
   */
  public destroy(): void {
    window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    this.mdToolbar.destroy();
    this.focusMdToolbar?.destroy();
    this.focusMdToolbar = null;
    if (this.fullscreenOverlay) {
      this.fullscreenOverlay.unmount();
      this.fullscreenOverlay = null;
    }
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
    this.container.innerHTML = '';
  }
}
