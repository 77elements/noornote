/**
 * NotificationsView Component
 * Notifications feed with tabs for filtering by type
 */

import { View } from './View';
import { _ } from '../../i18n';
import type {
  NotificationType,
  NotificationEvent,
} from '../../services/orchestration/NotificationsOrchestrator';
import {
  NotificationItem,
  type NotificationItemOptions,
} from '../notifications/NotificationItem';
import { TypedEventBus } from '../../core/TypedEventBus';
import { InfiniteScroll } from '../ui/InfiniteScroll';
import { UserProfileService } from '../../services/UserProfileService';
import { SystemLogger } from '../../services/SystemLogger';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { NotificationsModuleApi } from '../../modules/notifications/contracts';
import { setupTabClickHandlers, switchTab } from '../../helpers/TabsHelper';
import { createFocusViewHeader } from '../../helpers/focusViewHeader';

type TabType = 'all' | 'mentions' | 'reactions' | 'zaps' | 'replies';

export class NotificationsView extends View {
  private container: HTMLElement;
  private userProfileService: UserProfileService;
  private eventBus: TypedEventBus;
  private systemLogger: SystemLogger;
  private _notificationsApi?: NotificationsModuleApi | null;
  private get notificationsApi(): NotificationsModuleApi | null {
    return (this._notificationsApi ??=
      ModuleLoader.getInstance().getApi<NotificationsModuleApi>(
        'notifications'
      ));
  }
  private activeTab: TabType = 'all';
  private notificationItems: NotificationItem[] = [];
  private infiniteScroll: InfiniteScroll;
  private currentOffset: number = 0;
  private readonly BATCH_SIZE: number = 30;
  private isLoading: boolean = false;
  private hasMoreNotifications: boolean = true;
  private loadingIndicator: HTMLElement | null = null;
  private badgeUpdateSubId?: string;

  constructor() {
    super();

    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--notifications';
    this.userProfileService = UserProfileService.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.infiniteScroll = new InfiniteScroll(() => this.handleLoadMore(), {
      loadingMessage: _('Loading more notifications...'),
    });

    this.render();
    this.setupInfiniteScroll();

    // Update lastSeen timestamp (syncs both cache and orchestrator)
    this.notificationsApi?.updateLastSeen();

    // Immediately clear badge (user is viewing notifications)
    this.eventBus.emit('notifications:badge-update');

    // Load cached notifications first (instant), then fetch new ones
    void this.loadFromCacheAndFetch();

    // Listen for real-time updates (includes hashtag notifications via the notifications module)
    this.notificationsApi?.onNewNotification(notification => {
      void this.handleNewNotification(notification);
    });

    // Listen for mute-filtered notifications (refresh list when threads are muted)
    this.eventBus.on('notifications:filtered', () => {
      this.resetAndReload();
    });

    // Cold deep-load race: when the app boots directly on /notifications, this view
    // mounts and reads an empty store BEFORE the orchestrator's initial fetch (kicked off
    // by the un-awaited handleLogin) has landed — so it shows "No notifications yet" while
    // the badge later correctly shows the count. Repaint when the fetch lands (badge-update)
    // if we're still showing the empty state but data is now available.
    this.badgeUpdateSubId = this.eventBus.on(
      'notifications:badge-update',
      () => {
        const list = this.container.querySelector('.notifications-view__list');
        const showingEmpty = !!list?.querySelector(
          '.notifications-view__empty'
        );
        if (
          showingEmpty &&
          (this.notificationsApi?.getNotificationCount(
            this.getNotificationTypeFromTab()
          ) ?? 0) > 0
        ) {
          this.resetAndReload();
        }
      }
    );
  }

  /**
   * Render the notifications view
   */
  private render(): void {
    this.container.innerHTML = `
      <div id="notifications-tabs" class="tabs tabs--scrollable">
        <button class="tab tab--active" data-tab="all">${_('All')}</button>
        <button class="tab" data-tab="mentions">${_('Mentions')}</button>
        <button class="tab" data-tab="reactions">${_('Reactions')}</button>
        <button class="tab" data-tab="zaps">${_('Zaps')}</button>
        <button class="tab" data-tab="replies">${_('Replies')}</button>
      </div>
      <div class="notifications-view__content">
        <div class="notifications-view__list"></div>
      </div>
    `;

    // Shared heading hook: h1.fv.fv--notifications — screen-reader-only
    // in classic (v1), the focus shell's domain heading on v2
    // tablet/desktop (same pattern as the timeline's "Social Media").
    this.container.prepend(
      createFocusViewHeader({
        title: _('Notifications'),
        object: 'notifications',
      })
    );

    // Setup tab click handlers
    setupTabClickHandlers(this.container, tabId =>
      this.switchTab(tabId as TabType)
    );
  }

  /**
   * Setup infinite scroll
   */
  private setupInfiniteScroll(): void {
    const list = this.container.querySelector('.notifications-view__list');
    if (!list) return;

    this.infiniteScroll.observe(list as HTMLElement);
  }

  /**
   * Handle load more (infinite scroll)
   */
  private async handleLoadMore(): Promise<void> {
    if (this.isLoading || !this.hasMoreNotifications) return;

    // Log to SystemLogger when InfiniteScroll triggers (not initial load)
    if (!this.isInitialLoad()) {
      this.systemLogger.info(
        'NotificationsView',
        '⏳ Loading older notifications...'
      );
    }

    await this.loadNotificationsBatch();
  }

  /**
   * Load cached notifications first (instant), then fetch new ones
   */
  private async loadFromCacheAndFetch(): Promise<void> {
    // Step 1: Load cached notifications (instant display)
    const cachedNotifications =
      this.notificationsApi?.getCachedNotifications() ?? [];

    if (cachedNotifications.length > 0) {
      // Feed cached events into NotificationsOrchestrator
      this.notificationsApi?.addCachedNotifications(cachedNotifications);

      // Render first batch from cache
      await this.loadNotificationsBatch();

      this.systemLogger.info(
        'NotificationsView',
        `✓ Loaded ${cachedNotifications.length} cached notifications`
      );
    } else {
      // No cache - do initial fetch
      await this.loadNotificationsBatch();
    }

    // Step 2: Fetch new notifications since lastFetch
    const lastFetch = this.notificationsApi?.getLastFetch() ?? 0;
    if (lastFetch > 0) {
      // Fetch only new notifications
      await this.notificationsApi?.fetchNewNotifications(lastFetch);

      // Get all current notifications and update cache
      const allNotifications =
        this.notificationsApi?.getAllNotificationEvents() ?? [];
      this.notificationsApi?.addNotifications(allNotifications);

      // Log if new notifications arrived (but don't re-render - they're already in orchestrator)
      const newCount = allNotifications.filter(
        e => e.created_at > lastFetch
      ).length;
      if (newCount > 0) {
        this.systemLogger.info(
          'NotificationsView',
          `✓ Fetched ${newCount} new notifications (already visible)`
        );
      }
    } else {
      // First time - cache what we just fetched
      const allNotifications =
        this.notificationsApi?.getAllNotificationEvents() ?? [];
      this.notificationsApi?.addNotifications(allNotifications);
    }

    // Update badge after fetch completes (reflects any new notifications that arrived)
    this.eventBus.emit('notifications:badge-update');
  }

  /**
   * v2 focus resume (surface re-attach / back from a detail): v1 mounts
   * a FRESH NotificationsView per navigation — its constructor runs the
   * updateLastSeen + badge-clear + cache/fetch flow. The cached v2
   * surface re-uses this instance, so resume repeats that sequence;
   * without it the user returns to a stale snapshot while the sidebar
   * badge already counts the new notifications.
   */
  public override resume(): void {
    this.notificationsApi?.updateLastSeen();
    // Viewing again: clear the badge, then repaint from the orchestrator
    // (it already holds what the badge counted) and pull anything newer.
    this.eventBus.emit('notifications:badge-update');
    this.resetAndReload();
    void this.loadFromCacheAndFetch();
  }

  /**
   * Load a batch of notifications with pre-loaded profiles
   */
  private async loadNotificationsBatch(): Promise<void> {
    if (this.isLoading) return;

    this.isLoading = true;
    const list = this.container.querySelector('.notifications-view__list');
    if (!list) {
      this.isLoading = false;
      return;
    }

    // Show loading indicator + log based on whether this is initial load
    if (this.isInitialLoad()) {
      this.systemLogger.info(
        'NotificationsView',
        '⏳ Loading notifications...'
      );
    }
    this.showLoadingIndicator();

    // Get notifications batch from memory
    const notificationType = this.getNotificationTypeFromTab();
    let notifications =
      this.notificationsApi?.getNotifications(
        notificationType,
        this.currentOffset,
        this.BATCH_SIZE
      ) ?? [];

    // If no notifications in memory AND we haven't loaded everything, fetch older from relays
    if (notifications.length === 0 && this.hasMoreNotifications) {
      if (!this.isInitialLoad()) {
        this.systemLogger.info(
          'NotificationsView',
          '⏳ Fetching older notifications...'
        );
      }

      // Get oldest timestamp from current notifications
      const allNotifications = this.notificationsApi?.getNotifications() ?? [];
      const oldestNotification = allNotifications[allNotifications.length - 1];
      if (oldestNotification) {
        const oldestTimestamp = oldestNotification.timestamp;

        // Fetch older notifications from relays
        await this.notificationsApi?.fetchOlderNotifications(
          oldestTimestamp,
          this.BATCH_SIZE
        );

        // Now try getting from memory again
        notifications =
          this.notificationsApi?.getNotifications(
            notificationType,
            this.currentOffset,
            this.BATCH_SIZE
          ) ?? [];
      } else {
        // No notifications at all (first load returned nothing)
        this.hasMoreNotifications = false;
      }
    }

    // Check if we have more notifications
    const totalCount =
      this.notificationsApi?.getNotificationCount(notificationType) ?? 0;
    this.hasMoreNotifications =
      this.currentOffset + notifications.length < totalCount;

    // Show empty state if first batch and no notifications
    if (notifications.length === 0 && this.isInitialLoad()) {
      list.innerHTML = `<div class="notifications-view__empty">${_('No notifications yet')}</div>`;
      this.isLoading = false;
      return;
    }

    // If still no more notifications after fetch, stop
    if (notifications.length === 0) {
      this.hasMoreNotifications = false;
      this.isLoading = false;
      return;
    }

    // Extract all unique pubkeys from this batch
    const pubkeys = new Set<string>();
    notifications.forEach(notification => {
      pubkeys.add(this.extractPubkey(notification));
    });

    // Batch-fetch ALL profiles BEFORE rendering
    await this.userProfileService.getUserProfiles(Array.from(pubkeys));

    // Remove empty state if present
    const emptyState = list.querySelector('.notifications-view__empty');
    if (emptyState) {
      emptyState.remove();
    }

    // Now render notification items (profiles are already cached)
    const sentinel = list.querySelector('.infinite-scroll-sentinel');
    notifications.forEach(notification => {
      const itemOptions: NotificationItemOptions = {
        event: notification.event,
        type: notification.type,
        timestamp: notification.timestamp,
      };
      if (notification.meta) {
        itemOptions.meta = notification.meta;
      }
      const item = new NotificationItem(itemOptions);

      this.notificationItems.push(item);

      // Insert before sentinel (if it exists) to keep sentinel at end
      if (sentinel) {
        list.insertBefore(item.getElement(), sentinel);
      } else {
        list.appendChild(item.getElement());
      }
    });

    // Update offset for next batch
    this.currentOffset += notifications.length;

    // Hide loading indicator
    this.hideLoadingIndicator();

    this.isLoading = false;
  }

  /**
   * Show loading indicator at bottom of list
   */
  private showLoadingIndicator(): void {
    if (this.loadingIndicator) return; // Already showing

    const list = this.container.querySelector('.notifications-view__list');
    if (!list) return;

    const message = this.isInitialLoad()
      ? 'Loading notifications...'
      : 'Loading older notifications...';

    this.loadingIndicator = document.createElement('div');
    this.loadingIndicator.className = 'notifications-view__loading';
    this.loadingIndicator.textContent = message;
    list.appendChild(this.loadingIndicator);
  }

  /**
   * Hide loading indicator
   */
  private hideLoadingIndicator(): void {
    if (!this.loadingIndicator) return;

    this.loadingIndicator.remove();
    this.loadingIndicator = null;
  }

  /**
   * Check if this is the initial load (no notifications loaded yet)
   */
  private isInitialLoad(): boolean {
    return this.currentOffset === 0;
  }

  /**
   * Extract pubkey from notification (handles zap P tag extraction)
   */
  private extractPubkey(notification: NotificationEvent): string {
    if (notification.type === 'zap') {
      const pTag = notification.event.tags.find(t => t[0] === 'P');
      if (pTag && pTag[1]) {
        return pTag[1];
      }
    }
    return notification.event.pubkey;
  }

  /**
   * Get notification type from active tab
   */
  private getNotificationTypeFromTab(): NotificationType | undefined {
    if (this.activeTab === 'all') {
      return undefined;
    }

    // Map tab type to notification type
    const typeMap: Record<Exclude<TabType, 'all'>, NotificationType> = {
      mentions: 'mention',
      reactions: 'reaction',
      zaps: 'zap',
      replies: 'reply',
    };

    return typeMap[this.activeTab as Exclude<TabType, 'all'>];
  }

  /**
   * Switch active tab
   */
  private switchTab(tabType: TabType): void {
    if (this.activeTab === tabType) return;

    this.activeTab = tabType;

    // Update tab UI
    switchTab(this.container, tabType);

    // Reset and reload notifications
    this.resetAndReload();
  }

  /**
   * Reset pagination state and reload first batch
   */
  private resetAndReload(): void {
    const list = this.container.querySelector('.notifications-view__list');
    if (!list) return;

    // Clear existing items
    this.notificationItems.forEach(item => item.destroy());
    this.notificationItems = [];
    list.innerHTML = '';

    // Re-create the infinite-scroll sentinel: the innerHTML wipe above also
    // destroyed the sentinel + loading indicator, which silently killed
    // load-more after every reset (tab switch, mute refresh, repaint).
    this.setupInfiniteScroll();

    // Reset pagination
    this.currentOffset = 0;
    this.hasMoreNotifications = true;

    // Load first batch
    void this.loadNotificationsBatch();
  }

  /**
   * Handle new notification (real-time)
   */
  private async handleNewNotification(
    notification: NotificationEvent
  ): Promise<void> {
    // Update cache with new notification
    const allNotifications =
      this.notificationsApi?.getAllNotificationEvents() ?? [];
    this.notificationsApi?.addNotifications(allNotifications);

    // Only add if current tab matches (or "all" tab is active)
    const filterType = this.getNotificationTypeFromTab();
    if (filterType && notification.type !== filterType) return;

    const list = this.container.querySelector('.notifications-view__list');
    if (!list) return;

    // Remove empty state if present
    const emptyState = list.querySelector('.notifications-view__empty');
    if (emptyState) {
      emptyState.remove();
    }

    // Fetch profile before rendering
    const pubkey = this.extractPubkey(notification);
    await this.userProfileService.getUserProfile(pubkey);

    // Create new item and prepend (newest first)
    const itemOptions: NotificationItemOptions = {
      event: notification.event,
      type: notification.type,
      timestamp: notification.timestamp,
    };
    if (notification.meta) {
      itemOptions.meta = notification.meta;
    }
    const item = new NotificationItem(itemOptions);

    this.notificationItems.unshift(item);
    list.prepend(item.getElement());
  }

  /**
   * Get the element
   */
  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Cleanup
   */
  public destroy(): void {
    this.infiniteScroll.destroy();
    if (this.badgeUpdateSubId) this.eventBus.off(this.badgeUpdateSubId);
    this.notificationItems.forEach(item => item.destroy());
    this.notificationItems = [];
    this.container.remove();
  }

  /**
   * Save state (mark as read when navigating away)
   */
  public override saveState(): void {
    this.notificationsApi?.markAsRead();
  }
}
