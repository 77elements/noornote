/**
 * CustomEmojisView
 *
 * Dedicated view for the Custom Emojis addon. Renders the title, the
 * settings section (toggle + management UI via CustomEmojisSettings),
 * and a content zone (queried by CustomEmojisSettings for live emoji
 * management when enabled).
 */

import { View } from '../../components/views/View';
import { CustomEmojisSettings } from './CustomEmojisSettings';
import { AddonLoader } from '../AddonLoader';
import { isCustomEmojisEnabled } from './index';
import { _ } from '../../i18n';

export class CustomEmojisView extends View {
  private container: HTMLElement;
  private settings: CustomEmojisSettings | null = null;

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-custom-emojis';
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Custom Emojis')}</h1>
        <div data-addon-content="custom-emojis"></div>
      </div>
    `;
    // v2 on-demand: no toggle, management UI regardless of the preference.
    this.settings = new CustomEmojisSettings();
    this.settings.mount(this.container);
    // v2 on-demand object lifecycle: entering the object loads the addon.
    void AddonLoader.getInstance().ensureLoaded('custom-emojis');
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.settings?.unmount();
    this.settings = null;
    this.container.innerHTML = '';
    // v2 on-demand: leaving the object releases the addon — unless the
    // stored preference is ON (the user opted in: the login load stays,
    // unloading here would churn a fresh relay fetch on every composer
    // session — see AddonLoader deactivateOnDemand contract).
    if (!isCustomEmojisEnabled()) {
      void AddonLoader.getInstance().deactivateOnDemand('custom-emojis');
    }
  }
}
