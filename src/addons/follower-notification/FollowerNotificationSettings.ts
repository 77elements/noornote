import { SettingsSection } from '../../components/settings/SettingsSection';
import { ToastService } from '../../services/ToastService';
import { AddonLoader } from '../AddonLoader';
import { TypedEventBus } from '../../core/TypedEventBus';
import { UserIdentity } from '../../components/shared/UserIdentity';
import { formatTimeAgo } from '../../helpers/formatTimeAgo';
import { escapeHtml } from '../../helpers/escapeHtml';
import { _, tn, formatNumber } from '../../i18n';
import {
  FollowerSnapshotStorage,
  DEFAULT_RECENCY_DAYS,
  type FollowerChange,
} from '../../lists/FollowerSnapshotStorage';
import type { FollowerNotificationRuntime } from './runtime';

export class FollowerNotificationSettings extends SettingsSection {
  private eventBus: TypedEventBus;
  private storage: FollowerSnapshotStorage;
  private contentZone: HTMLElement | null = null;
  private identities: UserIdentity[] = [];
  private subIds: string[] = [];

  constructor() {
    super('follower-notification-settings');
    this.eventBus = TypedEventBus.getInstance();
    this.storage = FollowerSnapshotStorage.getInstance();
  }

  public mount(parentContainer: HTMLElement): void {
    const contentContainer = this.getContentContainer(parentContainer);
    if (!contentContainer) return;

    this.contentZone = parentContainer.querySelector(
      '[data-addon-content="follower-notification"]'
    );

    // Re-render the panel whenever a check finds changes or they're marked seen.
    this.subIds.push(
      this.eventBus.on('follower-changes:detected', () => this.renderPanel())
    );
    this.subIds.push(
      this.eventBus.on('follower-changes:seen', () => this.renderPanel())
    );

    this.renderPanel();
  }

  private getService(): FollowerNotificationRuntime['service'] | null {
    const rt =
      AddonLoader.getInstance().getRuntime<FollowerNotificationRuntime>(
        'follower-notification'
      );
    return rt?.service ?? null;
  }

  private renderPanel(): void {
    this.disposeIdentities();
    if (!this.contentZone) return;

    const snapshot = this.storage.getSnapshot();
    const followerCount = snapshot?.followerPubkeys.length ?? null;
    const warmingUp = !this.storage.isWarmupComplete();
    const lastCheck = this.storage.getLastCheckTimestamp();
    const changes = this.storage.getChanges();

    const statusText =
      followerCount === null
        ? _('No baseline yet, the first check runs a few minutes after start.')
        : warmingUp
          ? _(
              'Calibrating baseline (%s followers)…',
              formatNumber(followerCount)
            )
          : _(
              'Watching %s followers for changes.',
              formatNumber(followerCount)
            );

    const lastCheckText = lastCheck
      ? _('Last checked %s.', formatTimeAgo(lastCheck))
      : '';
    const recencyDays = this.storage.getRecencyDays();

    this.contentZone.innerHTML = `
      <section class="section follower-notification">
        <p class="form__note">${_('Get notified when someone new follows you. Checks every 3 hours in the background; each new follower is verified against their own contact list, so there are no false alarms.')}</p>
        <div class="l-row--split">
          <div>
            <p class="follower-notification__status">${escapeHtml(statusText)}</p>
            <p class="form__note follower-notification__last-check">${escapeHtml(lastCheckText)}</p>
          </div>
          <div>
            <button class="btn-v2 btn-v2--filled" data-action="check-now">${_('Check now')}</button>
          </div>
        </div>
        <div class="setting follower-notification__recency">
          <label class="setting__label" for="fn-recency-input">${_('Count a follow as &quot;new&quot; for (days)')}</label>
          <div class="setting__control">
            <input class="input" id="fn-recency-input" type="number" min="1" max="365" step="1" value="${recencyDays}" data-action="recency" />
          </div>
          <p class="setting__desc">${_('A follower whose contact list (including you) was last published longer ago than this is treated as a long-standing follower discovered late, added to the baseline silently, no notification.')}</p>
        </div>
        ${
          changes.length > 0
            ? `
          <div class="l-row--split follower-notification__changes-head">
            <strong>${_('Recent changes (%s)', String(changes.length))}</strong>
            <button class="btn-v2 btn-v2--outline" data-action="mark-seen">${_('Mark all seen')}</button>
          </div>
          <div class="ui-list follower-notification__list"></div>
        `
            : `<p class="form__note">${_('No changes detected yet.')}</p>`
        }
      </section>
    `;

    const checkBtn = this.contentZone.querySelector(
      '[data-action="check-now"]'
    ) as HTMLButtonElement | null;
    checkBtn?.addEventListener('click', () => this.handleCheckNow(checkBtn));

    const markBtn = this.contentZone.querySelector('[data-action="mark-seen"]');
    markBtn?.addEventListener('click', () => this.handleMarkSeen());

    const recencyInput = this.contentZone.querySelector(
      '[data-action="recency"]'
    ) as HTMLInputElement | null;
    recencyInput?.addEventListener('change', () => {
      const days = Math.max(
        1,
        Math.min(
          365,
          Math.round(Number(recencyInput.value) || DEFAULT_RECENCY_DAYS)
        )
      );
      recencyInput.value = String(days);
      this.storage.setRecencyDays(days);
      ToastService.show(
        _(
          'New-follower window: %s',
          tn('%s day', '%s days', days, String(days))
        ),
        'success'
      );
    });

    const list = this.contentZone.querySelector('.follower-notification__list');
    if (list) {
      // Newest first.
      [...changes]
        .sort((a, b) => b.detectedAt - a.detectedAt)
        .forEach(c => list.appendChild(this.renderChangeRow(c)));
    }
  }

  private renderChangeRow(change: FollowerChange): HTMLElement {
    const row = document.createElement('div');
    row.className = 'ui-list__item follower-notification__item';

    const identity = new UserIdentity({
      pubkey: change.pubkey,
      size: 'medium',
      showHandle: true,
      clickable: true,
    });
    this.identities.push(identity);
    row.appendChild(identity.getElement());

    const label = document.createElement('span');
    label.className =
      'follower-notification__tag follower-notification__tag--new';
    label.textContent = _('now follows you');
    row.appendChild(label);

    return row;
  }

  private async handleCheckNow(btn: HTMLButtonElement): Promise<void> {
    const service = this.getService();
    if (!service) {
      ToastService.show(
        _('Addon is still starting up, try again in a moment'),
        'info'
      );
      return;
    }
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = _('Checking…');
    btn.classList.add('pulsate');
    try {
      await service.runCheck();
      this.renderPanel();
    } finally {
      btn.disabled = false;
      btn.textContent = original;
      btn.classList.remove('pulsate');
    }
  }

  private async handleMarkSeen(): Promise<void> {
    const service = this.getService();
    if (service) {
      await service.markAsSeen();
    }
    this.renderPanel();
  }

  private disposeIdentities(): void {
    this.identities.forEach(i => i.destroy());
    this.identities = [];
  }

  public unmount(): void {
    this.subIds.forEach(id => this.eventBus.off(id));
    this.subIds = [];
    this.disposeIdentities();
    this.contentZone = null;
  }
}
