/**
 * HamburgerBadgeManager
 * Shows a green dot on the hamburger menu when there are unread notifications or DMs
 * Only relevant in phone mode where the sidebar is hidden
 *
 * @purpose Indicate unread content when sidebar is not visible
 * @used-by MainLayout
 */

import { TypedEventBus } from '../../core/TypedEventBus';
import { AuthService } from '../../services/AuthService';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { NotificationsModuleApi } from '../../modules/notifications/contracts';
import type { DMsModuleApi } from '../../modules/dms/contracts';

export class HamburgerBadgeManager {
  private eventBus: TypedEventBus;
  private authService: AuthService;
  private dotElement: HTMLElement | null = null;
  private subscriptionIds: string[] = [];

  /**
   * @param opts.knownDmsOnly Count only KNOWN unread DMs — unknown-only
   * unread (the spam wave) must not light the dot; the v1 hamburger
   * counts everything, carriers that pair with a numeric/SP badge (v2
   * drawer tab) pass true.
   */
  constructor(
    dotElement: HTMLElement,
    private opts: { knownDmsOnly?: boolean } = {}
  ) {
    this.dotElement = dotElement;
    this.eventBus = TypedEventBus.getInstance();
    this.authService = AuthService.getInstance();

    this.setupEventListeners();
    void this.updateDot();
  }

  private setupEventListeners(): void {
    this.subscriptionIds.push(
      this.eventBus.on('notifications:badge-update', () => this.updateDot())
    );
    this.subscriptionIds.push(
      this.eventBus.on('notifications:priorities-changed', () =>
        this.updateDot()
      )
    );
    this.subscriptionIds.push(
      this.eventBus.on('dm:fetch-complete', () => this.updateDot())
    );
    this.subscriptionIds.push(
      this.eventBus.on('dm:badge-update', () => this.updateDot())
    );
  }

  public async updateDot(): Promise<void> {
    if (!this.dotElement) return;

    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) {
      this.dotElement.style.display = 'none';
      return;
    }

    const ml = ModuleLoader.getInstance();
    const notifApi = ml.getApi<NotificationsModuleApi>('notifications');
    const dmsApi = ml.getApi<DMsModuleApi>('dms');

    const unreadNotifications = notifApi?.getUnreadCount() ?? 0;

    let unreadDMs = 0;
    try {
      if (this.opts.knownDmsOnly) {
        // Known-only: unknown (spam) unread is the DM badge's "SP" case,
        // never the dot's.
        const counts = await (dmsApi?.getUnreadCountsSplit() ??
          Promise.resolve({ known: 0, unknown: 0, total: 0 }));
        unreadDMs = counts.known;
      } else {
        unreadDMs = await (dmsApi?.getUnreadCount() ?? Promise.resolve(0));
      }
    } catch {
      // Silently fail
    }

    if (unreadNotifications > 0 || unreadDMs > 0) {
      this.dotElement.style.display = 'block';
    } else {
      this.dotElement.style.display = 'none';
    }
  }

  public destroy(): void {
    this.subscriptionIds.forEach(id => this.eventBus.off(id));
    this.subscriptionIds = [];
  }

  /**
   * Focus-scoped machinery (2026-11-30): the dot mirrors machinery
   * state — hidden while BOTH driver services are stopped (diode ⟺
   * object loaded), repainted fresh when one starts. Driven by the
   * stage on focus:domain-focused.
   */
  public notifyMachinery(active: boolean): void {
    if (!this.dotElement) return;
    if (!active) {
      this.dotElement.style.display = 'none';
      return;
    }
    void this.updateDot();
  }
}
