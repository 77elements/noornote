/**
 * Feedback Board unread diode — drives the span on the SV's feedback-board
 * object row (focusStage DIODES map). Reads the persisted unread flag
 * (PerAccountLocalStorage — the addon chunk stays lazy) and follows the
 * `feedback-unread-changed` flips from the watcher (new activity) and the
 * board load (read marker).
 */

import { TypedEventBus } from '../../core/TypedEventBus';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';

export class FeedbackBadgeManager {
  private eventBus: TypedEventBus;
  private badgeElement: HTMLElement | null = null;
  private subscriptionIds: string[] = [];

  constructor(
    badgeElement: HTMLElement,
    // Unread state modifier — carrier atom supplies its own naming.
    private unreadClass = 'diode--prio-low'
  ) {
    this.badgeElement = badgeElement;
    this.eventBus = TypedEventBus.getInstance();

    this.subscriptionIds.push(
      this.eventBus.on('feedback-unread-changed', ({ unread }) => {
        this.paint(unread);
      })
    );
    // Paint the persisted state immediately — the manager re-mounts on
    // surface rebuilds, before any event fires.
    this.paint(this.isUnread());
  }

  public destroy(): void {
    for (const id of this.subscriptionIds) this.eventBus.off(id);
    this.subscriptionIds = [];
  }

  /**
   * Focus-scoped machinery seam (diode ⟺ machinery state): the feedback
   * watcher is VISIBILITY-entitled (BASE_VISIBLE_ADDON_DOMAINS), not
   * focus-scoped — the stage's focus flips must neither hide nor re-poll
   * it. The persisted flag stays the single source of truth.
   */
  public notifyMachinery(_active: boolean): void {
    this.paint(this.isUnread());
  }

  private isUnread(): boolean {
    return (
      PerAccountLocalStorage.getInstance().get<boolean>(
        StorageKeys.FEEDBACK_UNREAD,
        false
      ) ?? false
    );
  }

  private paint(unread: boolean): void {
    if (!this.badgeElement) return;
    this.badgeElement.style.display = unread ? '' : 'none';
    this.badgeElement.classList.toggle(this.unreadClass, unread);
  }
}
