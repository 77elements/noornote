import { View } from '../../components/views/View';
import { ProfileRecognitionSettings } from './ProfileRecognitionSettings';
import { AddonLoader } from '../AddonLoader';
import { isProfileRecognitionEnabled } from './index';
import { _ } from '../../i18n';

export class ProfileRecognitionAddonView extends View {
  private container: HTMLElement;
  private settings: ProfileRecognitionSettings | null = null;

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-profile-recognition';
    // v2 on-demand: the object loads the addon regardless of the stored
    // preference — the settings render either way. Released in destroy().
    void AddonLoader.getInstance().ensureLoaded('profile-recognition');
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Faces')}</h1>
        <p class="form__note">
          ${_(
            'Recognizes profile changes of the people you follow — avatar, name and about-text — and marks them in your timelines. Choose how long a change stays marked.'
          )}
        </p>
        <section class="section" id="profile-recognition-settings-content"></section>
        <div data-addon-content="profile-recognition"></div>
      </div>
    `;
    this.settings = new ProfileRecognitionSettings();
    this.settings.mount(this.container);
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.settings?.unmount();
    this.settings = null;
    this.container.innerHTML = '';
    // v2 on-demand release: unload after the object is left — unless the
    // recognition window is active (its always-on reason).
    if (!isProfileRecognitionEnabled()) {
      void AddonLoader.getInstance().deactivateOnDemand('profile-recognition');
    }
  }
}
