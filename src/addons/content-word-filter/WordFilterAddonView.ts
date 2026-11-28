import { View } from '../../components/views/View';
import {
  ContentWordFilterSettings,
  mountWordFilterContent,
} from './ContentWordFilterSettings';
import { TypedEventBus } from '../../core/TypedEventBus';
import { isWordFilterAutoLoaded } from './index';
import { AddonLoader } from '../AddonLoader';
import { _ } from '../../i18n';

export class WordFilterAddonView extends View {
  private container: HTMLElement;
  private contentEl: HTMLElement | null = null;
  private settings: ContentWordFilterSettings | null = null;
  private toggleSubId: string | null = null;

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-wordfilter';
    // v2 on-demand: the object loads the addon while it is open — released
    // again in destroy() unless words are configured (always-on reason).
    void AddonLoader.getInstance().ensureLoaded('wordfilter');
    // v2: NO Enable switch — "enabled" IS the unhidden state (the hidden
    // store drives the machinery flag via applyDomainShutdown/
    // reconcileDomainShutdown). The object shows only the word manager.
    // v1 keeps the classic switch (the addon's master control there).
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Word Filter')}</h1>
        <div data-addon-content="wordfilter"></div>
      </div>
    `;

    this.contentEl = this.container.querySelector(
      '[data-addon-content="wordfilter"]'
    ) as HTMLElement;

    // Unhidden object = the filter is active: the word list mounts
    // unconditionally (no enable gate, no toggle subscription).
    this.mountContent();
  }

  private mountContent(): void {
    if (!this.contentEl || this.contentEl.childElementCount > 0) return;
    mountWordFilterContent(this.contentEl);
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
    // v2 on-demand release: unload after the object is left — unless the
    // user has words configured (the filter stays active in the feeds).
    if (!isWordFilterAutoLoaded()) {
      void AddonLoader.getInstance().deactivateOnDemand('wordfilter');
    }
  }
}
