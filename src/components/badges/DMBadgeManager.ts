/**
 * DMBadgeManager
 * Manages DM badge in MainLayout sidebar
 *
 * @purpose Update badge count based on unread DMs
 * @used-by MainLayout
 */

import { TypedEventBus } from '../../core/TypedEventBus';
import { AuthService } from '../../services/AuthService';
import { ModuleLoader } from '../../core/ModuleLoader';
import { Tooltip } from '../ui/Tooltip';
import { _ } from '../../i18n';
import type { DMsModuleApi } from '../../modules/dms/contracts';

export class DMBadgeManager {
  private eventBus: TypedEventBus;
  private authService: AuthService;
  private badgeElement: HTMLElement | null = null;
  private subscriptionIds: string[] = [];
  /** SP tooltip disposer — set while the diode shows "SP", torn down on
   *  every state change and in destroy() (the tooltip target is the row,
   *  which outlives individual state flips). */
  private spamTooltipDisposer: (() => void) | null = null;

  constructor(
    badgeElement: HTMLElement,
    // Spam state modifier — carrier atom supplies its own naming (v1
    // default: .dm-badge).
    private spamClass = 'dm-badge--spam'
  ) {
    this.badgeElement = badgeElement;
    this.eventBus = TypedEventBus.getInstance();
    this.authService = AuthService.getInstance();

    this.setupEventListeners();
    // Paint the current state immediately — the constructor runs on boot and
    // on nav-mode switches, before the first DM event fires.
    void this.updateBadgeCount();
  }

  private setupEventListeners(): void {
    this.subscriptionIds.push(
      this.eventBus.on('dm:fetch-complete', () => {
        void this.updateBadgeCount();
      })
    );
    this.subscriptionIds.push(
      this.eventBus.on('dm:badge-update', () => {
        void this.updateBadgeCount();
      })
    );
    // Registry changes shift the SP state too (Not spam / mark spam /
    // delete & mute all from either the DMs or the notifications view).
    this.subscriptionIds.push(
      this.eventBus.on('sus-spam:changed', () => {
        void this.updateBadgeCount();
      })
    );
  }

  public async updateBadgeCount(): Promise<void> {
    if (!this.badgeElement) return;

    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) {
      this.hide();
      return;
    }

    try {
      const dmsApi = ModuleLoader.getInstance().getApi<DMsModuleApi>('dms');
      const counts = await (dmsApi?.getUnreadCountsSplit() ??
        Promise.resolve({ known: 0, unknown: 0, total: 0 }));

      // Three states: "SP" while the Sus Spam tab actually holds entries
      // (a spam warning, never numeric); otherwise the SUM of unread
      // Known + Unknown DMs; otherwise no diode at all.
      const susCount = (await dmsApi?.getSusSpamConversationCount()) ?? 0;
      const unreadTotal = counts.known + counts.unknown;
      if (susCount > 0) {
        this.badgeElement.textContent = 'SP'; // i18n-ok — language-neutral abbreviation, like the 99+ cap
        this.badgeElement.classList.add(this.spamClass);
        this.show();
        this.attachSpamTooltip();
      } else if (unreadTotal > 0) {
        this.badgeElement.textContent =
          unreadTotal > 99 ? '99+' : unreadTotal.toString();
        this.badgeElement.classList.remove(this.spamClass);
        this.show();
        this.detachSpamTooltip();
      } else {
        this.hide();
        this.detachSpamTooltip();
      }
    } catch {
      this.hide();
    }
  }

  private show(): void {
    if (this.badgeElement) this.badgeElement.style.display = '';
  }

  private hide(): void {
    if (this.badgeElement) this.badgeElement.style.display = 'none';
  }

  /**
   * Focus-scoped machinery (2026-11-30): the diode mirrors machinery
   * state — hidden while the DM service is stopped (diode ⟺ object
   * loaded), repainted fresh when it starts. Driven by the stage on
   * focus:domain-focused.
   */
  public notifyMachinery(active: boolean): void {
    if (!active) {
      this.hide();
      return;
    }
    void this.updateBadgeCount();
  }

  /**
   * "You got spam 🙂" hint on the row carrying the SP diode (sidebar
   * Messages link + the FV trio rows — the same manager drives both).
   * Attached while the SP state holds, disposed on every other state.
   * Target: the row button when the diode lives inside one (trio rows);
   * the object panel itself otherwise (the SV diode sits directly under
   * main.focus-content). The diode span can never be the target — the
   * atom sets pointer-events: none.
   */
  private attachSpamTooltip(): void {
    if (this.spamTooltipDisposer || !this.badgeElement) return;
    const row =
      this.badgeElement.closest('button') ?? this.badgeElement.parentElement;
    if (!row) return;
    this.spamTooltipDisposer = Tooltip.attach(row, _('You got spam 🙂'));
  }

  private detachSpamTooltip(): void {
    this.spamTooltipDisposer?.();
    this.spamTooltipDisposer = null;
  }

  public destroy(): void {
    this.subscriptionIds.forEach(id => this.eventBus.off(id));
    this.subscriptionIds = [];
    this.detachSpamTooltip();
  }
}
