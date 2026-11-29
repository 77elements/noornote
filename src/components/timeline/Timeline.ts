/**
 * Timeline UI
 * Pure UI component for displaying timeline events
 * Uses the timeline module API (via ModuleLoader) for data fetching
 */

import { View } from '../views/View';
import { _ } from '../../i18n';
import type {
  NewNotesInfo,
  FeedLoadRequest,
  TimelineModuleApi,
} from '../../modules/timeline/contracts';
import { ModuleLoader } from '../../core/ModuleLoader';
import { UserService } from '../../services/UserService';
import { diagLog } from '../../services/DiagnosticLogger';
import { RelayConfig } from '../../services/RelayConfig';
import { AuthService } from '../../services/AuthService';
import { InfiniteScroll } from '../ui/InfiniteScroll';
import { RefreshButton } from '../ui/RefreshButton';
import { webCommentsIncludeViewer } from '../../helpers/webCommentsIncludeViewer';
import { NnDropdown } from '../ui/NnDropdown';
import { TimelineStateManager } from './timeline-state/TimelineStateManager';
import { TimelineLifecycleManager } from './timeline-state/TimelineLifecycleManager';
import { TimelineUIStateHandler } from './timeline-ui/TimelineUIStateHandler';
import { TimelineEventHandler } from './timeline-ui/TimelineEventHandler';
import { TimelineRenderer } from './timeline-ui/TimelineRenderer';
import { ISLStatsUpdater } from './timeline-features/ISLStatsUpdater';
import { ScrollPositionManager } from './timeline-features/ScrollPositionManager';
import {
  type TimelineConfig,
  relayFilterUrl,
  timeRangeOf,
} from './TimelineConfig';
import { NoteUI } from '../ui/NoteUI';
import { TypedEventBus } from '../../core/TypedEventBus';
import { CacheManager } from '../../services/CacheManager';
import {
  isMarketplaceEnabled,
  isTimelineListingsEnabled,
} from '../../addons/marketplace/index';

export class Timeline extends View {
  private element: HTMLElement;
  private _timelineApi: TimelineModuleApi | null = null;
  private timelineApiPromise: Promise<TimelineModuleApi> | null = null;

  /**
   * Resolve the timeline module API, loading the module on demand.
   * Modules load asynchronously at boot — a TV mount racing the loader
   * (auto-login) previously hit a null API and killed the whole mount
   * (empty timeline, fixed in 1.5.0 hotfix).
   */
  private ensureTimelineApi(): Promise<TimelineModuleApi> {
    this.timelineApiPromise ??= (async () => {
      this._timelineApi ??=
        ModuleLoader.getInstance().getApi<TimelineModuleApi>('timeline');
      if (!this._timelineApi) {
        const api =
          await ModuleLoader.getInstance().ensure<TimelineModuleApi>(
            'timeline'
          );
        if (!api) {
          throw new Error('Timeline module failed to load');
        }
        this._timelineApi = api;
      }
      // Lifecycle teardown/control must never fire through the throwing
      // lazy proxy — hand the real API over the moment it exists. Optional
      // chaining: on the sync path the manager is not built yet (the
      // constructor then passes the already-resolved API directly).
      this.lifecycleManager?.setTimelineApi(this._timelineApi);
      return this._timelineApi;
    })();
    return this.timelineApiPromise;
  }

  /**
   * Lazy delegating handle for collaborators constructed before the module
   * has finished loading. Every consumer invokes methods (never destructures)
   * after data flow has started, so the API is guaranteed to be resolved by
   * the time any call executes.
   */
  private buildLazyApi(): TimelineModuleApi {
    return new Proxy({} as TimelineModuleApi, {
      get: (_target, prop) => {
        if (!this._timelineApi) {
          throw new Error('Timeline module API not ready yet');
        }
        const source = this._timelineApi as unknown as Record<
          string | symbol,
          unknown
        >;
        const value = source[prop];
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(this._timelineApi)
          : value;
      },
    });
  }

  private userService: UserService;

  /**
   * Post-initialization accessor. Every call site here runs after
   * initializeTimeline() awaited ensureTimelineApi() — a throw here would be
   * a genuine ordering bug, not a boot race.
   */
  private get timelineApi(): TimelineModuleApi {
    if (!this._timelineApi) {
      throw new Error('Timeline module API used before resolution');
    }
    return this._timelineApi;
  }
  private relayConfig: RelayConfig;
  private authService: AuthService;
  private infiniteScroll: InfiniteScroll;
  private userPubkey: string;
  /**
   * Typed description of this timeline's use case. Phase 0: built here but not
   * yet consumed downstream (behavior-preserving). See TimelineConfig.ts.
   */
  private readonly config: TimelineConfig;
  private refreshButton: RefreshButton | null = null;
  private viewDropdown: NnDropdown | null = null;
  // Phone placement of the Latest filter (see placeViewDropdown): the
  // matchMedia pair + header observer are torn down in destroy().
  private viewDropdownPlacementMq: MediaQueryList | null = null;
  private viewDropdownHeaderMo: MutationObserver | null = null;
  private viewDropdownAttachRetries = 0;
  private lookForNotesLink: HTMLElement | null = null;
  private lookForNotesLinkTimeout: number | null = null;

  // Managers
  private stateManager: TimelineStateManager;
  private lifecycleManager: TimelineLifecycleManager;
  private uiStateHandler: TimelineUIStateHandler;
  private eventHandler!: TimelineEventHandler;
  private renderer!: TimelineRenderer;
  private islStatsUpdater: ISLStatsUpdater;
  private scrollPositionManager: ScrollPositionManager;

  // TypedEventBus subscriptions
  private eventBus: TypedEventBus;
  private userLoginSubscriptionId?: string;
  private muteUpdatedSubscriptionId?: string;
  private hideSelfRepostsSubscriptionId?: string;

  private hideHighlightsSubscriptionId?: string;

  private showReactionsSubscriptionId?: string;
  private noteDeletedSubscriptionId?: string;
  private pullRefreshSubscriptionId?: string;
  private marketplaceToggleSubId?: string;
  private marketplaceTimelineToggleSubId?: string;
  private nsfwPreferenceHandler?: () => void;

  // Marketplace timeline injection (addon, lazy-loaded)
  private marketplaceInjector:
    | import('../../addons/marketplace/MarketplaceTimelineInjector').MarketplaceTimelineInjector
    | null = null;

  constructor(userPubkey: string, config: TimelineConfig) {
    super(); // Call View base class constructor
    this.userPubkey = userPubkey;
    // The caller hands in a typed use-case config; the whole component is driven
    // by it. See docs/todos/timeline-component-modularization.md.
    this.config = config;
    // Boot-race safe: the timeline module may still be loading when the TV
    // mounts right after auto-login. Managers get a lazy delegating handle;
    // initializeTimeline() awaits ensureTimelineApi() before its first call.
    const lazyApi = this.buildLazyApi();
    void this.ensureTimelineApi();
    this.userService = UserService.getInstance();
    this.relayConfig = RelayConfig.getInstance();
    this.authService = AuthService.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    this.element = this.createElement();
    this.infiniteScroll = new InfiniteScroll(() => this.handleLoadMore(), {
      loadingMessage: _('Loading more notes...'),
      // Prefetch the next page ~3-4 posts before the user hits the very last
      // loaded note, so new posts are already there instead of forcing a stop at
      // the end. The default 200px is < half a card and effectively only fires at
      // the last note.
      rootMargin: '0px 0px 1500px 0px',
    });

    // Initialize managers. The lifecycle manager starts with the resolved
    // API when the module was already up (sync path above) and null during
    // the login race — ensureTimelineApi() hands the API over on resolution.
    this.stateManager = new TimelineStateManager();
    this.lifecycleManager = new TimelineLifecycleManager(
      this._timelineApi,
      this.infiniteScroll
    );
    this.uiStateHandler = new TimelineUIStateHandler(this.element);
    this.islStatsUpdater = new ISLStatsUpdater(this.element);
    this.scrollPositionManager = new ScrollPositionManager(this.element);

    // Initialize renderer. No DOM ceiling — the full timeline stays mounted
    // (user decision 2026-11-14: loaded notes must never disappear).
    this.renderer = new TimelineRenderer(
      this.element,
      this.stateManager,
      this.uiStateHandler
    );

    this.setupViewDropdown();
    this.setupInfiniteScroll();
    this.setupRefreshButton();

    // Initialize event handler (requires refresh button, renderer, and dropdown to be set up first)
    this.eventHandler = new TimelineEventHandler(
      lazyApi,
      this.stateManager,
      this.uiStateHandler,
      this.refreshButton,
      this.element,
      this.viewDropdown,
      this.config,
      {
        onRenderEvents: () => this.renderer.renderEvents(),
        onAppendEvents: events => {
          this.renderer.appendNewEvents(events);
          void this.islStatsUpdater.fetchAndUpdateStats(events);
        },
        onPrependEvents: events => {
          this.renderer.prependNewEvents(events);
          void this.islStatsUpdater.fetchAndUpdateStats(events);
        },
        onInitializeTimeline: () => this.initializeTimeline(),
        onLoadComplete: () => this.infiniteScroll.revalidate(),
      }
    );

    // Listen for NSFW preference changes
    this.setupNSFWPreferenceListener();

    // Listen for mute list updates
    this.setupMuteListener();

    // Listen for note deletions
    this.setupDeleteListener();

    // Listen for pull-to-refresh events
    this.pullRefreshSubscriptionId = this.eventBus.on(
      'timeline:pull-refresh',
      () => this.handlePullToRefresh()
    );

    // Listen for user account switches (not for a single-author ProfileView)
    if (this.config.relays.kind !== 'author-outbox') {
      this.setupUserLoginListener();
    }

    // Listen for marketplace addon toggle (main timeline only)
    if (this.config.marketplaceInjection) {
      this.marketplaceToggleSubId = this.eventBus.on(
        'marketplace:toggle',
        (data: { enabled: boolean }) => {
          if (!data.enabled) {
            this.stopMarketplaceInjector();
          } else if (isTimelineListingsEnabled()) {
            void this.startMarketplaceInjector();
          }
        }
      );
      this.marketplaceTimelineToggleSubId = this.eventBus.on(
        'marketplace:timeline-toggle',
        (data: { enabled: boolean }) => {
          if (!data.enabled) {
            this.stopMarketplaceInjector();
          } else if (isMarketplaceEnabled()) {
            void this.startMarketplaceInjector();
          }
        }
      );
    }

    void this.initializeTimeline();
  }

  /**
   * Get the pubkey this timeline was created for
   */
  public getPubkey(): string {
    return this.userPubkey;
  }

  /**
   * The typed use-case config for this timeline (Phase 0 access point; consumers
   * are wired in later phases — see docs/todos/timeline-component-modularization.md).
   */
  public getConfig(): TimelineConfig {
    return this.config;
  }

  /**
   * Setup listener for NSFW preference changes
   */
  private setupNSFWPreferenceListener(): void {
    this.nsfwPreferenceHandler = () => {
      this.renderer.renderEvents();
    };
    window.addEventListener(
      'nsfw-preference-changed',
      this.nsfwPreferenceHandler
    );
  }

  /**
   * Setup listener for mute list updates
   */
  private setupMuteListener(): void {
    this.muteUpdatedSubscriptionId = this.eventBus.on(
      'mute:updated',
      async () => {
        // Re-fetch feed with updated mute list
        await this.eventHandler.handleRefreshClick();
      }
    );

    // Re-fetch when the self-repost visibility setting is toggled
    this.hideSelfRepostsSubscriptionId = this.eventBus.on(
      'settings:hide-self-reposts-changed',
      async () => {
        await this.eventHandler.handleRefreshClick();
      }
    );

    // Re-fetch when the highlights visibility setting is toggled
    // (global switch in Settings → UI, or per-user checkbox in ProfileView)
    this.hideHighlightsSubscriptionId = this.eventBus.on(
      'settings:hide-highlights-changed',
      async () => {
        await this.eventHandler.handleRefreshClick();
      }
    );

    // Re-fetch when the show-reactions setting is toggled
    // (global switch in Settings → UI, or per-user checkbox in ProfileView)
    this.showReactionsSubscriptionId = this.eventBus.on(
      'settings:show-reactions-changed',
      async () => {
        await this.eventHandler.handleRefreshClick();
      }
    );
  }

  /**
   * Setup listener for note deletions
   */
  private setupDeleteListener(): void {
    this.noteDeletedSubscriptionId = this.eventBus.on(
      'note:deleted',
      (data: { eventId: string }) => {
        // Remove note from state
        this.stateManager.removeEvent(data.eventId);

        // Remove single note-card from DOM (no full re-render)
        const card = this.element.querySelector<HTMLElement>(
          `.note-card[data-event-id="${data.eventId}"]`
        );
        if (card) {
          NoteUI.cleanupElement(card);
          card.remove();
        }
      }
    );
  }

  /**
   * Setup listener for user account switches
   * When user switches accounts, clear caches and reinitialize timeline
   */
  private setupUserLoginListener(): void {
    this.userLoginSubscriptionId = this.eventBus.on(
      'user:login',
      (data: { pubkey: string }) => {
        // Only reinitialize if pubkey actually changed
        if (data.pubkey !== this.userPubkey) {
          // Clear user-specific caches
          CacheManager.getInstance().clearUserSpecificCaches();

          // Update pubkey and reinitialize
          this.userPubkey = data.pubkey;
          void this.reinitialize();
        }
      }
    );
  }

  /**
   * Reinitialize timeline for new user
   * Stops polling, clears state, and loads new user's feed
   */
  private async reinitialize(): Promise<void> {
    // Stop polling and clear state
    this.lifecycleManager.pause();
    this.stateManager.clear();

    // Clear existing content — cleanup NoteUI internals first
    NoteUI.cleanupAll(this.element);
    const eventsContainer = this.element.querySelector('.timeline-events');
    if (eventsContainer) {
      eventsContainer.innerHTML = '';
    }

    // Reinitialize timeline with new user
    await this.initializeTimeline();
  }

  /**
   * Create the timeline container
   */
  private createElement(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'timeline';
    container.innerHTML = `
      <div class="timeline-header">
        <div class="timeline-view-selector">
          <!-- Custom dropdown will be mounted here -->
        </div>
        <div class="timeline-controls">
          <!-- The RefreshButton (refresh-new-notes) mounts here -->
        </div>
      </div>

      <div class="timeline-load-trigger" style="height: 20px;"></div>

      <div class="timeline-loading" style="display: none;">
        <div class="loading-spinner"></div>
        <p>${_('Loading more events...')}</p>
      </div>

      <div class="timeline-empty" style="display: none;">
        <h3>${
          this.config.source.kind === 'authors'
            ? _('No notes found')
            : _('No events found')
        }</h3>
        <p>${
          this.config.source.kind === 'authors'
            ? _('Nothing published here yet, or not available on your relays.')
            : _('Follow some users or check your relay connections.')
        }</p>
      </div>
    `;

    return container;
  }

  /**
   * Setup custom dropdown for view selection
   */
  private setupViewDropdown(): void {
    // Build dropdown options: Latest, Latest+Replies, Time Range, then user's relays (no aggregators)
    const baseOptions = [
      { value: 'latest', label: _('Latest') },
      { value: 'latest-replies', label: _('Latest + Replies') },
      { value: 'time-range', label: _('Time Range') },
    ];

    // Get user-configured read relays (excludes aggregator relays)
    const userRelays = this.relayConfig.getUserReadRelays();
    const relayOptions = userRelays.map(relayUrl => {
      // Extract domain from relay URL for label (remove wss:// or ws://)
      const label = relayUrl.replace(/^wss?:\/\//, '');
      return { value: `relay:${relayUrl}`, label };
    });

    const allOptions = [...baseOptions, ...relayOptions];

    this.viewDropdown = new NnDropdown({
      options: allOptions,
      // Reflect the actual config: the remembered feed mode (Latest /
      // Latest + Replies), or the relay filter seeded from shared
      // AppState state (e.g. picked on the Last-notes surface before
      // switching back to this tab).
      selectedValue: (() => {
        const relay = relayFilterUrl(this.config);
        return relay
          ? `relay:${relay}`
          : this.config.includeReplies
            ? 'latest-replies'
            : 'latest';
      })(),
      onChange: (value: string) => this.eventHandler.handleViewChange(value),
      className: 'timeline-primary-dropdown',
    });

    // Register with lifecycle manager for cleanup
    this.lifecycleManager.setViewDropdown(this.viewDropdown);

    // Mount dropdown
    const viewSelector = this.element.querySelector('.timeline-view-selector');
    if (viewSelector) {
      viewSelector.appendChild(this.viewDropdown.getElement());
    }

    // Phone placement: below tablet-big the Latest filter rides in the
    // tabs row (right next to the tabs dropdown); everywhere else it stays
    // in the header selector. Placement (incl. the header observer) is
    // self-anchoring in placeViewDropdown — the Timeline is constructed
    // detached and only becomes placeable once TimelineView appends it.
    this.viewDropdownPlacementMq = window.matchMedia('(max-width: 767.98px)');
    this.viewDropdownPlacementMq.addEventListener(
      'change',
      this.placeViewDropdown
    );
    this.placeViewDropdown();
  }

  /**
   * Place the Latest filter dropdown: in the tabs row on phones (directly
   * right of the tabs dropdown), in the header selector everywhere else.
   * Idempotent — called on init, breakpoint flips and tab-row rebuilds
   * (refreshTabRow removes the whole header; a parked dropdown dies with
   * it, the observer re-places it into the fresh row).
   */
  private placeViewDropdown = (): void => {
    const dropdownEl = this.viewDropdown?.getElement();
    if (!dropdownEl || !this.viewDropdownPlacementMq) return;
    // v2 Focus UI: the dropdown rides the shell (the phone timeline
    // header's dropdown cell or the wide content header) — this
    // placement machinery must not yank it back into the surface.
    if (dropdownEl.closest('#fv-header-timeline, [data-fv-header]')) return;
    // The Timeline is constructed detached (TimelineView appends it right
    // after) — wait for the attach, then anchor the header observer.
    const viewRoot = this.element.closest('.view-content--timeline');
    if (!viewRoot) {
      if (this.viewDropdownAttachRetries < 60) {
        this.viewDropdownAttachRetries++;
        requestAnimationFrame(this.placeViewDropdown);
      }
      return;
    }
    this.viewDropdownAttachRetries = 0;
    if (!this.viewDropdownHeaderMo) {
      this.viewDropdownHeaderMo = new MutationObserver(() => {
        if (this.viewDropdownPlacementMq?.matches) this.placeViewDropdown();
      });
      this.viewDropdownHeaderMo.observe(viewRoot, {
        childList: true,
        subtree: true,
      });
    }
    if (this.viewDropdownPlacementMq.matches) {
      const tabsRow = viewRoot.querySelector('.tabs');
      if (!tabsRow) return; // header not built (yet) — observer re-runs this
      const tabsDropdown = tabsRow.querySelector(
        ':scope > .timeline-secondary-dropdown'
      );
      if (tabsDropdown) {
        if (tabsDropdown.nextElementSibling === dropdownEl) return;
        tabsDropdown.after(dropdownEl);
      } else {
        if (dropdownEl.parentElement === tabsRow) return;
        tabsRow.appendChild(dropdownEl);
      }
    } else {
      const viewSelector = this.element.querySelector(
        '.timeline-view-selector'
      );
      if (viewSelector && dropdownEl.parentElement !== viewSelector) {
        viewSelector.appendChild(dropdownEl);
      }
    }
  };

  /**
   * Setup infinite scroll component
   */
  private setupInfiniteScroll(): void {
    const loadTrigger = this.element.querySelector(
      '.timeline-load-trigger'
    ) as HTMLElement;
    if (loadTrigger) {
      // Defer one frame: the Timeline is constructed BEFORE it is mounted
      // into .timeline-view__timeline (TimelineView.updateTimeline /
      // TribeView), so closest() can't find the scroll container yet and the
      // observer would start with viewport root — killing the rootMargin
      // prefetch until the next pause/resume cycle re-observes correctly.
      requestAnimationFrame(() => {
        if (!loadTrigger.isConnected) return;
        // Root = the actual scroll container, so rootMargin prefetch fires early.
        this.infiniteScroll.observe(
          loadTrigger,
          loadTrigger.closest('.timeline-view__timeline')
        );
      });
    }
  }

  /**
   * Setup refresh button for new notes
   */
  private setupRefreshButton(): void {
    this.refreshButton = new RefreshButton({
      newNotesCount: 0,
      authorPubkeys: [],
      onClick: () => this.eventHandler.handleRefreshClick(),
    });

    // Register with lifecycle manager for cleanup
    this.lifecycleManager.setRefreshButton(this.refreshButton);

    // Mount the refresh button into the controls cell (its portal home —
    // the FV header's tools row portals it out of here).
    const controls = this.element.querySelector('.timeline-controls');
    if (controls) {
      controls.appendChild(this.refreshButton.getElement());
    }

    // Setup "Look for new notes" link
    this.setupLookForNotesLink();
  }

  /**
   * Setup "Look for new notes" link (shown when polling might be stuck)
   */
  private setupLookForNotesLink(): void {
    const link = document.createElement('a');
    link.className = 'timeline-look-for-notes-link';
    link.href = '#';
    link.textContent = _('Look for new notes');
    link.style.display = 'none'; // Hidden by default

    link.addEventListener('click', e => {
      e.preventDefault();
      this.restartPolling();
    });

    this.lookForNotesLink = link;

    // Mount after refresh button
    const controls = this.element.querySelector('.timeline-controls');
    if (controls) {
      controls.appendChild(link);
    }

    // Show link when refresh button is hidden, hide when it's shown
    const originalShowMethod = this.refreshButton!.show.bind(
      this.refreshButton
    );
    const originalHideMethod = this.refreshButton!.hide.bind(
      this.refreshButton
    );

    this.refreshButton!.show = () => {
      originalShowMethod();
      this.lookForNotesLink!.style.display = 'none';
    };

    this.refreshButton!.hide = () => {
      originalHideMethod();
      this.lookForNotesLink!.style.display = 'block';
    };
  }

  /**
   * Handle pull-to-refresh: fetch new notes and prepend them
   */
  private async handlePullToRefresh(): Promise<void> {
    const pubkeys = this.stateManager.getFollowingPubkeys();
    const newestTimestamp = this.stateManager.getNewestTimestamp();
    if (pubkeys.length === 0 || newestTimestamp === 0) return;

    const newEvents =
      (await this.timelineApi.pollOnce(
        pubkeys,
        newestTimestamp,
        this.config.includeReplies,
        relayFilterUrl(this.config),
        this.config.muteExemptPubkey,
        this.config.applyWordFilter,
        webCommentsIncludeViewer(this.config),
        this.config.source.kind
      )) ?? [];

    if (newEvents.length > 0) {
      const unique = this.stateManager.prependEvents(newEvents);
      if (unique.length > 0) {
        this.renderer.prependNewEvents(unique);
        void this.islStatsUpdater.fetchAndUpdateStats(unique);
        this.timelineApi.resetPollingTimestamp(newEvents[0]!.created_at);
      }
    }

    // Hide refresh button — polling will show it again when new notes arrive
    if (this.refreshButton) {
      this.refreshButton.hide();
    }

    // Clear polled events cache so next poll cycle starts fresh
    this.timelineApi.getPolledEvents();

    // Scroll to top
    this.element.scrollTo({ top: 0, behavior: 'smooth' });

    // Restart polling so next cycle is fresh
    this.restartPolling();
  }

  /**
   * Restart polling for new notes (called when link is clicked)
   */
  private restartPolling(): void {
    // Hide link immediately
    if (this.lookForNotesLink) {
      this.lookForNotesLink.style.display = 'none';
    }

    // Stop and restart polling immediately
    this.timelineApi.stopPolling();
    this.doStartPolling(0);

    // Schedule link to reappear after 60s
    this.scheduleLookForNotesLinkVisibility();
  }

  /**
   * Start polling with the given initial delay
   * Centralizes polling configuration to avoid duplication
   */
  private doStartPolling(initialDelayMs: number): void {
    const newestTimestamp = this.stateManager.getNewestTimestamp();
    if (
      newestTimestamp === 0 ||
      this.stateManager.getFollowingPubkeys().length === 0
    ) {
      return;
    }

    this.timelineApi.startPolling(
      this.stateManager.getFollowingPubkeys(),
      newestTimestamp,
      (info: NewNotesInfo) => this.handleNewNotesDetected(info),
      this.config.includeReplies,
      initialDelayMs,
      relayFilterUrl(this.config),
      this.config.muteExemptPubkey,
      this.config.applyWordFilter,
      webCommentsIncludeViewer(this.config),
      this.config.source.kind
    );
  }

  /**
   * Handle load more request from infinite scroll component
   */
  private handleLoadMore(): void {
    this.eventHandler.handleLoadMore();
  }

  /**
   * Initialize timeline loading - pure UI orchestration
   */
  private async initializeTimeline(): Promise<void> {
    this.stateManager.setLoading(true);

    // Paint-latency instrumentation: the "app opens too slowly" reports need
    // a breakdown of WHERE the skeleton time goes (auth, follow list, relay
    // fetch, render). One diagLog per initialization, elapsed in ms.
    const t0 = performance.now();
    const marks: Record<string, number> = {};

    // Show skeleton loaders immediately (better UX than spinner)
    this.uiStateHandler.showSkeletonLoaders(5);
    this.uiStateHandler.hideEmptyState();

    try {
      // Wait for auth to be fully initialized (session restore, NIP-46, etc.)
      await this.authService.waitForInitialization();
      marks.authMs = Math.round(performance.now() - t0);

      // Boot-race guard: the timeline module may still be loading when the TV
      // mounts right after auto-login — await it before the first API call.
      await this.ensureTimelineApi();
      marks.apiMs = Math.round(performance.now() - t0);

      // Get authors to fetch from the config source: explicit authors (profile /
      // tribe) or the current user's following list.
      if (this.config.source.kind === 'authors') {
        this.stateManager.setFollowingPubkeys(this.config.source.pubkeys);
      } else {
        // TimelineView: show following list + current user's own posts
        let followingPubkeys = await this.userService.getUserFollowing(
          this.userPubkey
        );
        marks.followsMs = Math.round(performance.now() - t0);

        // Add current user to the list (to see own posts in timeline)
        if (!followingPubkeys.includes(this.userPubkey)) {
          followingPubkeys = [...followingPubkeys, this.userPubkey];
        }

        this.stateManager.setFollowingPubkeys(followingPubkeys);

        if (followingPubkeys.length <= 1) {
          // The user follows nobody yet. On the main timeline, fall back to the
          // curated starter feed + a friendly banner so the screen isn't a dead
          // end; as soon as they follow one person, this branch is skipped and
          // the real feed loads. Other views keep the plain empty error.
          if (this.config.curatedFallbackWhenEmpty) {
            const curated = this.timelineApi.getStarterPubkeys();
            this.stateManager.setFollowingPubkeys(curated);
            this.uiStateHandler.showCuratedFallbackBanner();
          } else {
            this.uiStateHandler.hideSkeletonLoaders();
            this.uiStateHandler.showError(
              'No following list found. Please follow some users first.'
            );
            return;
          }
        }
      }

      // Use TimelineModuleApi for loading
      const dateRange = timeRangeOf(this.config);
      const feedRequest: FeedLoadRequest = {
        followingPubkeys: this.stateManager.getFollowingPubkeys(),
        includeReplies: this.config.includeReplies,
        timeWindowHours: 1, // Both ProfileView and TimelineView start with 1h (auto-load extends if needed)
        config: this.config,
      };
      // Time range mode: use explicit since/until boundaries
      if (dateRange) {
        feedRequest.since = dateRange.since;
        feedRequest.until = dateRange.until;
      }
      const selectedRelay = relayFilterUrl(this.config);
      if (selectedRelay) {
        feedRequest.specificRelay = selectedRelay;
      }
      if (this.config.muteExemptPubkey) {
        feedRequest.exemptFromMuteFilter = this.config.muteExemptPubkey; // Don't filter profile user's notes in ProfileView
      }
      // Instant cache paint: paint from the LOCAL cache immediately (no
      // The Dexie cache holds notes from previous sessions — rendering them
      // now removes the relay-RTT wait entirely. Cold cache → null → the
      // classic skeleton-until-fetch path below runs unchanged.
      let cachePainted = false;
      // Relay pin: skip the cache paint. The Dexie cache query is
      // relay-blind (byAuthors ignores the subscription's relay set) —
      // it would paint notes from ANY relay into a pinned feed, and the
      // network merge below keeps them. Pinned feeds wait for the
      // ONLY_RELAY network fetch (authoritative); unpinned keep the
      // instant paint.
      if (!dateRange && !selectedRelay) {
        try {
          const cacheResult =
            await this.timelineApi.loadInitialFeedFromCache(feedRequest);
          if (cacheResult && cacheResult.events.length > 0) {
            marks.cacheMs = Math.round(performance.now() - t0);
            this.stateManager.setEvents(cacheResult.events);
            this.uiStateHandler.hideSkeletonLoaders();
            this.renderer.renderEvents();
            cachePainted = true;
            marks.paintAtMs = Math.round(performance.now() - t0);
          }
        } catch {
          // Best-effort: cache paint failure must never block the network path.
        }
      }

      const result = (await this.timelineApi.loadInitialFeed(feedRequest)) ?? {
        events: [],
        hasMore: false,
      };
      marks.fetchMs = Math.round(performance.now() - t0);

      if (cachePainted) {
        // Merge the fresh relay results into the cache-painted feed —
        // addEvents dedupes by id and keeps the descending order.
        const cacheCount = this.stateManager.getEvents().length;
        this.stateManager.addEvents(result.events);
        // Re-render only when the network actually added something.
        if (this.stateManager.getEvents().length > cacheCount) {
          this.renderer.renderEvents();
        }
      } else {
        this.stateManager.setEvents(result.events);
      }

      // Hide skeletons and render actual events
      this.uiStateHandler.hideSkeletonLoaders();
      this.renderer.renderEvents();
      marks.renderMs = Math.round(performance.now() - t0);
      diagLog('system', 'TV init timing', {
        ...marks,
        events: result.events.length,
      });
      if (import.meta.env.DEV) {
        console.debug(
          '[TV init]',
          JSON.stringify({ ...marks, events: result.events.length })
        );
      }
      // 0 notes (e.g. fresh profile with no posts) → empty state instead of
      // a blank section (renderEvents only ever HIDES the empty state).
      // Not shown when the cache already painted content.
      if (result.events.length === 0 && !cachePainted) {
        this.uiStateHandler.showEmptyState();
      }

      // Batch-fetch ISL stats for rendered notes (non-blocking)
      void this.islStatsUpdater.fetchAndUpdateStats(result.events);

      this.stateManager.setHasMore(result.hasMore);

      // Start polling for new notes (config opt-in; never in time range mode)
      if (this.config.polling && !dateRange) {
        this.startNewNotesPolling();
      }

      // Marketplace timeline injection (main timeline only)
      if (this.config.marketplaceInjection) {
        void this.startMarketplaceInjector();
      }
    } catch (error) {
      console.error('Failed to initialize timeline:', error);
      this.uiStateHandler.hideSkeletonLoaders();
      this.uiStateHandler.showError(
        'Failed to load timeline. Please check your connection.'
      );
    } finally {
      this.stateManager.setLoading(false);
      // Deadlock recheck: if the initial page is shorter than the viewport,
      // the sentinel is visible but the IntersectionObserver already consumed
      // its transition while we loaded — force a fresh evaluation so
      // loadMore fires (the re-check inside loadMoreEvents keeps it going).
      this.infiniteScroll.revalidate();
    }
  }

  /**
   * Start polling for new notes
   */
  private startNewNotesPolling(): void {
    this.doStartPolling(60000); // Start after 60 seconds
    this.scheduleLookForNotesLinkVisibility();
  }

  /**
   * Clear "Look for new notes" link timeout
   */
  private clearLookForNotesTimeout(): void {
    if (this.lookForNotesLinkTimeout !== null) {
      clearTimeout(this.lookForNotesLinkTimeout);
      this.lookForNotesLinkTimeout = null;
    }
  }

  /**
   * Schedule "Look for new notes" link to appear after 10s
   */
  private scheduleLookForNotesLinkVisibility(): void {
    this.clearLookForNotesTimeout();

    // Show link after 10s (if RefreshButton is still hidden)
    this.lookForNotesLinkTimeout = window.setTimeout(() => {
      if (this.lookForNotesLink && this.refreshButton) {
        const refreshButtonVisible =
          this.refreshButton.getElement().style.display !== 'none';
        if (!refreshButtonVisible) {
          this.lookForNotesLink.style.display = 'block';
        }
      }
    }, 10000);
  }

  /**
   * Handle new notes detected
   */
  private handleNewNotesDetected(info: NewNotesInfo): void {
    if (this.refreshButton) {
      void this.refreshButton.update(info.count, info.authorPubkeys);
    }
  }

  /**
   * Start marketplace listing injection if addon is enabled
   */
  private async startMarketplaceInjector(): Promise<void> {
    if (!isMarketplaceEnabled() || !isTimelineListingsEnabled()) return;

    const { MarketplaceTimelineInjector } = await import(
      '../../addons/marketplace/MarketplaceTimelineInjector'
    );
    this.marketplaceInjector = MarketplaceTimelineInjector.getInstance();
    await this.marketplaceInjector.start(card => {
      const header = this.element.querySelector('.timeline-header');
      if (header?.nextSibling) {
        this.element.insertBefore(card, header.nextSibling);
      }
    });
  }

  /**
   * Stop marketplace injector and remove injected cards from DOM
   */
  private stopMarketplaceInjector(): void {
    if (this.marketplaceInjector) {
      this.marketplaceInjector.destroy();
      this.marketplaceInjector = null;
    }
    // Remove any already-injected listing cards (marked via data attribute —
    // listing cards rendered inside reposts must survive this cleanup)
    this.element
      .querySelectorAll('[data-marketplace-injected]')
      .forEach(card => card.remove());
  }

  /**
   * Save view state (implements View base class)
   */
  public override saveState(): void {
    this.scrollPositionManager.save();
  }

  /**
   * Restore view state (implements View base class)
   */
  public override restoreState(): void {
    this.scrollPositionManager.restore();
  }

  /**
   * Get the DOM element
   */
  public getElement(): HTMLElement {
    return this.element;
  }

  /**
   * Pause background tasks (implements View base class)
   */
  public override pause(): void {
    this.lifecycleManager.pause();
    this.marketplaceInjector?.pause();
    this.clearLookForNotesTimeout();
    if (this.lookForNotesLink) {
      this.lookForNotesLink.style.display = 'none';
    }
  }

  /**
   * Resume background tasks (implements View base class)
   */
  public override resume(): void {
    const loadTrigger = this.element.querySelector(
      '.timeline-load-trigger'
    ) as HTMLElement;

    // Always restart polling (startPolling internally calls stopPolling first to avoid duplicates)
    this.lifecycleManager.resume(
      this.stateManager.getFollowingPubkeys(),
      this.stateManager.getNewestTimestamp(),
      (info: NewNotesInfo) => this.handleNewNotesDetected(info),
      this.config.includeReplies,
      loadTrigger,
      relayFilterUrl(this.config),
      this.config.muteExemptPubkey, // Don't filter profile user's notes in ProfileView
      this.config.applyWordFilter,
      this.config.source.kind
    );

    // Schedule "Look for new notes" link visibility
    this.scheduleLookForNotesLinkVisibility();

    // Update ISL with cached stats (from SNV visits)
    this.islStatsUpdater.updateFromCache(this.stateManager.getEvents());

    this.marketplaceInjector?.resume();
  }

  /**
   * Cleanup resources
   */
  public destroy(): void {
    if (this.userLoginSubscriptionId) {
      this.eventBus.off(this.userLoginSubscriptionId);
    }
    if (this.muteUpdatedSubscriptionId) {
      this.eventBus.off(this.muteUpdatedSubscriptionId);
    }
    if (this.hideSelfRepostsSubscriptionId) {
      this.eventBus.off(this.hideSelfRepostsSubscriptionId);
    }
    if (this.hideHighlightsSubscriptionId) {
      this.eventBus.off(this.hideHighlightsSubscriptionId);
    }
    if (this.showReactionsSubscriptionId) {
      this.eventBus.off(this.showReactionsSubscriptionId);
    }
    if (this.noteDeletedSubscriptionId) {
      this.eventBus.off(this.noteDeletedSubscriptionId);
    }
    if (this.pullRefreshSubscriptionId) {
      this.eventBus.off(this.pullRefreshSubscriptionId);
    }
    if (this.marketplaceToggleSubId) {
      this.eventBus.off(this.marketplaceToggleSubId);
    }
    if (this.marketplaceTimelineToggleSubId) {
      this.eventBus.off(this.marketplaceTimelineToggleSubId);
    }
    if (this.nsfwPreferenceHandler) {
      window.removeEventListener(
        'nsfw-preference-changed',
        this.nsfwPreferenceHandler
      );
    }
    if (this.viewDropdownPlacementMq) {
      this.viewDropdownPlacementMq.removeEventListener(
        'change',
        this.placeViewDropdown
      );
      this.viewDropdownPlacementMq = null;
    }
    this.viewDropdownHeaderMo?.disconnect();
    this.viewDropdownHeaderMo = null;
    this.clearLookForNotesTimeout();
    this.marketplaceInjector?.destroy();
    this.marketplaceInjector = null;
    this.lifecycleManager.destroy();
    NoteUI.cleanupAll(this.element);
    this.element.remove();
  }
}
