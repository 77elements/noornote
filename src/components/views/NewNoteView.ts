/**
 * NewNoteView Component
 * Full-page note composer at /timeline/new-note — the flat replacement
 * for the classic note modal in the v2 Focus UI. Same elements in the
 * same arrangement as the modal composer (Edit/Preview/Drafts tabs,
 * relay selector, client tag, textarea, media strip, poll, toolbar,
 * NSFW, expiry, schedule hint, save-draft/post actions), reused via the
 * shared composer helpers and sub-components.
 *
 * Reply mode (options.reply): the flat replacement for the reply modal —
 * runs at /note/:ref/reply (v2 surface variant AND classic route). The
 * parent event renders in a window above the composer field; features
 * follow modal parity (media/emoji/GIF/NSFW yes, poll/schedule/client
 * tag/expiry no, NIP-22 comment switch for kind:1 parents). The parent
 * arrives prefetched via the composerHandoff one-shot or is fetched from
 * the URL ref (deep link / reload — nevent with hints, naddr, hex).
 *
 * Pre-fills (quoted reposts, shared images, highlights, opened drafts)
 * arrive through the composerHandoff one-shot (see helpers/composerHandoff.ts).
 * On post success / cancel the view reports back via the onClose callback
 * (wired by the focus surface to "return to the timeline").
 */

import { View } from './View';
import { _ } from '../../i18n';
import { ModuleLoader } from '../../core/ModuleLoader';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import type { PostsModuleApi } from '../../modules/posts/contracts';
import type { ReactionsModuleApi } from '../../modules/reactions/contracts';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { RelayConfig } from '../../services/RelayConfig';
import { Router } from '../../services/Router';
import { loadEditorRelayConfig } from '../../helpers/editorRelayConfig';
import { decodeEventReference } from '../../helpers/nip19';
import { encodeNeventWithHints } from '../../helpers/encodeNeventWithHints';
import { switchComposerTab } from '../../helpers/switchComposerTab';
import { SystemLogger } from '../../services/SystemLogger';
import { AuthService } from '../../services/AuthService';
import { AuthGuard } from '../../services/AuthGuard';
import { ModalService } from '../../services/ModalService';
import type { GifItem } from '../../services/GifSearchService';
import { setupPasteUpload } from '../../helpers/pasteUpload';
import { AddonLoader } from '../../addons/AddonLoader';
import { isScheduledPostsEnabled } from '../../addons/scheduled-posts/index';
import { isCustomEmojisEnabled } from '../../addons/custom-emojis/index';
import { isFocusDomainHidden } from '../../helpers/focusUiSetting';
import { TypedEventBus } from '../../core/TypedEventBus';
import { Switch } from '../ui/Switch';
import { NoteUI } from '../ui/NoteUI';
import { ZapReceiptRenderer } from '../ui/note-rendering/ZapReceiptRenderer';
import { type TabMode } from '../modals/ModalEventHandlerManager';
import { AppState } from '../../services/AppState';
import { EditorStateManager } from '../post/EditorStateManager';
import { NoteDraftService } from '../../services/NoteDraftService';
import { ToastService } from '../../services/ToastService';
import {
  clearComposerQuoteCaches,
  runComposerPublish,
  composerHighlightQuoteHtml,
  composerEditorEditHtml,
  composerEditorPlaceholder,
  composerTabsHtml,
  createComposerHeaderControls,
  createComposerToolbar,
  composerPostButtonMeta,
  composerActionsHtml,
  composerSwitchTabPreviewHtml,
  mountComposerExpiryDropdown,
  updateComposerExpiryHint,
  syncComposerExpiryPicked,
  composerExpiryHintHtml,
  composerScheduleHintHtml,
  updateComposerScheduleHint,
  updateComposerPostButtonLabel,
  pickComposerSchedule,
  composerInsertMedia,
  composerInsertEmoji,
  ComposerPoll,
  ComposerImageTags,
  ComposerControls,
  updateComposerDraftsBadge,
  setComposerActiveTab,
  saveComposerDraft,
  composerPostFailure,
  renderQuotedNotesInPreview as fillQuotedPreviewMarkers,
  renderComposerPreviewContent,
  updateComposerPreview,
  createNsfwSwitchIn,
  loadComposerEmojiAutocomplete,
  scanComposerEmojiShortcodes,
  createMentionAutocomplete,
  composerDraftsPanel,
  createComposerEventHandlers,
} from '../post/composerShared';
import { openDraftInComposer } from '../../helpers/draftRouter';
import { attachPreviewClickToEdit } from '../../helpers/previewClickToEdit';
import {
  takePendingComposerRequest,
  type HighlightSource,
} from '../../helpers/composerHandoff';
import { TABS_SCOPE } from '../post/composerTabsScope';

/** Scope root for all composer queries (unique per view instance). */
const SCOPE = '.new-note-view';

export interface NewNoteViewOptions {
  /** Called after a successful post or a confirmed cancel — returns to the timeline. */
  onClose?: () => void;
  /**
   * Reply mode: the composer runs as the flat reply view (the modal's
   * replacement). `ref` is the parent reference from the URL — resolved
   * against the composerHandoff one-shot (prefetched parent) or fetched.
   */
  reply?: { ref: string };
}

export class NewNoteView extends View {
  private container: HTMLElement;
  private readonly onClose: () => void;

  /** Lazy getter (never cached in the constructor — ModuleLoader timing guard). */
  private _postsApi: PostsModuleApi | null = null;
  private get postsApi(): PostsModuleApi | null {
    return (this._postsApi ??=
      ModuleLoader.getInstance().getApi<PostsModuleApi>('posts'));
  }
  private readonly relayConfig: RelayConfig;
  private readonly authService: AuthService;
  private readonly systemLogger: SystemLogger;
  private readonly appState: AppState;
  private readonly router: Router;

  // Sub-components (shared teardown — see ComposerControls.destroy)
  private controls = new ComposerControls();
  /** Poll-creator toggle state (creator + live poll config). */
  private poll = new ComposerPoll();
  /** NIP-40: selected lifetime in seconds (undefined = never expires). */
  private expiresInSeconds: number | undefined;

  // State
  private currentTab: TabMode = 'edit';
  private content: string = '';
  private selectedRelays: Set<string> = new Set();
  private availableRelays: string[] = [];
  private isTestMode: boolean = false;
  private isNSFW: boolean = false;
  private scheduledAt: number | null = null;
  private customClientTag: string = '';
  /** NIP-68 image tagging state + overlay UI (scoped to this view's container). */
  private imageTags = new ComposerImageTags(
    () => this.container,
    'new-note-media-strip'
  );
  private highlightSource: HighlightSource | null = null;
  /** Quote-ref prefill: focus + cursor at the very start on mount (the
   * prefill carries the 2-line gap above the reference). */
  private cursorAtStart = false;
  /** Reply mode: the parent reference (null = regular note composer). */
  private readonly replyRef: string | null = null;
  /** Reply mode: the parent event (prefetched or resolved from the ref). */
  private parentEvent: NostrEvent | null = null;
  /** Reply mode: NIP-22 comment (kind 1111) vs NIP-10 reply (kind 1). */
  private isComment: boolean = true;
  private commentSwitch: Switch | null = null;
  private reactionsApi = new LazyModuleApi<ReactionsModuleApi>('reactions');
  private readonly eventBus: TypedEventBus;
  /** Set when the view dies while a parent fetch is in flight. */
  private parentFetchAborted = false;
  /** Hidden-objects gate states at last render/init — the
   * focus:objects-hidden-changed handler reacts to flips live (a
   * workspace switch while the composer is open). */
  private scheduleGateAtRender = false;
  private emojiGateAtInit = false;
  private hiddenSubId: string | null = null;
  /** Set when the view is closing unconditionally (post success / answered
   *  save-draft dialog) so confirmBack no longer vetoes the back. */
  private closing = false;

  constructor(options?: NewNoteViewOptions) {
    super();
    this.onClose = options?.onClose ?? (() => {});
    this.replyRef = options?.reply?.ref ?? null;
    this.relayConfig = RelayConfig.getInstance();
    this.router = Router.getInstance();
    this.authService = AuthService.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.appState = AppState.getInstance();
    this.eventBus = TypedEventBus.getInstance();

    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--new-note';

    const request = takePendingComposerRequest();
    const initialContent = request?.initialContent;
    this.cursorAtStart = request?.cursorAtStart ?? false;
    this.highlightSource = request?.highlightSource ?? null;
    // Reply mode: the handoff carries the prefetched parent when the
    // opening click had it at hand (instant open — no fetch roundtrip).
    if (this.replyRef) this.parentEvent = request?.replyParent?.event ?? null;

    this.currentTab = 'edit';
    this.content = initialContent ?? '';
    this.customClientTag = '';
    this.loadRelayConfiguration();

    // Tab close / reload guard — torn down in destroy().
    window.addEventListener('beforeunload', this.beforeUnloadHandler);

    this.render();
    // Attach event handlers on the next tick: the element is mounted into
    // the column / view container only after the constructor returns, and
    // the shared handler manager resolves its scope via document.querySelector
    // (same deferred setup the classic modal uses).
    setTimeout(() => {
      this.setupEventHandlers();
      // Quote-ref prefill: the cursor waits 2 lines above the reference
      // — type the comment immediately, no click-cursor-Enter dance.
      if (this.cursorAtStart) {
        const textarea = this.container.querySelector(
          '[data-textarea]'
        ) as HTMLTextAreaElement | null;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(0, 0);
        }
      }
    }, 0);

    // Reply mode without a prefetched parent (deep link, reload, draft):
    // resolve the URL ref to the parent event, then mount the window.
    if (this.replyRef && !this.parentEvent) void this.initReplyParent();

    // Live gate reaction for the open composer (see onHiddenChanged).
    this.hiddenSubId = TypedEventBus.getInstance().on(
      'focus:objects-hidden-changed',
      () => this.onHiddenChanged()
    );
  }

  getElement(): HTMLElement {
    return this.container;
  }

  /**
   * fv-header lead (FocusDomainSurfaceView hook): the tab selector row
   * rides the header's sidebar-edge cluster on phone — the stage moves
   * the element there and restores it on teardown (wide portals it via
   * the surface-dropdowns machinery instead).
   */
  headerLead(): HTMLElement | null {
    const tabs = this.container.querySelector(
      '.post-note-header .tabs'
    ) as HTMLElement | null;
    return tabs;
  }

  /**
   * Back-veto for the focus surface: a dirty composer asks "Save as
   * draft?" first (mirrors the modal's guard on every dismiss path).
   */
  confirmBack(): boolean {
    return this.confirmLeave();
  }

  /**
   * Close-intent veto (stage close / object switch): the same dialog,
   * but the completion is the CALLER's leave action — a close must land
   * on the start grid, a switch on the other object, not on the
   * object's list (the Back intent's landing).
   */
  confirmClose(onDecided: () => void): boolean {
    return this.confirmLeave(onDecided);
  }

  /** Shared leave guard: false defers via the save-draft dialog. */
  private confirmLeave(after?: () => void): boolean {
    const content = this.unsentContent();
    if (!content) return true;
    queueMicrotask(() => void this.askSaveDraftThenClose(content, after));
    return false;
  }

  /** Trimmed unsent content — '' when clean, closing, or highlight mode. */
  private unsentContent(): string {
    if (this.closing || this.highlightSource) return '';
    const textarea = this.container.querySelector(
      '[data-textarea]'
    ) as HTMLTextAreaElement | null;
    return (textarea ? textarea.value : this.content).trim();
  }

  /**
   * Tab close / reload guard (ArticleEditorView parity): the DOM cannot
   * host a custom modal while unloading — the browser's native dialog
   * asks instead. preventDefault() (not returnValue) is the modern
   * activation form.
   */
  private beforeUnloadHandler = (e: BeforeUnloadEvent): void => {
    if (this.unsentContent()) e.preventDefault();
  };

  destroy(): void {
    window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    this.parentFetchAborted = true;
    this.cleanup();
    // Safety net for close paths that bypass onClose (e.g. account
    // switch): on-demand addons release here too (idempotent no-op when
    // already unloaded or permanently enabled).
    this.releaseOnDemandAddons();
    this.controls.eventHandlerManager?.destroy();
    this.controls.eventHandlerManager = null;
  }

  /**
   * Load relay configuration based on TEST mode and timeline filter
   */
  private loadRelayConfiguration(): void {
    const cfg = loadEditorRelayConfig(this.relayConfig);
    this.isTestMode = cfg.isTestMode;
    this.availableRelays = cfg.availableRelays;
    this.selectedRelays = cfg.selectedRelays;

    if (cfg.isTestMode) {
      this.systemLogger.info(
        'NewNoteView',
        'TEST mode: Using local relay only'
      );
      return;
    }

    // Relay-filtered timeline active → pre-select only that relay (on top of base).
    const selectedRelay = this.appState.getState('timeline').selectedRelay;
    if (selectedRelay) {
      this.selectedRelays = new Set([selectedRelay]);
      this.systemLogger.info(
        'NewNoteView',
        `Relay filter active: Pre-selecting ${selectedRelay}`
      );
    }
  }

  private render(): void {
    this.container.innerHTML = `
      <div class="new-note-view${this.replyRef ? ' new-note-view--reply' : ''}">
        ${this.replyRef ? this.renderParentWindow() : `<h1 class="new-note-view__title">${_('Write new note')}</h1>`}
        <div class="post-note-composer">
          ${this.renderTabs()}
          ${this.renderHighlightQuote()}
          ${this.renderEditor()}
          <div class="post-note-poll-slot" id="new-note-poll-container"></div>
          ${this.renderActions()}
        </div>
      </div>
    `;
  }

  /**
   * Reply mode: the parent note window above the composer field (the
   * modal's context display, flattened). Empty mount container — the live
   * note node is appended once the parent is known (mountParentNote);
   * serializing to outerHTML would detach the async quote/media upgrades
   * from the visible DOM.
   */
  private renderParentWindow(): string {
    return '<div class="new-note-view__parent" data-parent-mount></div>';
  }

  /**
   * Check if parent event is kind:1 (only then the user gets the
   * reply-vs-comment choice; NIP-22).
   */
  private get parentIsKind1(): boolean {
    return this.parentEvent?.kind === 1 || this.parentEvent?.kind === undefined;
  }

  /**
   * Reply mode without a prefetched parent (deep link, reload, draft
   * re-open): resolve the URL ref to the parent event and mount the
   * window. An unfetchable parent leaves the error state — a reply
   * without its context cannot be tagged (no publish).
   */
  private async initReplyParent(): Promise<void> {
    const event = await this.fetchParentEvent(this.replyRef!);
    if (this.parentFetchAborted) return;
    if (!event) {
      this.systemLogger.warn(
        'NewNoteView',
        `Parent not found: ${this.replyRef}`
      );
      this.renderParentError();
      return;
    }
    this.parentEvent = event;
    this.isComment = !this.parentIsKind1;
    this.canonicalizeReplyUrl(event);
    this.mountParentNote();
    this.updatePostButton();
  }

  /**
   * Canonicalize the reply URL to the NIP-19 nevent form once the parent
   * event is known (same pattern as SingleNoteView.canonicalizeUrl): hex
   * refs (reply drafts carry only the hex parent id, some ISL callers
   * pass a bare note id) collapse into the hint-carrying nevent, so the
   * address bar always speaks nevent — never a hex fallback.
   * Regular events only: addressable parents (articles) keep the shape
   * they were opened with — rewriting /note/<hex>/reply to /article/…/
   * reply would swap the owning surface and remount the composer
   * (losing the draft prefill).
   * REPLACE (no history step): the ref never becomes its own back entry.
   */
  private canonicalizeReplyUrl(event: NostrEvent): void {
    if (!event.id) return;
    const kind = event.kind ?? 0;
    if (kind >= 30000 && kind <= 39999) return;
    if (!window.location.pathname.startsWith('/note/')) return;
    try {
      const canonical = `/note/${encodeNeventWithHints(event)}/reply`;
      if (this.router.getCurrentPath() !== canonical) {
        this.router.replaceUrl(canonical);
      }
    } catch {
      // Encoding failed — leave the URL untouched.
    }
  }

  /**
   * Fetch the parent event for a URL ref: addressable parents (article,
   * listing — naddr) resolve via the articles module, everything else via
   * a relay fetch — the nevent's hint relays first, then the read relays.
   */
  private async fetchParentEvent(ref: string): Promise<NostrEvent | null> {
    if (ref.startsWith('naddr1')) {
      const articlesApi =
        ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
      return (await articlesApi?.fetchAddressableEvent(ref)) ?? null;
    }
    const { fetchNostrEvents } = await import(
      '../../services/FetchNostrEvents'
    );
    const { id, relays: hintRelays } = decodeEventReference(ref);
    const relays = [
      ...new Set([...hintRelays, ...this.relayConfig.getReadRelays()]),
    ];
    const result = await fetchNostrEvents({
      relays,
      ids: [id],
      limit: 1,
    });
    return result.events[0] ?? null;
  }

  /**
   * Mount the live parent note node (with header, without ISL) into the
   * parent window. Must use the live HTMLElement so NoteUI's async
   * quote/media upgrades resolve in the visible view DOM.
   */
  private mountParentNote(): void {
    if (!this.parentEvent) return;
    const mount = this.container.querySelector('[data-parent-mount]');
    if (!mount) return;

    const noteElement = NoteUI.createNoteElement(this.parentEvent, {
      collapsible: false,
      islFetchStats: false,
      isLoggedIn: false,
      headerSize: 'medium',
      depth: 0,
      zapReceiptClickable: false,
    });
    mount.appendChild(noteElement);

    // Zap-receipt parent: replace the plain sender→recipient line with the
    // reaction line ("💜 Cody → alp") — same display as the receipt card in
    // the SNV. Shared detailed-stats cache.
    if (this.parentEvent.kind === 9735 && this.parentEvent.id) {
      const card = noteElement.matches('.note-card--zap-receipt')
        ? noteElement
        : noteElement.querySelector('.note-card--zap-receipt');
      const receiptId = this.parentEvent.id;
      if (card) {
        void this.reactionsApi
          .get()
          ?.getDetailedStats(receiptId)
          .then(stats => {
            if (stats && stats.reactionEvents.length > 0) {
              ZapReceiptRenderer.updateReactions(
                card as HTMLElement,
                stats.reactionEvents
              );
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    // Kind:1 parent → the user gets the reply-vs-comment choice (NIP-22).
    if (this.parentIsKind1) this.setupCommentSwitch();
  }

  /** Unfetchable parent: visible error state, publish stays disabled. */
  private renderParentError(): void {
    const mount = this.container.querySelector('[data-parent-mount]');
    if (mount) {
      mount.innerHTML = `<div class="new-note-view__parent-error">${_('Reply parent could not be loaded')}</div>`;
    }
    this.updatePostButton();
  }

  /**
   * Comment/Reply switch for kind:1 parents (NIP-22): ON = reply in the
   * timeline (kind 1), OFF = thread-only comment (kind 1111).
   */
  private setupCommentSwitch(): void {
    const composer = this.container.querySelector('.post-note-composer');
    const editor = composer?.querySelector('.textarea, .post-note-preview');
    if (!composer || !editor) return;

    this.commentSwitch = new Switch({
      label: _('Show in my timeline'),
      checked: !this.isComment,
      onChange: checked => {
        this.isComment = !checked;
        this.updatePostButton();
      },
    });

    const switchContainer = document.createElement('div');
    switchContainer.className = 'new-note-view__timeline-switch';
    switchContainer.innerHTML = this.commentSwitch.render();
    editor.parentNode?.insertBefore(switchContainer, editor);
    this.commentSwitch.setupEventListeners(switchContainer);
  }

  /**
   * Render the read-only quote box for Highlight mode (NIP-84).
   * The user cannot edit the source passage; their thoughts go in the textarea.
   */
  private renderHighlightQuote(): string {
    return composerHighlightQuoteHtml(
      this.highlightSource?.selectedText ?? null
    );
  }

  /**
   * Render tabs header (Edit/Preview/Drafts + Relay Selector + Client Tag)
   */
  private renderTabs(): string {
    // Create the shared header controls (relay selector + client tag).
    ({
      relaySelector: this.controls.relaySelector,
      clientTagControl: this.controls.clientTagControl,
    } = createComposerHeaderControls({
      availableRelays: this.availableRelays,
      selectedRelays: this.selectedRelays,
      isTestMode: this.isTestMode,
      customClientTag: this.customClientTag,
      // Reply mode omits the client tag (modal parity).
      clientTag: !this.replyRef,
      onRelaysChange: selectedRelays => {
        this.selectedRelays = selectedRelays;
        this.updatePostButton();
      },
      onClientTagChange: value => {
        this.customClientTag = value;
      },
    }));

    return composerTabsHtml(this.currentTab);
  }

  /**
   * Render editor/preview area
   */
  private renderEditor(): string {
    if (this.currentTab === 'edit') {
      return composerEditorEditHtml({
        content: this.content,
        placeholder: this.replyRef
          ? composerEditorPlaceholder(false, true)
          : composerEditorPlaceholder(!!this.highlightSource),
        mediaStripId: 'new-note-media-strip',
      });
    } else {
      const currentUser = this.authService.getCurrentUser();
      return renderComposerPreviewContent(
        this.content,
        this.isNSFW,
        currentUser?.pubkey || '',
        cleaned => this.buildPreviewEmojiTags(cleaned)
      );
    }
  }

  /**
   * Render action buttons
   */
  private renderActions(): string {
    // Gate states at render time — the hidden-changed handler compares
    // against these to react live (workspace switch while composing).
    const scheduleActive = !isFocusDomainHidden('scheduled-posts');
    this.scheduleGateAtRender = scheduleActive;
    // Create toolbar component
    this.controls.toolbar = createComposerToolbar({
      onMediaUploaded: url => this.handleMediaUploaded(url),
      onEmojiSelected: emoji => this.handleEmojiSelected(emoji),
      onGifSelected: gif => this.handleGifSelected(gif),
      // Reply mode has no poll/schedule (modal parity) — the callbacks
      // stay out entirely (exactOptionalPropertyTypes).
      ...(this.replyRef
        ? {}
        : {
            onPollToggle: () => this.handlePollToggle(),
            onScheduleClick: () => this.handleScheduleClick(),
          }),
      textareaSelector: `${SCOPE} [data-textarea]`,
      // The flat composer is a v2-only surface: the toolbar renders the
      // btn-v2 circle molecule (classic surfaces keep the .btn-icon row).
      chrome: 'v2',
      // v2 on-demand: the custom emojis runtime is loaded with the
      // composer session — the picker uses its pack regardless of the
      // stored preference (preference keeps gating v1). Hidden object =
      // the pack never loads (dependency graph).
      onDemandCustomEmojis: !isFocusDomainHidden('custom-emojis'),
      // The schedule icon is on-demand too (code loads on use) — visible
      // whenever the Scheduled Posts object isn't hidden, regardless of
      // the stored preference. Reply mode has no schedule (modal parity).
      showSchedule: this.replyRef ? false : scheduleActive,
      // Reply mode has no polls either.
      showPoll: !this.replyRef,
    });

    // Highlight mode: comment is optional, only require relays.
    // Regular notes: require content (or poll) + relays.
    const { isValid, label } = composerPostButtonMeta({
      isHighlight: !!this.highlightSource,
      scheduledAt: this.scheduledAt,
      content: this.content,
      selectedRelays: this.selectedRelays,
      pollData: this.poll.data,
      reply: !!this.replyRef,
    });
    return composerActionsHtml({
      toolbarHtml: this.controls.toolbar.render(),
      optionsId: 'new-note-options-container',
      expiryId: 'new-note-expiry-container',
      expiryHintId: 'new-note-expiry-hint',
      expiryHintHtml: composerExpiryHintHtml(this.expiresInSeconds),
      hintId: 'new-note-schedule-hint',
      hintHtml: this.renderScheduleHintHtml(),
      showSaveDraft: !this.highlightSource,
      // No Cancel: the fv-header Back button dismisses through the same
      // unsaved-content guard — a second affordance would duplicate it.
      showCancel: false,
      isValid,
      postLabel: label,
    });
  }

  /**
   * Render the "will be published on..." hint when a schedule is set.
   */
  private renderScheduleHintHtml(): string {
    return composerScheduleHintHtml(this.scheduledAt);
  }

  /**
   * NIP-40 "expires after" dropdown (composer). Mounted into its container;
   * renders nothing when expiry makes no sense (polls, quotes, highlights,
   * scheduled posts).
   */
  private mountExpiryDropdown(): void {
    // Reply mode has no expiry (modal parity) — the container stays empty.
    if (this.replyRef) return;
    this.controls.expiryDropdown = mountComposerExpiryDropdown({
      container: this.container.querySelector(
        '#new-note-expiry-container'
      ) as HTMLElement | null,
      blocked: !!(
        this.poll.data ||
        this.highlightSource ||
        this.scheduledAt !== null
      ),
      expiresInSeconds: this.expiresInSeconds,
      onSeconds: seconds => {
        this.expiresInSeconds = seconds;
        this.updateExpiryHint();
      },
    });
    // The clock joins the toolbar row (the chrome trio's last slot —
    // mounted after client tag + relay). The container div stays behind,
    // empty → display:none via its :empty rule.
    const dropdownEl = this.controls.expiryDropdown?.getElement();
    const row = this.container.querySelector(
      '.post-note-toolbar'
    ) as HTMLElement | null;
    if (dropdownEl && row) row.appendChild(dropdownEl);
    this.updateExpiryHint();
  }

  /**
   * Update the expiry hint block (no full re-render).
   * Click-handler is attached via event delegation on the hint root,
   * so it survives any subsequent innerHTML replacements.
   */
  private updateExpiryHint(): void {
    updateComposerExpiryHint({
      scope: this.container,
      hintId: 'new-note-expiry-hint',
      expiresInSeconds: this.expiresInSeconds,
      onClear: () => {
        this.expiresInSeconds = undefined;
        if (this.controls.expiryDropdown) {
          this.controls.expiryDropdown.setValue('');
          syncComposerExpiryPicked(this.controls.expiryDropdown);
        }
        this.updateExpiryHint();
      },
    });
  }

  /**
   * Update the schedule hint block (no full re-render).
   * Click-handler is attached via event delegation on the hint root,
   * so it survives any subsequent innerHTML replacements.
   */
  private updateScheduleHint(): void {
    updateComposerScheduleHint({
      scope: this.container,
      hintId: 'new-note-schedule-hint',
      scheduledAt: this.scheduledAt,
      onClear: () => {
        this.scheduledAt = null;
        this.updateScheduleHint();
        this.updatePostButtonLabel();
        // Pending schedule removed → the addon's work is done.
        this.releaseOnDemandAddons();
      },
    });
  }

  /**
   * Update the Post/Schedule button label based on scheduledAt state.
   */
  private updatePostButtonLabel(): void {
    updateComposerPostButtonLabel(this.container, this.scheduledAt);
  }

  /**
   * Open the date/time picker to schedule this post.
   */
  private async handleScheduleClick(): Promise<void> {
    await pickComposerSchedule({
      scheduledAt: this.scheduledAt,
      anchorEl: this.container.querySelector(
        '.post-note-toolbar [data-action="schedule"]'
      ) as HTMLElement | null,
      // On-demand addon activation: load the Scheduled Posts code now, at
      // the moment its functionality is first used (idempotent).
      ensureScheduledPosts: () =>
        AddonLoader.getInstance().ensureLoaded('scheduled-posts'),
      onPicked: timestampSeconds => {
        this.scheduledAt = timestampSeconds;
        this.updateScheduleHint();
        this.updatePostButtonLabel();
      },
      // Picker dismissed without a pick: unless a schedule is already
      // pending, the addon's functionality is no longer in use → release.
      onDismissed: () => {
        if (this.scheduledAt === null) this.releaseOnDemandAddons();
      },
    });
  }

  /**
   * Setup event handlers + mount header controls
   */
  private setupEventHandlers(): void {
    const composer = this.container.querySelector(
      '.post-note-composer'
    ) as HTMLElement | null;
    if (!composer) return;

    // Mount the composer chrome trio into the TOOLBAR row (v2 maximizes
    // the typing area — no separate header row): client tag, relay
    // selector, then the expiry clock (mounted below) share one
    // seamless icon row with the action buttons.
    const toolbarRow = composer.querySelector(
      '.post-note-toolbar'
    ) as HTMLElement | null;
    if (toolbarRow) {
      if (this.controls.clientTagControl) {
        const clientTagDiv = document.createElement('div');
        clientTagDiv.innerHTML = this.controls.clientTagControl.render();
        const clientTagEl = clientTagDiv.firstElementChild as HTMLElement;
        toolbarRow.appendChild(clientTagEl);
        this.controls.clientTagControl.setupEventListeners(clientTagEl);
      }
      if (this.controls.relaySelector) {
        const relayDiv = document.createElement('div');
        relayDiv.innerHTML = this.controls.relaySelector.render();
        const relayEl = relayDiv.firstElementChild as HTMLElement;
        toolbarRow.appendChild(relayEl);
        this.controls.relaySelector.setupEventListeners(relayEl);
      }
    }

    // Setup toolbar
    const toolbarContainer = composer.querySelector('.post-note-toolbar');
    if (this.controls.toolbar && toolbarContainer) {
      this.controls.toolbar.setupEventListeners(
        toolbarContainer as HTMLElement
      );
    }

    // NIP-40 expiry dropdown
    this.mountExpiryDropdown();

    this.controls.mentionAutocomplete =
      createMentionAutocomplete('NewNoteView');

    // Custom emoji shortcode autocomplete — v2 on-demand: the addon loads
    // with the composer session (autocomplete + picker pack), independent
    // of the stored preference; released again when the composer closes
    // (releaseOnDemandAddons). Hidden Custom Emojis object = no session
    // load and no autocomplete (dependency graph).
    this.emojiGateAtInit = !isFocusDomainHidden('custom-emojis');
    if (this.emojiGateAtInit) {
      void this.ensureCustomEmojiSession();
    }

    this.controls.eventHandlerManager = createComposerEventHandlers({
      modalSelector: `${SCOPE} .post-note-composer`,
      // The tab row may live outside the composer DOM (portaled into a
      // stage header) — the full-scope selector reaches it there.
      tabsSelector: `${TABS_SCOPE} [data-tab]`,
      currentTab: this.currentTab,
      onTabSwitch: tab => this.switchTab(tab),
      onTextInput: value => {
        this.content = value;
        this.updatePostButton();
      },
      onSubmit: () => void this.handlePost(),
      onSaveDraft: () => this.handleSaveDraft(),
    });

    // Paste-to-upload: a pasted image/video/audio is uploaded via the upload path.
    const textarea = composer.querySelector(
      '[data-textarea]'
    ) as HTMLElement | null;
    if (textarea)
      setupPasteUpload(
        textarea,
        files => void this.controls.toolbar?.handleFileUpload(files)
      );

    // Reply mode: mount the prefetched parent (handoff path — the opening
    // click had the event at hand). The async path (deep link / reload)
    // mounts itself when its fetch resolves (initReplyParent).
    if (this.replyRef && this.parentEvent) {
      this.isComment = !this.parentIsKind1;
      this.mountParentNote();
    }
  }

  /**
   * Switch between Edit/Preview tabs
   */
  private switchTab(tab: TabMode): void {
    this.currentTab = tab;
    setComposerActiveTab(TABS_SCOPE, tab);

    const rendered = switchComposerTab({
      modalSelector: `${SCOPE} .post-note-composer`,
      tab,
      renderEditorHtml: () => this.renderEditor(),
      onEditRendered: () =>
        this.controls.eventHandlerManager?.refreshTextareaListener(),
      buildPreviewHtml: () => {
        const currentUser = this.authService.getCurrentUser();
        return composerSwitchTabPreviewHtml({
          content: this.content,
          isNSFW: this.isNSFW,
          currentUserPubkey: currentUser?.pubkey || '',
          scanEmojiTags: cleaned => this.buildPreviewEmojiTags(cleaned),
          pollData: this.poll.data,
        });
      },
      onPreviewRendered: previewContainer => {
        void this.renderQuotedNotesInPreview(previewContainer);
        attachPreviewClickToEdit(previewContainer, () =>
          this.switchTab('edit')
        );
      },
      ...composerDraftsPanel({
        onOpen: draft => this.handleOpenDraft(draft),
        onChanged: () => updateComposerDraftsBadge(TABS_SCOPE),
      }),
    });

    if (rendered) {
      // Toggle poll-creator visibility based on tab
      const pollContainer = this.container.querySelector(
        '#new-note-poll-container'
      ) as HTMLElement | null;
      if (pollContainer) {
        pollContainer.style.display = this.currentTab === 'edit' ? '' : 'none';
      }
      // Re-wire paste upload to the fresh textarea
      if (tab === 'edit') {
        const textarea = this.container.querySelector(
          '[data-textarea]'
        ) as HTMLElement | null;
        if (textarea)
          setupPasteUpload(
            textarea,
            files => void this.controls.toolbar?.handleFileUpload(files)
          );
      }
    }
  }

  /**
   * Open a picked draft: note drafts load into THIS composer; reply
   * drafts hand off to the reply composer (overlay in both UIs).
   */
  private handleOpenDraft(
    draft: import('../../services/NoteDraftService').NoteDraft
  ): void {
    if (draft.type === 'reply' && draft.parentEventId) {
      openDraftInComposer(draft);
      return;
    }
    this.content = draft.content;
    this.switchTab('edit');
    const textarea = this.container.querySelector(
      '[data-textarea]'
    ) as HTMLTextAreaElement | null;
    if (textarea) textarea.value = this.content;
    this.updatePostButton();
  }

  /**
   * Update post button state
   */
  private updatePostButton(): void {
    if (this.highlightSource) {
      const btn = this.container.querySelector(
        '[data-action="post"]'
      ) as HTMLButtonElement | null;
      if (btn) btn.disabled = this.selectedRelays.size === 0;
      return;
    }
    if (this.replyRef) {
      // Reply: the label is always "Reply" and the button stays disabled
      // until the parent is known (unfetchable parent = no reply).
      if (!this.parentEvent) {
        const btn = this.container.querySelector(
          '[data-action="post"]'
        ) as HTMLButtonElement | null;
        if (btn) btn.disabled = true;
        return;
      }
      EditorStateManager.updatePostButton(
        `${SCOPE} [data-action="post"]`,
        this.content,
        this.selectedRelays
      );
      return;
    }
    EditorStateManager.updatePostButton(
      `${SCOPE} [data-action="post"]`,
      this.content,
      this.selectedRelays,
      this.poll.data
    );
  }

  /**
   * Update preview (used when NSFW switch changes)
   */
  private updatePreview(): void {
    const currentUser = this.authService.getCurrentUser();
    updateComposerPreview(
      this.content,
      this.isNSFW,
      currentUser?.pubkey || '',
      cleaned => this.buildPreviewEmojiTags(cleaned)
    );
  }

  /**
   * Handle media uploaded callback
   */
  private handleMediaUploaded(url: string): void {
    composerInsertMedia({
      textareaSelector: `${SCOPE} [data-textarea]`,
      url,
      onContentChange: newContent => {
        this.content = newContent;
        this.updatePostButton();
      },
      onShowNSFWSwitch: () => this.showNSFWSwitch(),
    });
    // NIP-68 image tagging — register URL in state + render thumbnail.
    // Skip non-image URLs (videos, audio) — NIP-68 is image-only.
    // Reply mode has no image-tag strip (modal parity).
    if (!this.replyRef) this.imageTags.registerUpload(url);
  }

  /**
   * GIF picked from the gifs.nostr.build picker — same insertion as uploads.
   * Deliberately NOT registered in the NIP-68 image-tag strip: the GIF's
   * imeta is emitted at publish time from the GIF meta cache instead
   * (two imeta tags for one URL would be invalid).
   */
  private handleGifSelected(gif: GifItem): void {
    composerInsertMedia({
      textareaSelector: `${SCOPE} [data-textarea]`,
      url: gif.url,
      onContentChange: newContent => {
        this.content = newContent;
        this.updatePostButton();
      },
      onShowNSFWSwitch: () => this.showNSFWSwitch(),
    });
  }

  /**
   * Handle emoji selected callback
   */
  private handleEmojiSelected(emoji: string): void {
    composerInsertEmoji({
      textareaSelector: `${SCOPE} [data-textarea]`,
      emoji,
      onContentChange: newContent => {
        this.content = newContent;
        this.updatePostButton();
      },
    });
  }

  /**
   * Show NSFW switch after media upload
   */
  private showNSFWSwitch(): void {
    // Don't create switch if it already exists
    if (this.controls.nsfwSwitch) return;

    this.controls.nsfwSwitch = createNsfwSwitchIn(
      '#new-note-options-container',
      this.isNSFW,
      checked => {
        this.isNSFW = checked;
        // Re-render preview if currently in preview tab
        if (this.currentTab === 'preview') {
          this.updatePreview();
        }
      }
    );
  }

  /**
   * Handle poll toggle
   */
  private handlePollToggle(): void {
    const pollContainer = this.container.querySelector(
      '#new-note-poll-container'
    );
    this.poll.toggle(pollContainer, () => this.updatePostButton());
  }

  /**
   * v2 on-demand addon lifecycle: release addons whose functionality is no
   * longer needed. Scheduled Posts is the pilot — it was loaded on demand
   * when the schedule icon was used and unloads once the work is done
   * (schedule instruction accepted, or the composer closes without
   * scheduling). Permanently user-enabled addons (stored preference ON)
   * stay loaded — the login refresh keeps them alive anyway.
   */
  private releaseOnDemandAddons(): void {
    if (!isScheduledPostsEnabled()) {
      void AddonLoader.getInstance().deactivateOnDemand('scheduled-posts');
    }
    // Custom emojis releases only while the stored preference is OFF —
    // an opted-in user keeps the login load (unloading would churn a
    // fresh relay fetch on every composer session).
    if (!isCustomEmojisEnabled()) {
      void AddonLoader.getInstance().deactivateOnDemand('custom-emojis');
    }
  }

  /**
   * Ask whether to keep the unsent note as a draft, then close.
   * Yes → persist via NoteDraftService; No (incl. ESC on the dialog) → discard.
   */
  private async askSaveDraftThenClose(
    content: string,
    after?: () => void
  ): Promise<void> {
    const isReply = !!this.replyRef;
    const save = await ModalService.getInstance().confirm({
      title: _('Save as draft?'),
      message: isReply
        ? _('Keep this unsent reply in your drafts?')
        : _('Keep this unsent note in your drafts?'),
      confirmText: _('Yes'),
      cancelText: _('No'),
    });
    if (save) {
      NoteDraftService.getInstance().add({
        type: isReply ? 'reply' : 'note',
        content,
        failed: false,
        ...(isReply && this.parentEvent?.id
          ? { parentEventId: this.parentEvent.id }
          : {}),
      });
      ToastService.show(_('Draft saved'), 'success');
    }
    // The confirm dialog parked a same-URL history marker (OverlayStack);
    // its cleanup history.back() lands async and would otherwise restore
    // the composer URL AFTER our back-navigation rewrote it. Wait for
    // that popstate (timeout fallback) before returning to the list.
    const proceed = (): void => {
      window.removeEventListener('popstate', onPop);
      if (this.closing) return;
      this.closing = true;
      this.cleanup();
      this.releaseOnDemandAddons();
      // Back intent (no completion given): the object's list. Close /
      // switch intents: the CALLER's leave action (stage close, object
      // switch) — the guard must not decide the landing.
      (after ?? (() => this.onClose()))();
    };
    const onPop = (): void => proceed();
    window.addEventListener('popstate', onPop, { once: true });
    setTimeout(proceed, 300);
  }

  /**
   * Handle post button click
   */
  private async handlePost(): Promise<void> {
    if (this.replyRef) {
      await this.handlePostReply();
      return;
    }
    await runComposerPublish({
      isHighlight: !!this.highlightSource,
      onHighlight: () => this.handlePostHighlight(),
      content: this.content,
      selectedRelays: this.selectedRelays,
      pollData: this.poll.data,
      isNSFW: this.isNSFW,
      customClientTag: this.customClientTag,
      scheduledAt: this.scheduledAt,
      expiresInSeconds: this.expiresInSeconds,
      imageTagsPayload: this.imageTags.buildPayload(),
      // v2 on-demand addons: a picked schedule date IS the intent to
      // schedule — no dependency on the stored addon preference here.
      gateScheduleOnPreference: false,
      hideEmojiPicker: () => this.controls.toolbar?.hideEmojiPicker(),
      createPost: payload =>
        this.postsApi?.createPost(payload) ?? Promise.resolve(false),
      // Capture the post button for the failure-restore path.
      beforePublish: () => {
        const postBtn = this.container.querySelector(
          '[data-action="post"]'
        ) as HTMLButtonElement | null;
        return { postBtn };
      },
      onSuccess: quoted => {
        clearComposerQuoteCaches(quoted);
        this.closing = true;
        this.cleanup();
        this.releaseOnDemandAddons();
        this.onClose();
        this.systemLogger.success('NewNoteView', 'Note posted successfully');
      },
      onFailure: (label, error, ctx) => {
        this.handlePostFailure(ctx?.postBtn ?? null, label, error);
      },
    });
  }

  /**
   * Reply/comment publish (modal parity): runComposerPublish wraps the
   * validation + auth guard + signer toasts; the reply itself goes through
   * createReply (the NIP-10/22 tag logic lives in PostService). Success →
   * cache invalidation + the optimistic `reply:created` event (the note
   * views listen) + close (back to the origin view via history). Failure →
   * failed reply draft + restored composer.
   */
  private async handlePostReply(): Promise<void> {
    if (!this.parentEvent) return;

    let replyEvent: NostrEvent | null | undefined;

    await runComposerPublish({
      isHighlight: false,
      authLabel: 'reply to this note',
      content: this.content,
      selectedRelays: this.selectedRelays,
      pollData: null,
      isNSFW: this.isNSFW,
      customClientTag: '',
      scheduledAt: null,
      imageTagsPayload: [],
      gateScheduleOnPreference: false,
      hideEmojiPicker: () => this.controls.toolbar?.hideEmojiPicker(),
      createPost: async () => {
        replyEvent =
          (await this.postsApi?.createReply({
            content: this.content,
            parentEvent: this.parentEvent!,
            relays: Array.from(this.selectedRelays),
            contentWarning: this.isNSFW,
            asComment: this.isComment,
          })) ?? null;
        return !!(replyEvent && replyEvent.id);
      },
      // Capture the post button for the failure-restore path.
      beforePublish: () => {
        const postBtn = this.container.querySelector(
          '[data-action="post"]'
        ) as HTMLButtonElement | null;
        return { postBtn };
      },
      onSuccess: () => {
        const event = replyEvent!;
        // Update the parent note's reply count (cache invalidation; the
        // views re-read on the reply:created event).
        if (this.parentEvent?.id) {
          this.reactionsApi.get()?.clearCacheOnly(this.parentEvent.id);
        }
        this.eventBus.emit('reply:created', event);
        this.closing = true;
        this.cleanup();
        this.releaseOnDemandAddons();
        this.onClose();
        this.systemLogger.success('NewNoteView', 'Reply posted successfully');
      },
      onFailure: (label, error, ctx) => {
        this.handleReplyPostFailure(ctx?.postBtn ?? null, label, error);
      },
    });
  }

  /**
   * A reply could not be signed/published: save it as a failed draft, restore
   * the composer, and offer a one-tap path into the Drafts tab.
   */
  private handleReplyPostFailure(
    _postBtn: HTMLButtonElement | null,
    label: string,
    error?: unknown
  ): void {
    composerPostFailure({
      modalScope: TABS_SCOPE,
      draftType: 'reply',
      fallbackContent: this.content,
      modalContainer: null,
      originalDisplay: '',
      restoreLabel: label,
      fallbackReason: _('Reply could not be published'),
      ...(this.parentEvent?.id ? { parentEventId: this.parentEvent.id } : {}),
      contextLabel: _('Reply'),
      onOpenDrafts: () => this.switchTab('drafts'),
      error,
    });
  }

  /**
   * Save the current composer content as a manual draft.
   */
  private handleSaveDraft(): void {
    if (this.replyRef) {
      saveComposerDraft({
        modalScope: TABS_SCOPE,
        draftType: 'reply',
        fallbackContent: this.content,
        ...(this.parentEvent?.id ? { parentEventId: this.parentEvent.id } : {}),
        contextLabel: _('Reply'),
      });
      return;
    }
    saveComposerDraft({
      // TABS_SCOPE: the drafts badge lives on the tab row, which may be
      // portaled into a stage header; the textarea query's extra
      // alternatives match nothing (it stays in the composer).
      modalScope: TABS_SCOPE,
      draftType: 'note',
      fallbackContent: this.content,
    });
  }

  /**
   * A post could not be signed/published: save it as a failed draft, restore
   * the composer, and offer a one-tap path into the Drafts tab.
   */
  private handlePostFailure(
    _postBtn: HTMLButtonElement | null,
    label: string,
    error?: unknown
  ): void {
    composerPostFailure({
      modalScope: TABS_SCOPE,
      draftType: 'note',
      fallbackContent: this.content,
      modalContainer: null,
      originalDisplay: '',
      restoreLabel: label,
      fallbackReason: _('Note could not be published'),
      onOpenDrafts: () => this.switchTab('drafts'),
      error,
    });
  }

  /**
   * Publish a NIP-84 Highlight (kind 9802). Content = the verbatim quote;
   * the textarea contents become the optional `comment` tag.
   */
  private async handlePostHighlight(): Promise<void> {
    if (!this.highlightSource) return;
    if (this.selectedRelays.size === 0) return;
    if (!AuthGuard.requireAuth('post a highlight')) return;

    this.controls.toolbar?.hideEmojiPicker();

    try {
      const success = await this.postsApi?.createHighlight({
        highlightedText: this.highlightSource.selectedText,
        comment: this.content,
        sourceEvent: this.highlightSource.event,
        relays: Array.from(this.selectedRelays),
      });

      if (success) {
        this.highlightSource = null;
        this.closing = true;
        this.cleanup();
        this.onClose();
      } else {
        ToastService.show(_('Post Highlight'), 'error');
      }
    } catch (error) {
      console.error('Highlight post error:', error);
      ToastService.show(_('Post Highlight'), 'error');
    }
  }

  /**
   * Render quoted notes in preview
   */
  private async renderQuotedNotesInPreview(
    container: HTMLElement
  ): Promise<void> {
    await fillQuotedPreviewMarkers(this.content, container);
  }

  /**
   * Cleanup sub-components
   */
  private cleanup(): void {
    if (this.hiddenSubId) {
      TypedEventBus.getInstance().off(this.hiddenSubId);
      this.hiddenSubId = null;
    }
    this.controls.destroy();
    this.poll.destroy();

    // NIP-68 image-tagging state
    this.imageTags.destroy();
    // Reply-mode comment/reply switch
    if (this.commentSwitch) {
      this.commentSwitch.destroy();
      this.commentSwitch = null;
    }

    this.scheduledAt = null;
    this.highlightSource = null;
    this.parentEvent = null;
  }

  /**
   * On-demand session load: the addon runtime loads with the composer
   * session, then the autocomplete attaches. Used by the boot path and
   * the live unhide path (workspace switch while composing).
   */
  private ensureCustomEmojiSession(): void {
    void AddonLoader.getInstance()
      .ensureLoaded('custom-emojis')
      .then(() => this.initCustomEmojiAutocomplete());
  }

  /**
   * focus:objects-hidden-changed — live gate reaction while the composer
   * is open (the toolbar config and autocomplete were built at open
   * time): the schedule icon appears/disappears, the emoji autocomplete
   * attaches/detaches.
   */
  private onHiddenChanged(): void {
    // Reply mode renders no schedule icon — nothing to flip.
    const scheduleActive = !isFocusDomainHidden('scheduled-posts');
    if (!this.replyRef && scheduleActive !== this.scheduleGateAtRender) {
      this.scheduleGateAtRender = scheduleActive;
      this.controls.toolbar?.setScheduleVisible(scheduleActive);
    }
    const emojiActive = !isFocusDomainHidden('custom-emojis');
    if (emojiActive !== this.emojiGateAtInit) {
      this.emojiGateAtInit = emojiActive;
      if (emojiActive) {
        void this.ensureCustomEmojiSession();
      } else {
        this.controls.customEmojiAutocomplete?.destroy();
        this.controls.customEmojiAutocomplete = null;
        this.controls.customEmojiService = null;
      }
    }
  }

  /**
   * Lazy-load the custom emoji autocomplete and attach it to the textarea.
   * Only invoked when the Custom Emojis addon is enabled.
   */
  private async initCustomEmojiAutocomplete(): Promise<void> {
    const loaded = await loadComposerEmojiAutocomplete('NewNoteView');
    if (!loaded) return;
    this.controls.customEmojiService = loaded.service;
    this.controls.customEmojiAutocomplete = loaded.autocomplete;
  }

  /**
   * Sync helper: scan the current content for `:shortcode:` and return matching
   * NIP-30 emoji tags. Used by the Preview tab so animated GIFs render inline.
   */
  private buildPreviewEmojiTags(content: string): string[][] {
    return scanComposerEmojiShortcodes(
      content,
      this.controls.customEmojiService
    );
  }
}
