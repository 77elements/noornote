/**
 * TimelineView
 * PCC-View for displaying timeline with tribe tabs
 *
 * Features:
 * - Tab-based navigation: "Timeline" (all follows) + tribe tabs
 * - Horizontal scrollable tabs for many tribes
 * - "Edit" link to open TribeSecondaryManager
 *
 * @purpose Main timeline view with integrated tribe filtering
 * @used-by Router (/ route)
 */

import { View } from './View';
import { _ } from '../../i18n';
import { Timeline } from '../timeline/Timeline';
import { LastNotesPerFollow } from '../timeline/LastNotesPerFollow';
import { NnDropdown } from '../ui/NnDropdown';
import {
  followingTimelineConfig,
  tribeTimelineConfig,
  type TimelineConfig,
} from '../timeline/TimelineConfig';
import { TypedEventBus } from '../../core/TypedEventBus';
import { AuthService } from '../../services/AuthService';
import { AppState } from '../../services/AppState';
import { SystemLogger } from '../../services/SystemLogger';
import {
  isBookmarksUiActive,
  isFocusUiActive,
  isTribesUiActive,
} from '../../helpers/focusUiSetting';
import { createFocusViewHeader } from '../../helpers/focusViewHeader';

type TabType = 'timeline' | 'last-notes' | 'tribe';

interface TabInfo {
  type: TabType;
  id: string; // 'timeline', 'last-notes', or tribe folder ID
  name: string; // Display name
}

export class TimelineView extends View {
  private container: HTMLElement;
  private timeline: Timeline | LastNotesPerFollow | null = null;
  private eventBus: TypedEventBus;
  private authService: AuthService;
  private currentTabId: string = 'timeline';
  private tabs: TabInfo[] = [];
  private userPubkey: string = '';
  private userLoginSubscriptionId: string | null = null;
  private isRendering: boolean = false;
  private pendingRerender: boolean = false;
  /** The login pubkey that requested the deferred rerender — render()
   * cancels the pending rebuild when it already built with this account. */
  private pendingLoginPubkey: string | null = null;
  // Tab-row rebuild serialization: several tribe:updated events can fire
  // in quick succession (e.g. folder create emits twice). Interleaved
  // async rebuilds would corrupt this.tabs (core tabs pushed sync, tribe
  // tabs after the dynamic import — the resets overwrite each other and
  // the tribe pushes pile up). One rebuild at a time; late events coalesce
  // into exactly one more run.
  private tabRowRefreshing = false;
  private tabRowRefreshPending = false;
  /** Tribes-gate state at the last tab build — resume() re-checks it: a
   * cached surface must not show stale tribe tabs after the object was
   * hidden/unhidden from the start view (dependency graph: hidden object
   * = feature vanishes everywhere, also on re-focus). */
  private tribesActiveAtTabBuild: boolean = false;
  /** Bookmark gate at last render — ISL icons are built per note card;
   * a hidden-objects flip needs a full re-render to apply to the live
   * notes (the tab row alone isn't enough). */
  private bookmarksGateAtRender: boolean = false;
  private hiddenSubId: string | null = null;
  /** v2: the native secondary selector (`.timeline-secondary-dropdown`)
   * — the wide focus header's tab dropdown. Hidden at its surface home
   * next to the tabs row, portaled by the focus stage; rebuilt with the
   * header (tribe edits), destroyed with the view. */
  private secondaryDropdown: NnDropdown | null = null;

  constructor() {
    super();
    this.eventBus = TypedEventBus.getInstance();
    this.authService = AuthService.getInstance();
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--timeline';
    this.setupUserLoginListener();
    void this.render();
  }

  /**
   * Setup listener for user account switches
   * When user switches accounts, re-render entire view with new user's tribes
   */
  private setupUserLoginListener(): void {
    this.userLoginSubscriptionId = this.eventBus.on(
      'user:login',
      (data: { pubkey: string }) => {
        // Only re-render if pubkey actually changed
        if (data.pubkey !== this.userPubkey) {
          this.userPubkey = data.pubkey;
          this.currentTabId = 'timeline'; // Reset to Timeline tab
          if (this.isRendering) {
            // Deferred: remember WHICH login asked — the in-flight render
            // awaited auth init and may already have built with this very
            // account (boot session-restore). render() then cancels the
            // duplicate instead of building the whole timeline twice
            // (double flash, doubled load time).
            this.pendingRerender = true;
            this.pendingLoginPubkey = data.pubkey;
          } else {
            this.rerender();
          }
        }
      }
    );

    // Re-render when Tribes addon is toggled (adds/removes tribe tabs)
    this.eventBus.on('tribes:addon-toggle', () => {
      this.currentTabId = 'timeline';
      this.rerender();
    });

    // Rebuild the tab row when a tribe changes (created/renamed/reordered/
    // deleted — also from the v2 Tribes surface). In-place: the active tab
    // and the timeline stay untouched.
    this.eventBus.on('tribe:updated', () => {
      void this.refreshTabRow();
    });

    // Hidden-objects gate flipped while this view is LIVE (workspace
    // switch from the top bar while the surface stays focused): tribes
    // flip rebuilds the tab row in place; the bookmark flip rebuilds the
    // whole view (the ISL bookmark icons are baked into the rendered
    // note cards). Both gates re-read fresh on every rebuild.
    this.hiddenSubId = this.eventBus.on('focus:objects-hidden-changed', () => {
      const tribesChanged = isTribesUiActive() !== this.tribesActiveAtTabBuild;
      const bookmarksChanged =
        isBookmarksUiActive() !== this.bookmarksGateAtRender;
      if (!tribesChanged && !bookmarksChanged) return;
      this.bookmarksGateAtRender = isBookmarksUiActive();
      if (bookmarksChanged) this.rerender();
      else void this.refreshTabRow();
    });
  }

  /**
   * Re-render entire view (for account switch)
   */
  private rerender(): void {
    const logger = SystemLogger.getInstance();

    // If currently rendering, mark pending and return
    if (this.isRendering) {
      logger.info('TimelineView', 'rerender() deferred - render in progress');
      this.pendingRerender = true;
      return;
    }

    logger.info('TimelineView', 'rerender() called');

    // Destroy existing timeline
    if (this.timeline) {
      this.timeline.destroy();
      this.timeline = null;
    }

    // Clear container and re-render
    this.container.innerHTML = '';
    void this.render();
  }

  /**
   * Render the view
   */
  private async render(): Promise<void> {
    const logger = SystemLogger.getInstance();

    // Prevent parallel render calls
    this.isRendering = true;
    this.pendingRerender = false;
    this.pendingLoginPubkey = null;

    // Wait for auth service to initialize (handles session restore)
    await this.authService.waitForInitialization();

    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) {
      this.container.innerHTML = `<div class="timeline-view__error">${_('Please login to view timeline')}</div>`;
      this.isRendering = false;
      return;
    }

    this.userPubkey = currentUser.pubkey;

    // Shared heading: the bare h1, hooked via .fv.fv--social-media.
    // Write Note lives ONCE — the side stack's primary action row (v2) /
    // the +New Post dropup (v1).
    const titleRow = createFocusViewHeader({
      title: _('Social Media'),
      object: 'social-media',
    });

    this.container.appendChild(titleRow);

    // Build tabs: Timeline first, then tribes (async for addon lazy-loading)
    this.bookmarksGateAtRender = isBookmarksUiActive();
    await this.buildTabs();

    // The tab bar always carries at least Timeline + Last notes per follow.
    if (this.tabs.length > 1) {
      this.container.appendChild(this.buildHeader());
    }

    // Timeline container
    const timelineContainer = document.createElement('div');
    timelineContainer.className = 'timeline-view__timeline';
    this.container.appendChild(timelineContainer);

    // Create initial timeline (all follows)
    await this.updateTimeline();

    // Done rendering
    this.isRendering = false;

    // If rerender was requested during render, do it now — unless the
    // deferred request was a login whose account the render ALREADY used
    // (auth init resolved mid-render): the rebuild would be a pure
    // duplicate of what is on screen.
    if (this.pendingRerender) {
      logger.info('TimelineView', 'Processing deferred rerender');
      const duplicateLogin =
        this.pendingLoginPubkey !== null &&
        this.pendingLoginPubkey === this.userPubkey;
      this.pendingRerender = false;
      this.pendingLoginPubkey = null;
      if (!duplicateLogin) this.rerender();
    }
  }

  /**
   * Build the tab-row header: the scrollable tabs plus the "Edit tribes"
   * link (classic UI only — it opens the tribes list tab).
   */
  private buildHeader(): HTMLElement {
    const header = document.createElement('div');
    header.className = 'timeline-view__header';

    // Tabs container (horizontal scrollable)
    const tabsContainer = document.createElement('div');
    tabsContainer.className = 'timeline-view__tabs-container';

    // Tabs wrapper for horizontal scroll. Identity marker: the Tabs
    // component tags THIS row's collapsed dropdown with the
    // timeline-secondary-dropdown class — the stable JS identification
    // hook (v1 placement + v2 portal), v1 and v2, every breakpoint.
    const tabsWrapper = document.createElement('div');
    tabsWrapper.className = 'tabs tabs--scrollable';
    tabsWrapper.setAttribute(
      'data-dropdown-identity',
      'timeline-secondary-dropdown'
    );

    // Create all tabs
    this.tabs.forEach(tab => {
      const isActive = tab.id === this.currentTabId;
      const tabEl = this.createTab(tab, isActive);
      tabsWrapper.appendChild(tabEl);
    });

    tabsContainer.appendChild(tabsWrapper);

    // Edit tribes action — split by interface: classic shows the link
    // beside the row (at every breakpoint — no dropdown carries the
    // action there); the Focus UI rides the action as the LAST option
    // of the native secondary dropdown instead (the Tribes object is
    // one grid circle away).
    if (isTribesUiActive() && !isFocusUiActive()) {
      const editLink = document.createElement('button');
      editLink.className = 'btn-v2 btn-v2--outline timeline-view__edit-link';
      editLink.textContent = _('Edit tribes');
      editLink.addEventListener('click', () =>
        this.eventBus.emit('list:open', { listType: 'tribes' })
      );
      tabsContainer.appendChild(editLink);
    }

    // v2: the native secondary selector — the focus header's tab
    // dropdown, built as a real NnDropdown (NOT the collapsed-tabs
    // artifact: the surface keeps its plain tab row as the switching
    // engine, the header carries the native dropdown on EVERY
    // breakpoint). Hidden at this surface home (CSS), portaled into the
    // timeline header's dropdowns cell.
    if (isFocusUiActive()) {
      const openTribes = (): void => {
        this.eventBus.emit('list:open', { listType: 'tribes' });
      };
      this.secondaryDropdown?.destroy();
      this.secondaryDropdown = new NnDropdown({
        options: [
          ...this.tabs.map(tab => ({ value: tab.id, label: tab.name })),
          // The tribes action as the last option (the classic link's v2
          // replacement) — the sentinel value can never collide with a
          // tab id (tribe folder ids are hex).
          ...(isTribesUiActive()
            ? [{ value: '__edit-tribes', label: _('Edit tribes') }]
            : []),
        ],
        selectedValue: this.currentTabId,
        onChange: value => {
          if (value === '__edit-tribes') {
            openTribes();
            return;
          }
          // Selecting an option clicks the real tab — the caller's own
          // listener does the switching, the dropdown only mirrors
          // (same contract as the Tabs component's collapsed dropdown).
          const btn = [...tabsWrapper.children].find(
            el => (el as HTMLElement).dataset.tabId === value
          ) as HTMLElement | undefined;
          btn?.click();
        },
        className: 'timeline-secondary-dropdown',
      });
      tabsContainer.appendChild(this.secondaryDropdown.getElement());
    }

    header.appendChild(tabsContainer);
    return header;
  }

  /**
   * Rebuild the tab row in place after tribe edits (`tribe:updated`):
   * tabs re-derive from the tribes list while the active tab survives
   * renames — only a deleted current tribe falls back to the main
   * timeline. No full rerender: the timeline and its scroll position
   * stay untouched. The v2 Tribes surface edits run through this too.
   */
  private async refreshTabRow(): Promise<void> {
    // The initial render builds its own tabs (buildTabs in flight) — a
    // concurrent second build would duplicate the tribe pushes (both
    // resumes append after the other's reset). Drop the event: the
    // in-flight buildTabs reads the tribes source AFTER its await, so it
    // already picks up whatever fired here.
    if (this.isRendering) return;
    // Serialize: late events coalesce into one more run instead of
    // interleaving with a running rebuild.
    if (this.tabRowRefreshing) {
      this.tabRowRefreshPending = true;
      return;
    }
    this.tabRowRefreshing = true;
    try {
      await this.buildTabs();
      if (!this.tabs.some(tab => tab.id === this.currentTabId)) {
        this.currentTabId = 'timeline';
        await this.updateTimeline();
      }
      const timelineContainer = this.container.querySelector(
        '.timeline-view__timeline'
      );
      // The native secondary dropdown dies with the header (it lives in
      // it) — destroy FIRST: its document listeners must detach before
      // the element goes, portaled or not.
      this.secondaryDropdown?.destroy();
      this.secondaryDropdown = null;
      this.container.querySelector('.timeline-view__header')?.remove();
      if (this.tabs.length > 1 && timelineContainer) {
        this.container.insertBefore(this.buildHeader(), timelineContainer);
      }
    } finally {
      this.tabRowRefreshing = false;
      if (this.tabRowRefreshPending) {
        this.tabRowRefreshPending = false;
        await this.refreshTabRow();
      }
    }
  }

  /**
   * Build tabs array: Timeline + all tribes
   */
  private async buildTabs(): Promise<void> {
    this.tabs = [];

    // First tab: Timeline (all follows)
    this.tabs.push({
      type: 'timeline',
      id: 'timeline',
      name: _('Timeline'),
    });

    // Fixed second tab: newest note from each followed user, freshest author first.
    // Core, always present (derived from the follow list) — sits before the tribes.
    this.tabs.push({
      type: 'last-notes',
      id: 'last-notes',
      name: _('Last notes per follow'),
    });

    // Add tribe tabs (addon on AND Tribes object not hidden — hidden
    // means no tabs AND no lists/tribes load, RAM principle).
    this.tribesActiveAtTabBuild = isTribesUiActive();
    if (this.tribesActiveAtTabBuild) {
      const tribes = await import('../../lists/tribes');
      const tribeFolders = tribes.getFoldersInRootOrder();

      tribeFolders.forEach(folder => {
        this.tabs.push({
          type: 'tribe',
          id: folder.id,
          name: folder.name,
        });
      });
    }
  }

  /**
   * Create a tab button
   */
  private createTab(tab: TabInfo, isActive: boolean): HTMLElement {
    const tabEl = document.createElement('button');
    tabEl.className = isActive ? 'tab tab--active' : 'tab';
    tabEl.dataset.tabId = tab.id;
    tabEl.dataset.tabType = tab.type;
    tabEl.textContent = tab.name;

    tabEl.addEventListener('click', async () => {
      // Update active state — within the tab ROW, not the view
      // container: the v2 focus shell portals the .tabs row into the
      // timeline header (outside this.container), so a container query
      // leaves the previous tab's active class stale; two actives make
      // the Tabs dropdown mirror the FIRST one and the label never
      // switches.
      tabEl
        .closest('.tabs')
        ?.querySelectorAll('.tab')
        .forEach(t => t.classList.remove('tab--active'));
      tabEl.classList.add('tab--active');

      // Update current tab
      this.currentTabId = tab.id;

      // Mirror into the v2 native secondary selector — the wide focus
      // header's tab dropdown follows every switch (setValue only
      // rewrites the label, it does not re-fire onChange).
      if (
        this.secondaryDropdown &&
        this.secondaryDropdown.getValue() !== tab.id
      ) {
        this.secondaryDropdown.setValue(tab.id);
      }

      // Reload timeline
      await this.updateTimeline();
    });

    return tabEl;
  }

  /**
   * Update timeline based on selected tab
   */
  private async updateTimeline(): Promise<void> {
    // Destroy existing timeline
    if (this.timeline) {
      this.timeline.destroy();
      this.timeline = null;
    }

    if (this.currentTabId === 'last-notes') {
      // Dedicated view: newest note per followed user (does not touch the main feed).
      this.timeline = new LastNotesPerFollow(this.userPubkey);
    } else {
      // Tribe tab (explicit members) or the main following feed.
      let filterPubkeys: string[] | undefined;
      if (this.currentTabId !== 'timeline' && isTribesUiActive()) {
        const tribes = await import('../../lists/tribes');
        filterPubkeys = tribes.getMemberPubkeysInFolder(this.currentTabId);
      }
      this.timeline = new Timeline(
        this.userPubkey,
        filterPubkeys
          ? tribeTimelineConfig(filterPubkeys)
          : this.seedRelayFilter(followingTimelineConfig())
      );
    }

    // Mount timeline
    const timelineContainer = this.container.querySelector(
      '.timeline-view__timeline'
    );
    if (timelineContainer) {
      timelineContainer.innerHTML = '';
      timelineContainer.appendChild(this.timeline.getElement());
    }
    // The stage portals the refresh controls into the FV header — the
    // observer path misses rebuilds (login rerender), this is the
    // deterministic ping that the controls now exist.
    this.eventBus.emit('focus:surface-controls-mounted');
  }

  /** Carry the shared relay filter (AppState.timeline.selectedRelay —
   * written by both surfaces' dropdowns) into a freshly built following
   * timeline, so the filter survives tab switches in both directions.
   * A relay pick implies plain Latest, mirroring the timeline's own
   * handleViewChange. Tribe configs are deliberately NOT seeded. */
  private seedRelayFilter(config: TimelineConfig): TimelineConfig {
    const relay = AppState.getInstance().getState('timeline').selectedRelay;
    if (!relay) return config;
    return {
      ...config,
      relays: { kind: 'explicit', urls: [relay] },
      includeReplies: false,
    };
  }

  /**
   * Get element
   */
  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Destroy view
   */
  public destroy(): void {
    // Unsubscribe from user login events
    if (this.userLoginSubscriptionId) {
      this.eventBus.off(this.userLoginSubscriptionId);
      this.userLoginSubscriptionId = null;
    }
    if (this.hiddenSubId) {
      this.eventBus.off(this.hiddenSubId);
      this.hiddenSubId = null;
    }

    if (this.timeline) {
      this.timeline.destroy();
      this.timeline = null;
    }
    // The native secondary dropdown carries document listeners — detach
    // them with the view.
    this.secondaryDropdown?.destroy();
    this.secondaryDropdown = null;
    this.container.innerHTML = '';
  }

  /**
   * Pause timeline when navigating away
   */
  public override pause(): void {
    if (this.timeline) {
      this.timeline.pause();
    }
  }

  /**
   * Resume timeline when navigating back. A cached surface re-focusing
   * here may hold stale tribe tabs (the object was hidden/unhidden from
   * the start view while this surface was paused) — rebuild the tab row
   * when the gate flipped.
   */
  public override resume(): void {
    if (this.timeline) {
      this.timeline.resume();
    }
    if (this.tribesActiveAtTabBuild !== isTribesUiActive()) {
      void this.refreshTabRow();
    }
  }

  /**
   * Save view state (scroll position)
   */
  public override saveState(): void {
    if (this.timeline) {
      this.timeline.saveState();
    }
  }

  /**
   * Restore view state (scroll position)
   */
  public override restoreState(): void {
    if (this.timeline) {
      this.timeline.restoreState();
    }
  }
}
