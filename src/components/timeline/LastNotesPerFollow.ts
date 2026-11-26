/**
 * LastNotesPerFollow
 *
 * A standalone timeline-like view that shows the single newest note of EACH
 * followed user, the freshest author first. Lets you catch people who only post
 * weekly/monthly — they surface here instead of drowning under the daily posters
 * in the main feed (inspired by Notedeck's "Contacts (last notes)").
 *
 * Read-only: derived from the follow list, no polling, no storage, no list sync.
 * It deliberately does NOT touch the main Timeline component — it reuses the
 * decoupled building blocks (state manager, renderer, ISL stats, infinite scroll)
 * so the sensitive feed machinery stays untouched.
 *
 * Data: FeedOrchestrator.loadLatestPerAuthor() fetches one-note-per-author across
 * all follows up front (batched per-author limit:1 filters) and returns the full
 * sorted list. The view then paginates the DISPLAY — first 20, then +20 on scroll.
 */

import { View } from '../views/View';
import { _ } from '../../i18n';
import { ModuleLoader } from '../../core/ModuleLoader';
import { UserService } from '../../services/UserService';
import { AuthService } from '../../services/AuthService';
import { AppState } from '../../services/AppState';
import { RelayConfig } from '../../services/RelayConfig';
import { InfiniteScroll } from '../ui/InfiniteScroll';
import { NnDropdown } from '../ui/NnDropdown';
import {
  getSavedFeedMode,
  saveFeedMode,
  type FeedMode,
} from './TimelineConfig';
import { TimelineStateManager } from './timeline-state/TimelineStateManager';
import { TimelineUIStateHandler } from './timeline-ui/TimelineUIStateHandler';
import { TimelineRenderer } from './timeline-ui/TimelineRenderer';
import { ISLStatsUpdater } from './timeline-features/ISLStatsUpdater';
import { ScrollPositionManager } from './timeline-features/ScrollPositionManager';
import { NoteUI } from '../ui/NoteUI';
import { SystemLogger } from '../../services/SystemLogger';
import type { TimelineModuleApi } from '../../modules/timeline/contracts';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

/** How many author-cards to reveal per display page. */
const PAGE_SIZE = 20;

export class LastNotesPerFollow extends View {
  private element: HTMLElement;
  private userPubkey: string;

  private userService: UserService;
  private authService: AuthService;

  private stateManager: TimelineStateManager;
  private uiStateHandler: TimelineUIStateHandler;
  private renderer: TimelineRenderer;
  private islStatsUpdater: ISLStatsUpdater;
  private scrollPositionManager: ScrollPositionManager;
  private infiniteScroll: InfiniteScroll;
  private viewDropdown: NnDropdown | null = null;

  /** Full sorted result (one note per author); the display is paginated from this. */
  private allEvents: NostrEvent[] = [];
  /** How many of allEvents are currently rendered. */
  private shownCount = 0;
  private loading = false;
  /** A load was requested while one was in flight (fast relay switch or
   * Refresh during a slow single-relay fetch): re-run it when the
   * current load settles, so the LAST picked filter always wins
   * instead of the click being silently swallowed. */
  private pendingLoad = false;

  constructor(userPubkey: string) {
    super();
    this.userPubkey = userPubkey;
    this.userService = UserService.getInstance();
    this.authService = AuthService.getInstance();

    this.element = this.createElement();

    this.stateManager = new TimelineStateManager();
    this.uiStateHandler = new TimelineUIStateHandler(this.element);
    this.renderer = new TimelineRenderer(
      this.element,
      this.stateManager,
      this.uiStateHandler
    );
    this.islStatsUpdater = new ISLStatsUpdater(this.element);
    this.scrollPositionManager = new ScrollPositionManager(this.element);

    this.infiniteScroll = new InfiniteScroll(() => this.handleLoadMore(), {
      loadingMessage: _('Loading more…'),
      rootMargin: '0px 0px 1200px 0px',
    });

    this.element
      .querySelector('[data-action="refresh"]')
      ?.addEventListener('click', () => void this.load());

    this.setupViewDropdown();

    void this.load();
  }

  /**
   * Feed selector: Latest / Latest + Replies (the same shared preference
   * the main timeline uses — StorageKeys.TIMELINE_VIEW) plus the user's
   * read relays. The relay filter is SHARED state
   * (AppState.timeline.selectedRelay): both surfaces read AND write it,
   * so a relay picked on the main timeline carries into this view and
   * back. Time Range stays omitted (no window on a per-author-latest
   * list); a relay pick implies plain Latest, mirroring the main
   * timeline's handleViewChange.
   */
  private setupViewDropdown(): void {
    const baseOptions = [
      { value: 'latest', label: _('Latest') },
      { value: 'latest-replies', label: _('Latest + Replies') },
    ];
    const relayOptions = RelayConfig.getInstance()
      .getUserReadRelays()
      .map(relayUrl => ({
        value: `relay:${relayUrl}`,
        label: relayUrl.replace(/^wss?:\/\//, ''),
      }));

    const selectedRelay =
      AppState.getInstance().getState('timeline').selectedRelay;
    this.viewDropdown = new NnDropdown({
      options: [...baseOptions, ...relayOptions],
      selectedValue: selectedRelay
        ? `relay:${selectedRelay}`
        : getSavedFeedMode(),
      onChange: (value: string) => {
        if (value.startsWith('relay:')) {
          const relayUrl = value.substring(6);
          saveFeedMode('latest'); // a relay pick implies plain Latest
          AppState.getInstance().setState('timeline', {
            selectedRelay: relayUrl,
          });
        } else {
          const mode: FeedMode =
            value === 'latest-replies' ? 'latest-replies' : 'latest';
          saveFeedMode(mode);
          AppState.getInstance().setState('timeline', { selectedRelay: null });
        }
        void this.load();
      },
      className: 'timeline-primary-dropdown',
    });
    const mount = this.element.querySelector('.timeline-view-selector');
    if (mount) mount.appendChild(this.viewDropdown.getElement());
  }

  /** Lazy getter (never cache getApi in the constructor — avoids null-forever timing bugs). */
  private get timelineApi(): TimelineModuleApi | null {
    return ModuleLoader.getInstance().getApi<TimelineModuleApi>('timeline');
  }

  private createElement(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'timeline timeline--last-notes';
    container.innerHTML = `
      <div class="timeline-header">
        <div class="timeline-view-selector"></div>
        <div class="timeline-controls">
          <button class="btn-v2 btn-v2--filled btn--refresh" type="button" data-action="refresh">${_('Refresh')}</button>
        </div>
      </div>

      <div class="timeline-load-trigger" style="height: 20px;"></div>

      <div class="timeline-loading" style="display: none;">
        <div class="loading-spinner"></div>
        <p>${_('Loading more events...')}</p>
      </div>

      <div class="timeline-empty" style="display: none;">
        <h3>${_('No notes found')}</h3>
        <p>${_('Follow some users or check your relay connections.')}</p>
      </div>
    `;
    return container;
  }

  /** Fetch (or re-fetch) the latest note per follow and render the first page. */
  private async load(): Promise<void> {
    if (this.loading) {
      this.pendingLoad = true;
      return;
    }
    this.loading = true;
    this.setRefreshDisabled(true);

    // Reset list + DOM.
    this.allEvents = [];
    this.shownCount = 0;
    this.stateManager.clear();
    NoteUI.cleanupAll(this.element);
    this.element
      .querySelectorAll<HTMLElement>('.note-card')
      .forEach(card => card.remove());
    this.infiniteScroll.pause();
    this.uiStateHandler.hideEmptyState();
    this.uiStateHandler.showSkeletonLoaders(5);

    try {
      await this.authService.waitForInitialization();

      const followingPubkeys = await this.userService.getUserFollowing(
        this.userPubkey
      );
      if (followingPubkeys.length === 0) {
        this.uiStateHandler.hideSkeletonLoaders();
        this.uiStateHandler.showEmptyState();
        return;
      }

      const api = this.timelineApi;
      if (!api) {
        this.uiStateHandler.hideSkeletonLoaders();
        this.uiStateHandler.showError(
          _('Timeline not ready. Please try again.')
        );
        return;
      }

      // Read the shared relay filter at CALL time: every load path
      // (dropdown pick, Refresh button, tab re-entry) re-fetches with
      // the filter that's active right now — the Refresh button
      // therefore always reloads per BOTH dropdowns' current values.
      const selectedRelay =
        AppState.getInstance().getState('timeline').selectedRelay ?? undefined;

      this.allEvents = await api.loadLatestPerAuthor(
        followingPubkeys,
        selectedRelay ? false : getSavedFeedMode() === 'latest-replies', // relay implies plain Latest; otherwise the shared Latest / Latest+Replies preference
        true, // apply Word Filter addon when enabled (processEvents checks internally)
        selectedRelay
      );

      this.uiStateHandler.hideSkeletonLoaders();

      if (this.allEvents.length === 0) {
        this.uiStateHandler.showEmptyState();
        return;
      }

      // First display page.
      const firstPage = this.allEvents.slice(0, PAGE_SIZE);
      this.shownCount = firstPage.length;
      this.stateManager.setEvents(firstPage);
      this.renderer.renderEvents();
      void this.islStatsUpdater.fetchAndUpdateStats(firstPage);

      this.setupInfiniteScroll();
    } catch (error) {
      SystemLogger.getInstance().warn(
        'LastNotesPerFollow',
        `Failed to load: ${String(error)}`
      );
      this.uiStateHandler.hideSkeletonLoaders();
      this.uiStateHandler.showError(
        'Failed to load. Please check your connection.'
      );
    } finally {
      this.loading = false;
      this.setRefreshDisabled(false);
      if (this.pendingLoad) {
        this.pendingLoad = false;
        void this.load();
      }
    }
  }

  private setupInfiniteScroll(): void {
    const loadTrigger = this.element.querySelector(
      '.timeline-load-trigger'
    ) as HTMLElement | null;
    if (!loadTrigger) return;
    // Defer one frame: this component is constructed BEFORE it is mounted
    // into .timeline-view__timeline (TimelineView.updateTimeline), so
    // closest() can't find the scroll container yet — the observer would
    // start with viewport root and the rootMargin prefetch would be dead
    // until the next pause/resume cycle. Same fix as Timeline.ts.
    requestAnimationFrame(() => {
      if (!loadTrigger.isConnected) return;
      this.infiniteScroll.observe(
        loadTrigger,
        loadTrigger.closest('.timeline-view__timeline')
      );
      if (this.shownCount >= this.allEvents.length) this.infiniteScroll.pause();
    });
  }

  /** Reveal the next display page from the already-fetched, sorted list (no network). */
  private handleLoadMore(): void {
    if (this.shownCount >= this.allEvents.length) {
      this.infiniteScroll.pause();
      return;
    }
    const next = this.allEvents.slice(
      this.shownCount,
      this.shownCount + PAGE_SIZE
    );
    if (next.length === 0) {
      this.infiniteScroll.pause();
      return;
    }
    this.stateManager.addEvents(next);
    this.renderer.appendNewEvents(next);
    void this.islStatsUpdater.fetchAndUpdateStats(next);
    this.shownCount += next.length;
    this.infiniteScroll.refresh();
    if (this.shownCount >= this.allEvents.length) this.infiniteScroll.pause();
  }

  private setRefreshDisabled(disabled: boolean): void {
    const btn = this.element.querySelector(
      '[data-action="refresh"]'
    ) as HTMLButtonElement | null;
    if (btn) btn.disabled = disabled;
  }

  public getElement(): HTMLElement {
    return this.element;
  }

  public override saveState(): void {
    this.scrollPositionManager.save();
  }

  public override restoreState(): void {
    this.scrollPositionManager.restore();
  }

  public override pause(): void {
    this.infiniteScroll.pause();
  }

  public override resume(): void {
    if (this.shownCount < this.allEvents.length) this.infiniteScroll.resume();
  }

  public destroy(): void {
    this.viewDropdown?.destroy();
    this.viewDropdown = null;
    this.infiniteScroll.destroy();
    NoteUI.cleanupAll(this.element);
    this.element.remove();
  }
}
