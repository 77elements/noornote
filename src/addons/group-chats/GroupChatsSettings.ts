import { SettingsSection } from '../../components/settings/SettingsSection';
import { Switch } from '../../components/ui/Switch';
import { ToastService } from '../../services/ToastService';
import { TypedEventBus } from '../../core/TypedEventBus';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { AddonLoader } from '../AddonLoader';
import {
  isGroupChatsEnabled,
  setGroupChatsEnabled,
  isArmadaEnabled,
  setArmadaEnabled,
} from './index';
import {
  GROUP_CHATS_INTERVAL_OPTIONS,
  GROUP_CHATS_DEFAULT_INTERVAL_MS,
} from './GroupChatsService';
import type { GroupChatsRuntime } from './runtime';
import { ArmadaCommunityRegistry } from './armada/ArmadaCommunityRegistry';
import { resolveInvitePreview } from './armada/resolveInvitePreview';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { decryptArmadaImage } from '../../helpers/armada/decryptArmadaImage';
import { _, tn } from '../../i18n';

/** "%s channel(s) tracked" with plural handling (used twice below). */
function tnNChannels(count: number): string {
  return tn('%s channel tracked', '%s channels tracked', count, String(count));
}

export class GroupChatsSettings extends SettingsSection {
  private enableSwitch: Switch | null = null;
  private armadaSwitch: Switch | null = null;
  private notifyOwnSwitch: Switch | null = null;
  private eventBus: TypedEventBus;
  private storage: PerAccountLocalStorage;
  private contentZone: HTMLElement | null = null;
  private armadaZone: HTMLElement | null = null;

  constructor() {
    super('group-chats-settings');
    this.eventBus = TypedEventBus.getInstance();
    this.storage = PerAccountLocalStorage.getInstance();
  }

  public mount(parentContainer: HTMLElement): void {
    const contentContainer = this.getContentContainer(parentContainer);
    if (!contentContainer) return;

    this.contentZone = parentContainer.querySelector(
      '[data-addon-content="group-chats"]'
    );
    this.armadaZone = parentContainer.querySelector(
      '[data-addon-content="armada-communities"]'
    );

    const groupChatsEnabled = isGroupChatsEnabled();
    const armadaEnabled = isArmadaEnabled();

    this.enableSwitch = new Switch({
      label: '',
      checked: groupChatsEnabled,
      onChange: checked => {
        void this.handleToggle(checked);
      },
    });

    this.armadaSwitch = new Switch({
      label: '',
      checked: armadaEnabled,
      onChange: checked => {
        void this.handleArmadaToggle(checked);
      },
    });

    contentContainer.innerHTML = `
      <div class="setting">
        <span class="setting__label">${_('Enable Nostrord')} <span class="form__note">(${_('beta')})</span></span>
        <div class="setting__control">${this.enableSwitch.render()}</div>
        <p class="setting__desc">${_('Get a heads-up when one of your Nostrord (NIP-29) groups comes alive. NoorNote checks your groups on a schedule and, if anything was posted in that window, drops a single low-priority notification per group. A quiet group stays quiet.')}</p>
      </div>
      <div class="setting">
        <span class="setting__label">${_('Enable Armada')} <span class="form__note">(${_('beta')})</span></span>
        <div class="setting__control">${this.armadaSwitch.render()}</div>
        <p class="setting__desc">${_('Armada communities are end-to-end encrypted (Concord protocol). Unlike Nostrord, there is no public membership list, you need to add each community manually by pasting its invite link below.')}</p>
      </div>
    `;
    this.enableSwitch.setupEventListeners(contentContainer);
    this.armadaSwitch.setupEventListeners(contentContainer);

    // The check-frequency + notify-own settings below are shared across all
    // enabled providers (today: GroupChats + Armada; tomorrow: Meshcat etc.).
    // Render them if at least one provider is on.
    this.renderPanel(groupChatsEnabled || armadaEnabled);
    this.renderArmadaCommunities(armadaEnabled);
  }

  private async handleToggle(checked: boolean): Promise<void> {
    setGroupChatsEnabled(checked);
    this.eventBus.emit('group-chats:addon-toggle', { enabled: checked });
    ToastService.show(
      checked
        ? _('%s enabled', _('Nostrord'))
        : _('%s disabled', _('Nostrord')),
      'success'
    );
    this.renderPanel(isGroupChatsEnabled() || isArmadaEnabled());
    this.renderArmadaCommunities(isArmadaEnabled());
  }

  private async handleArmadaToggle(checked: boolean): Promise<void> {
    setArmadaEnabled(checked);
    this.eventBus.emit('armada:addon-toggle', { enabled: checked });
    ToastService.show(
      checked
        ? _('%s enabled, add communities below', _('Armada'))
        : _('%s disabled', _('Armada')),
      'success'
    );
    this.renderPanel(isGroupChatsEnabled() || isArmadaEnabled());
    this.renderArmadaCommunities(checked);
  }

  private getCurrentInterval(): number {
    return this.storage.get<number>(
      StorageKeys.GROUP_CHATS_POLL_INTERVAL,
      GROUP_CHATS_DEFAULT_INTERVAL_MS
    );
  }

  private getNotifyOwn(): boolean {
    return this.storage.get<boolean>(
      StorageKeys.GROUP_CHATS_NOTIFY_OWN_POSTS,
      true
    );
  }

  private renderPanel(enabled: boolean): void {
    if (!this.contentZone) return;
    this.notifyOwnSwitch?.destroy();
    this.notifyOwnSwitch = null;
    if (!enabled) {
      this.contentZone.innerHTML = '';
      return;
    }

    const current = this.getCurrentInterval();
    const optionsHtml = GROUP_CHATS_INTERVAL_OPTIONS.map(
      option => `
      <label class="nn-checkbox nn-checkbox--label-left">
        <span class="setting__label">${_(option.label)}</span>
        <input
          type="radio"
          name="group-chats-interval"
          value="${option.value}"
          ${option.value === current ? 'checked' : ''}
        />
      </label>
    `
    ).join('');

    this.notifyOwnSwitch = new Switch({
      label: '',
      checked: this.getNotifyOwn(),
      onChange: checked => {
        this.storage.set(StorageKeys.GROUP_CHATS_NOTIFY_OWN_POSTS, checked);
        ToastService.show(
          checked
            ? _('GroupChats: your own posts included')
            : _('GroupChats: your own posts excluded'),
          'success'
        );
      },
    });

    this.contentZone.innerHTML = `
      <section class="section group-chats-settings">
        <div class="setting">
          <label class="setting__label">${_('Check frequency for all supported group clients')}</label>
          <p class="setting__desc">${_("How often to look for new activity across all your enabled group chat providers (GroupChats, Armada, and future ones). This window is also the quiet period: after one notification, the same group won't notify again until the next check.")}</p>
          <div class="mode-options">
            ${optionsHtml}
          </div>
        </div>
        <div class="setting">
          <span class="setting__label">${_('Notify me about my own posts')}</span>
          <div class="setting__control">${this.notifyOwnSwitch.render()}</div>
          <p class="setting__desc">${_('Also get the heads-up when you post to a group yourself, a handy cross-device confirmation that your message went through. Turn off to only hear about others. Applies to every enabled provider.')}</p>
        </div>
      </section>
    `;

    this.contentZone
      .querySelectorAll<HTMLInputElement>('input[name="group-chats-interval"]')
      .forEach(input => {
        input.addEventListener('change', () => {
          if (!input.checked) return;
          const intervalMs = Number(input.value);
          this.storage.set(StorageKeys.GROUP_CHATS_POLL_INTERVAL, intervalMs);
          const rt =
            AddonLoader.getInstance().getRuntime<GroupChatsRuntime>(
              'group-chats'
            );
          rt?.service?.setPollingInterval(intervalMs);
          rt?.armadaService?.setPollingInterval(intervalMs);
          ToastService.show(
            _(
              'Group Chats: %s',
              _(
                GROUP_CHATS_INTERVAL_OPTIONS.find(o => o.value === intervalMs)
                  ?.label ?? 'updated'
              )
            ),
            'success'
          );
        });
      });

    this.notifyOwnSwitch.setupEventListeners(this.contentZone);
  }

  // ── Armada community registry UI ─────────────────────────────

  private renderArmadaCommunities(enabled: boolean): void {
    if (!this.armadaZone) return;
    if (!enabled) {
      this.armadaZone.innerHTML = '';
      return;
    }

    const registry = ArmadaCommunityRegistry.getInstance();
    const communities = registry.list();

    const listHtml =
      communities.length === 0
        ? `<p class="form__note">${_('No tracked communities yet. Paste an Armada invite link below to start tracking activity.')}</p>`
        : `<ul class="ui-list tracked-armada-communities">${communities
            .map(c => {
              const channelCount = c.channels?.length ?? 0;
              const status =
                channelCount > 0
                  ? tnNChannels(channelCount)
                  : c.controlPk
                    ? _('active (control plane only)')
                    : _('inactive');
              return `
            <li class="ui-list__item" data-armada-community="${escapeHtmlAttr(c.naddr)}">
              <div class="armada-community-row">
                <div class="armada-community-row__icon" data-armada-icon-slot>
                  <svg width="24" height="24"><use href="#icon-armada"/></svg>
                </div>
                <div class="armada-community-row__info">
                  <span class="armada-community-row__name">${escapeHtml(c.name)}</span>
                  <span class="armada-community-row__meta">${status}</span>
                </div>
                <button class="btn-v2 btn-v2--circle btn-v2--light armada-community-row__remove" data-armada-remove aria-label="${escapeHtmlAttr(_('Remove community'))}">
                  <svg width="16" height="16"><use href="#icon-close"/></svg>
                </button>
              </div>
            </li>`;
            })
            .join('')}</ul>`;

    this.armadaZone.innerHTML = `
      <section class="section armada-communities">
        <div class="setting">
          <label class="setting__label">${_('Tracked Armada communities')}</label>
          <p class="setting__desc">${_('Communities you track for activity notifications. NoorNote decrypts the public preview locally and discovers your channels automatically, your invite fragment never leaves your device.')}</p>
          ${listHtml}
        </div>
        <div class="setting">
          <label class="setting__label">${_('Add community')}</label>
          <p class="setting__desc">${_('Paste your Armada invite link (the full <code>armada.buzz/invite/…#…</code> URL). NoorNote decrypts the community, reads its channel list from the control plane, and starts tracking.')}</p>
          <div class="l-row--split">
            <input type="text" class="input armada-add-input" placeholder="https://armada.buzz/invite/naddr1…#…" data-armada-add-input />
            <button class="btn-v2 btn-v2--filled armada-add-btn" data-armada-add>${_('Add')}</button>
          </div>
        </div>
      </section>
    `;

    // Wire add button — single invite-link input
    const addBtn =
      this.armadaZone.querySelector<HTMLButtonElement>('[data-armada-add]');
    const addInput = this.armadaZone.querySelector<HTMLInputElement>(
      '[data-armada-add-input]'
    );
    if (addBtn && addInput) {
      addBtn.addEventListener('click', () => {
        void this.handleAddCommunity(addInput.value, addBtn);
      });
      addInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void this.handleAddCommunity(addInput.value, addBtn);
        }
      });
    }

    // Wire remove buttons
    this.armadaZone
      .querySelectorAll<HTMLButtonElement>('[data-armada-remove]')
      .forEach(btn => {
        btn.addEventListener('click', () => {
          const item = btn.closest('[data-armada-community]');
          const naddr = item?.getAttribute('data-armada-community');
          if (naddr) this.handleRemoveCommunity(naddr);
        });
      });

    // Async icon loading (reuses decryptArmadaImage from the 33301 invite card)
    for (const c of communities) {
      if (!c.iconPointer) continue;
      const slot = this.armadaZone.querySelector(
        `[data-armada-community="${CSS.escape(c.naddr)}"] [data-armada-icon-slot]`
      );
      if (!slot) continue;
      void decryptArmadaImage(c.iconPointer).then(url => {
        if (!url || !slot.isConnected) return;
        slot.innerHTML = `<img src="${escapeHtmlAttr(url)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:var(--radius-xl)" onload="this.parentElement.classList.add('armada-community-row__icon--loaded')" />`;
      });
    }
  }

  private async handleAddCommunity(
    rawInput: string,
    btn: HTMLButtonElement
  ): Promise<void> {
    const trimmed = rawInput.trim();
    if (!trimmed || !trimmed.includes('/invite/')) {
      ToastService.show(
        _('Paste the armada.buzz invite link (must contain /invite/).'),
        'error'
      );
      return;
    }
    btn.disabled = true;
    btn.textContent = _('Resolving…');
    try {
      // Resolve invite → bundle decrypt → control-plane channel discovery
      const result = await resolveInvitePreview(trimmed);
      if (result.kind === 'error') {
        ToastService.show(result.reason, 'error');
        return;
      }
      const existing = ArmadaCommunityRegistry.getInstance().get(
        result.community.naddr
      );
      if (existing) {
        ToastService.show(
          _('"%s" is already being tracked.', existing.name),
          'success'
        );
        return;
      }

      const community = result.community;
      ArmadaCommunityRegistry.getInstance().add(community);
      const note = community.channels?.length
        ? `, ${tnNChannels(community.channels.length).replace(_('tracked'), _('discovered'))}`
        : '';
      ToastService.show(_('Tracking "%s"', community.name) + note, 'success');
      this.renderArmadaCommunities(true);
    } catch {
      ToastService.show(_('Could not resolve the invite link.'), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = _('Add');
    }
  }

  private handleRemoveCommunity(naddr: string): void {
    const removed = ArmadaCommunityRegistry.getInstance().remove(naddr);
    if (removed) {
      ToastService.show(_('Community removed'), 'success');
      this.renderArmadaCommunities(true);
    }
  }

  public unmount(): void {
    this.enableSwitch?.destroy();
    this.enableSwitch = null;
    this.armadaSwitch?.destroy();
    this.armadaSwitch = null;
    this.notifyOwnSwitch?.destroy();
    this.notifyOwnSwitch = null;
    this.contentZone = null;
    this.armadaZone = null;
  }
}
