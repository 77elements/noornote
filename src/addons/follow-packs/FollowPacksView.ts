import { View } from '../../components/views/View';
import { FollowPacksSettings } from './FollowPacksSettings';
import { FollowPackManager } from './FollowPackManager';
import { TypedEventBus } from '../../core/TypedEventBus';
import type { FollowPack } from '../../helpers/parseFollowPack';
import { _ } from '../../i18n';

export class FollowPacksView extends View {
  private container: HTMLElement;
  private contentEl: HTMLElement | null = null;
  private settings: FollowPacksSettings | null = null;
  private toggleSubId: string | null = null;
  /** v2: routed detail open (surface-wired, fv-header chrome). */
  private readonly onOpenDetail: ((pack: FollowPack) => void) | undefined;

  constructor(opts?: { onOpenDetail?: (pack: FollowPack) => void }) {
    super();
    this.onOpenDetail = opts?.onOpenDetail;
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-follow-packs';
    // v2: NO Enable switch — "enabled" IS the unhidden state (the hidden
    // store drives the machinery flag via applyDomainShutdown/
    // reconcileDomainShutdown). The object shows only the pack list.
    // v1 keeps the classic switch (the addon's master control there).
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Follow Packs')}</h1>
        <div data-addon-content="follow-packs"></div>
      </div>
    `;

    this.contentEl = this.container.querySelector(
      '[data-addon-content="follow-packs"]'
    ) as HTMLElement;

    // Unhidden object = the addon is active: the pack list mounts
    // unconditionally (no enable gate, no toggle subscription).
    this.mountContent();
  }

  private mountContent(): void {
    if (!this.contentEl || this.contentEl.childElementCount > 0) return;
    const manager = new FollowPackManager(this.contentEl, this.onOpenDetail);
    void manager.renderListTab(this.contentEl);
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    if (this.toggleSubId) {
      TypedEventBus.getInstance().off(this.toggleSubId);
      this.toggleSubId = null;
    }
    this.settings?.unmount();
    this.settings = null;
    this.container.innerHTML = '';
    this.contentEl = null;
  }
}
