/**
 * SingleNoteView Component
 * Displays a single note with full content using NoteUI (unified rendering)
 * Single Source of Truth: NoteUI handles all note rendering
 */

import { View } from './View';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import { _ } from '../../i18n';
import { NoteUI } from '../ui/NoteUI';
import { ThreadManager } from './managers/ThreadManager';
import { LiveUpdatesManager } from './managers/LiveUpdatesManager';
import { fetchNostrEvents } from '../../services/FetchNostrEvents';
import { RelayConfig } from '../../services/RelayConfig';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { SingleNoteModuleApi } from '../../modules/single-note/contracts';
import type { ReactionsModuleApi } from '../../modules/reactions/contracts';
import type { ZapsModuleApi } from '../../modules/zaps/contracts';
import { SnvZapsListController } from './managers/SnvZapsListController';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { UserProfileService } from '../../services/UserProfileService';
import { AuthService } from '../../services/AuthService';
import { getRepostsOriginalEvent } from '../../helpers/getRepostsOriginalEvent';
import { resolveAddressableFromReferences } from '../../helpers/resolveAddressableFromReferences';
import { extractOriginalNoteId } from '../../helpers/extractOriginalNoteId';
import { SystemLogger } from '../../services/SystemLogger';
import { AppState } from '../../services/AppState';
import { Router } from '../../services/Router';
import { NavigationDispatcher } from '../../services/NavigationDispatcher';
import { TypedEventBus } from '../../core/TypedEventBus';
import { encodeNpub } from '../../services/NostrToolsAdapter';
import { encodeNeventWithHints } from '../../helpers/encodeNeventWithHints';
import { decodeEventReference } from '../../helpers/nip19';
import {
  saveScrollPosition,
  getScrollPosition,
  findScrollableAncestor,
} from '../../helpers/scrollMemory';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

/** Debounce for the scroll-position save (ms). */
const SCROLL_SAVE_DEBOUNCE_MS = 250;

export class SingleNoteView extends View {
  private container: HTMLElement;
  private noteId: string;
  private relayConfig: RelayConfig;
  private singleNoteApi = new LazyModuleApi<SingleNoteModuleApi>('single-note');
  private reactionsApi = new LazyModuleApi<ReactionsModuleApi>('reactions');
  private authService: AuthService;
  private systemLogger: SystemLogger;
  private appState: AppState;
  private router: Router;
  private eventBus: TypedEventBus;
  private currentNoteId: string | null = null;
  private currentEvent: NostrEvent | null = null;

  // Managers
  private threadManager?: ThreadManager;
  private liveUpdatesManager?: LiveUpdatesManager;

  // Scroll memory (session map, see helpers/scrollMemory.ts)
  private scrollSaveTimer: ReturnType<typeof setTimeout> | undefined;

  // TypedEventBus subscription IDs
  private muteUpdatedSubscriptionId?: string;

  /**
   * The ONE renderer for the zaps/likes lists: optimistic lifecycle rows
   * appear synchronously in the same tick (true optimistic UI), receipt data
   * replaces them, relay fetches never block rendering. See the class doc.
   */
  private _zapsListController: SnvZapsListController | null = null;
  private get zapsListController(): SnvZapsListController {
    if (!this._zapsListController) {
      this._zapsListController = new SnvZapsListController(
        () =>
          ModuleLoader.getInstance().getApi<ReactionsModuleApi>('reactions'),
        async () =>
          (await ModuleLoader.getInstance().ensure<ReactionsModuleApi>(
            'reactions'
          )) ?? null,
        () => ModuleLoader.getInstance().getApi<ZapsModuleApi>('zaps')
      );
    }
    return this._zapsListController;
  }

  constructor(noteId: string) {
    super();
    this.noteId = noteId;
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--single-note';
    this.relayConfig = RelayConfig.getInstance();
    this.authService = AuthService.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.appState = AppState.getInstance();
    this.router = Router.getInstance();
    this.eventBus = TypedEventBus.getInstance();

    this.reactionsApi.get()?.resetFetchCounter();
    this.setupMuteListener();
    window.addEventListener('scroll', this.handleScrollCapture, true);
    void this.render();
  }

  /**
   * Capture-phase scroll tracking: scroll events don't bubble, so only a
   * capture-phase window listener sees them — regardless of which layout
   * ancestor (classic `.primary-content`, v2 focus column, window) is the
   * actual scroll container. Debounced; the latest offset is in the memory
   * by the time the user navigates away. Multiple SNV instances (tabs) each
   * save under their own note id; `isConnected` guards against detached
   * instances reacting to scrolls of the active one.
   */
  private readonly handleScrollCapture = (): void => {
    if (!this.currentNoteId || !this.container.isConnected) return;
    if (this.scrollSaveTimer !== undefined) {
      clearTimeout(this.scrollSaveTimer);
    }
    this.scrollSaveTimer = setTimeout(() => {
      this.scrollSaveTimer = undefined;
      if (!this.currentNoteId || !this.container.isConnected) return;
      saveScrollPosition(
        this.currentNoteId,
        findScrollableAncestor(this.container).scrollTop
      );
    }, SCROLL_SAVE_DEBOUNCE_MS);
  };

  /**
   * Restore the user's last scroll offset after the thread has rendered
   * (double-rAF, same pattern as ScrollPositionManager: one frame for
   * layout, one for paint). Replies loading images slightly later can shift
   * content — the restored offset may land a bit off in very long threads;
   * accepted (same trade-off as the timeline restore).
   */
  private restoreScrollPosition(): void {
    const noteId = this.currentNoteId;
    if (!noteId) return;
    const saved = getScrollPosition(noteId);
    if (saved === undefined || saved <= 0) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!this.container.isConnected) return;
        findScrollableAncestor(this.container).scrollTop = saved;
      });
    });
  }

  private async render(): Promise<void> {
    this.container.innerHTML = `
      <div class="snv-loading">
        <div class="loading-spinner"></div>
        <p>${_('Loading note...')}</p>
      </div>
    `;

    try {
      let event: NostrEvent | null;
      if (this.noteId.startsWith('naddr1')) {
        event = await this.fetchAddressable(this.noteId);
      } else {
        const decoded = decodeEventReference(this.noteId);
        event = await this.fetchNote(decoded.id, decoded.relays);
      }

      if (event && !this.noteId.startsWith('naddr1')) {
        this.canonicalizeUrl(event);
      }

      if (!event) {
        this.showError(_('Note not found'));
        return;
      }

      void this.renderNote(event);
    } catch (error) {
      this.systemLogger.error('SNV', `Failed to load note: ${String(error)}`);
      this.showError(_('Failed to load note'));
    }
  }

  /**
   * Normalise the address-bar URL to one canonical /note/<nevent> form for this
   * note. Whether it was opened as /note/<hex> (notifications), a hint-less
   * nevent or a relay-hinted one (threads, search, bookmarks), the URL collapses
   * to a single entry — so Back leaves the note instead of stepping through
   * duplicate encodings.
   * The canonical form KEEPS the NIP-19 hints (author + seen-on relays) on
   * purpose: they are what makes a browser reload of a barely-replicated note
   * find it again (SNV queries the hint relays first). Only touches the primary
   * (pathname) view; scc note tabs manage their own URL.
   */
  private canonicalizeUrl(event: NostrEvent): void {
    if (!window.location.pathname.startsWith('/note/')) return;
    if (!event.id) return;
    try {
      const canonical = `/note/${encodeNeventWithHints(event)}`;
      if (this.router.getCurrentPath() !== canonical) {
        this.router.replaceUrl(canonical);
      }
    } catch {
      // Encoding failed — leave the URL untouched.
    }
  }

  private async fetchAddressable(naddrRef: string): Promise<NostrEvent | null> {
    const articlesApi =
      ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
    const event = (await articlesApi?.fetchAddressableEvent(naddrRef)) ?? null;
    if (!event) {
      this.systemLogger.warn(
        'SNV',
        `Note not found (${naddrRef.slice(0, 16)}…)`
      );
      return null;
    }
    const username = UserProfileService.getInstance().getUsername(event.pubkey);
    const displayName = username
      ? username.length > 10
        ? `${username.substring(0, 10)}..`
        : username
      : 'User';
    this.systemLogger.info(
      'SNV',
      `Fetching ${displayName}'s note (${naddrRef.slice(0, 16)}…)...`
    );
    return event;
  }

  private async fetchNote(
    noteId: string,
    hintRelays: string[] = []
  ): Promise<NostrEvent | null> {
    // Cache-first: a note already loaded by a feed (e.g. the Bulk Delete list, or
    // the timeline) resolves instantly from the NoteService LRU and doesn't depend
    // on the read relays still carrying it — old notes often aren't there anymore.
    let event: NostrEvent | null =
      this.singleNoteApi.get()?.getCachedNote(noteId) ?? null;

    // Stage 0: persistent event store (NDK Dexie/IndexedDB, direct read). A
    // note seen in ANY previous session resolves here in milliseconds —
    // without waiting for relay sockets to connect — which is what makes a
    // browser reload of a deep link instant instead of racing the relay
    // boot. Relay stages below only run on store miss; the loaded note is
    // kept fresh by live updates.
    if (!event) {
      event =
        (await this.singleNoteApi.get()?.fetchEventFromStore(noteId)) ?? null;
      if (event) {
        this.systemLogger.info('SNV', 'Found in persistent event store');
      }
    }

    // Stage 1: Relay hints from the nevent itself. They name the relays where
    // the author's client saw the event — old notes often live ONLY there,
    // because generic read relays drop events they never subscribed to.
    if (!event && hintRelays.length > 0) {
      const result = await fetchNostrEvents({
        relays: hintRelays,
        ids: [noteId],
        limit: 1,
      });
      event = result.events[0] ?? null;
      if (event) {
        this.systemLogger.info(
          'SNV',
          `Found via relay hint (${hintRelays[0]})`
        );
      }
    }

    // Stage 2: the user's own read relays.
    if (!event) {
      const result = await fetchNostrEvents({
        relays: this.relayConfig.getReadRelays(),
        ids: [noteId],
        limit: 1,
      });
      event = result.events[0] ?? null;
    }

    // Fallback for replaceable events (NIP-33, kinds 30000–39999): the original
    // event id often no longer exists on relays because the author published an
    // updated version under the same coordinate. Look up any repost (kind 6/16)
    // that references this id, extract the `a`-tag coordinate, and fetch the
    // current version through the addressable pipeline. Without this, SNV links
    // from old bookmarks / old repost references show "Note not found".
    if (!event) {
      this.systemLogger.info('SNV', `Looking up newer version of this post…`);
      event = await resolveAddressableFromReferences(noteId);
    }

    if (!event) {
      this.systemLogger.warn('SNV', `Note not found (${noteId.slice(0, 8)})`);
      return null;
    }

    let authorPubkey = event.pubkey;
    if (event.kind === 6 || event.kind === 16) {
      const pTag = event.tags.find(tag => tag[0] === 'p');
      if (pTag?.[1]) authorPubkey = pTag[1];
    }

    const profileService = UserProfileService.getInstance();
    const username = profileService.getUsername(authorPubkey);
    const displayName = username
      ? username.length > 10
        ? `${username.substring(0, 10)}..`
        : username
      : 'User';

    this.systemLogger.info(
      'SNV',
      `Fetching ${displayName}'s note (${noteId.slice(0, 8)})...`
    );

    return event;
  }

  private async renderNote(event: NostrEvent): Promise<void> {
    // Repost unwrap: use the universal helper so the inner event is resolved
    // through (1) embedded JSON, (2) e-tag fetch via QuoteOrchestrator with
    // relay hint + outbound fallback, (3) for addressable inner kinds (30311
    // live stream, 30023 article, …) the a-tag fallback. The previous hex-id
    // fetch via fetchNote failed for replaceable events whose original id is
    // no longer carried by relays after the author published a newer version
    // under the same coordinate.
    if (event.kind === 6 || event.kind === 16) {
      const original = await getRepostsOriginalEvent(event);
      if (original === event) {
        // No source found at all — surface as "Original note not found"
        // rather than rendering the empty repost shell.
        this.showError(_('Original note not found'));
        return;
      }
      event = original;
    }

    this.container.innerHTML = '';

    // Accessibility: Page heading for screen readers
    const pageHeading = document.createElement('h1');
    pageHeading.className = 'visually-hidden';
    pageHeading.textContent = _('Single Post');
    this.container.appendChild(pageHeading);

    const isUserLoggedIn = this.authService.getCurrentUser() !== null;

    const noteElement = NoteUI.createNoteElement(event, {
      collapsible: false,
      islFetchStats: true,
      isLoggedIn: isUserLoggedIn,
      headerSize: 'large',
      depth: 0,
    });
    const snvWrapper = document.createElement('div');
    snvWrapper.className = 'snv-wrapper back-padder focus-flow-root';

    const repliesContainer = document.createElement('div');
    repliesContainer.className = 'snv-replies-container';

    snvWrapper.appendChild(noteElement);
    // NIP-51 curation set (kind 30004, e.g. Zap Cooking Recipe Packs): the
    // SNV is the only place that resolves the referenced items — the feed /
    // quote card stays light (see CurationSetRenderer).
    if (event.kind === 30004) {
      const curationItems = document.createElement('div');
      curationItems.className = 'snv-curation-items';
      snvWrapper.appendChild(curationItems);
      const { mountCurationSetItems } = await import(
        '../ui/note-rendering/CurationSetItems'
      );
      void mountCurationSetItems(event, curationItems);
    }
    snvWrapper.appendChild(repliesContainer);
    const footer = this.createFooter();
    if (footer) {
      snvWrapper.appendChild(footer);
    }

    this.container.appendChild(snvWrapper);

    const eventId = event.id;
    const eventPubkey = event.pubkey;
    if (!eventId || !eventPubkey) return;

    // For addressable events (NIP-33 kinds 30000–39999) the ISL, replies,
    // reactions and zap pipelines key off the coordinate (`kind:pubkey:d-tag`)
    // rather than the hex event id — see extractOriginalNoteId. ThreadManager
    // and LiveUpdatesManager therefore need the same identifier or they look
    // up the wrong slot.
    const effectiveNoteId = extractOriginalNoteId(event) ?? eventId;

    this.currentNoteId = effectiveNoteId;
    this.currentEvent = event;

    this.initializeManagers(effectiveNoteId, eventPubkey, repliesContainer);
    this.zapsListController.attach(effectiveNoteId, eventPubkey, noteElement);

    if (this.threadManager) {
      const quotedReposts = await this.threadManager.fetchQuotedReposts();
      await this.threadManager.loadReplies(quotedReposts);
    }

    this.restoreScrollPosition();
    this.liveUpdatesManager?.startLiveUpdates();
  }

  private initializeManagers(
    noteId: string,
    noteAuthor: string,
    _repliesContainer: HTMLElement
  ): void {
    // Cleanup existing manager before creating new one (prevents listener leaks on re-render)
    this.liveUpdatesManager?.destroy();

    this.threadManager = new ThreadManager({
      noteId,
      noteAuthor,
      container: this.container,
      rootKind: this.currentEvent?.kind,
      onStatsUpdate: (replies, quotedReposts) => {
        const isl = NoteUI.getInteractionStatusLine(noteId);
        void isl?.waitForInitialFetch().then(() => {
          isl.updateStats({ replies, quotedReposts });
          this.reactionsApi.get()?.updateCachedStats(noteId, {
            replies,
            quotedReposts,
          });
        });
      },
      onLoadZapsList: (replyId, authorPubkey, element) => {
        this.zapsListController.attach(replyId, authorPubkey, element);
      },
    });

    this.liveUpdatesManager = new LiveUpdatesManager({
      noteId,
      onLiveReply: reply => this.threadManager?.appendLiveReply(reply),
      onStatsUpdate: stats => {
        NoteUI.getInteractionStatusLine(noteId)?.updateStats(stats);
        // New reactions/zaps arrived — refresh the lists from the (already
        // updated) detailed stats cache so emojis and zap rows appear live.
        this.zapsListController.refresh(noteId);
      },
      onQuotedRepost: event => this.threadManager?.appendQuotedRepost(event),
      onZapAdded: targetNoteId => {
        this.zapsListController.refresh(targetNoteId);
      },
      onMuteUpdated: () => this.render(),
      onNoteDeleted: () => this.router.navigate('/timeline'),
    });
  }

  private createBackButton(
    text: string,
    onClick: () => void
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = 'btn btn--medium btn--passive';
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  }

  /**
   * Footer only carries the semantic "Back to Search Results" action — plain
   * Back lives in the global pcc back bar (NavigationDispatcher).
   */
  private createFooter(): HTMLElement | null {
    const footer = document.createElement('div');
    footer.className = 'snv-footer';

    const searchState = this.appState.getState('profileSearch');
    const cameFromSearch = searchState.navigatedToSNV && searchState.isActive;

    const pubkeyHex = searchState.pubkeyHex;
    if (cameFromSearch && pubkeyHex) {
      footer.appendChild(
        this.createBackButton('← Back to Search Results', () => {
          this.appState.setState('profileSearch', { navigatedToSNV: false });
          const npub = encodeNpub(pubkeyHex);
          this.router.navigate(`/profile/${npub}`);
        })
      );
      return footer;
    }

    return null;
  }

  private showError(message: string): void {
    this.container.innerHTML = `
      <div class="snv-error">
        <div class="snv-error__icon">!</div>
        <div class="snv-error__message">${message}</div>
      </div>
    `;
    const backBtn = document.createElement('button');
    backBtn.className = 'btn btn--medium btn--passive';
    backBtn.textContent = '← Back';
    backBtn.addEventListener('click', () => NavigationDispatcher.goBack());
    this.container.querySelector('.snv-error')?.appendChild(backBtn);
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  private setupMuteListener(): void {
    this.muteUpdatedSubscriptionId = this.eventBus.on(
      'mute:updated',
      (data?: { pubkey?: string }) => {
        if (data?.pubkey && this.currentEvent?.pubkey === data.pubkey) {
          this.router.navigate('/');
        }
      }
    );
  }

  public destroy(): void {
    window.removeEventListener('scroll', this.handleScrollCapture, true);
    if (this.scrollSaveTimer !== undefined) {
      clearTimeout(this.scrollSaveTimer);
      this.scrollSaveTimer = undefined;
      // Flush the pending debounced save instead of dropping it — a
      // navigation immediately after a scroll would otherwise lose the
      // last offset (e.g. deep thread scroll → open a reply at once).
      if (this.currentNoteId && this.container.isConnected) {
        saveScrollPosition(
          this.currentNoteId,
          findScrollableAncestor(this.container).scrollTop
        );
      }
    }

    this._zapsListController?.destroy();
    this._zapsListController = null;

    if (this.muteUpdatedSubscriptionId) {
      this.eventBus.off(this.muteUpdatedSubscriptionId);
    }

    this.liveUpdatesManager?.destroy();

    if (this.currentNoteId) {
      this.systemLogger.info(
        'SNV',
        `Stopping live updates for note ${this.currentNoteId.slice(0, 8)}`
      );
      this.singleNoteApi.get()?.stopLiveReplies(this.currentNoteId);
      this.reactionsApi.get()?.stopLiveReactions(this.currentNoteId);
    }

    this.container.remove();
  }
}
