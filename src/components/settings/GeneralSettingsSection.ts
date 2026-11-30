/**
 * GeneralSettingsSection — language, calendar system, auto-update.
 *
 * The v2 port of the UISettingsSection rows that the shell has no
 * equivalent for (mounted by the GlobalSettingsPanel, ED-b behind the
 * gear action). Same storage keys and events as the classic section —
 * settings carry over untouched (PerAccountLocalStorage keys are
 * migration-frozen). Theme and font size live in the shell chrome.
 */

import { _, availableLanguages, getUiLocale, setUiLocale } from '../../i18n';
import { reloadApp } from '../../helpers/reloadApp';
import {
  isObjectAnimationsEnabled,
  setObjectAnimationsEnabled,
} from '../../helpers/objectAnimationsSetting';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { TypedEventBus } from '../../core/TypedEventBus';
import { ModuleLoader } from '../../core/ModuleLoader';
import { PlatformService } from '../../services/PlatformService';
import { ToastService } from '../../services/ToastService';
import { NnDropdown } from '../ui/NnDropdown';
import { Switch } from '../ui/Switch';
import type { SettingsModuleApi } from '../../modules/settings/contracts';
import { SettingsSection } from './SettingsSection';

export class GeneralSettingsSection extends SettingsSection {
  private storage: PerAccountLocalStorage;
  private eventBus: TypedEventBus;
  private languageDropdown: NnDropdown | null = null;
  private calendarDropdown: NnDropdown | null = null;
  private autoUpdateSwitch: Switch | null = null;
  private objectAnimationsSwitch: Switch | null = null;

  constructor() {
    super('general-settings');
    this.storage = PerAccountLocalStorage.getInstance();
    this.eventBus = TypedEventBus.getInstance();
  }

  public mount(parentContainer: HTMLElement): void {
    const contentContainer = this.getContentContainer(parentContainer);
    if (!contentContainer) return;

    const isDesktop = PlatformService.getInstance().isDesktop;

    contentContainer.innerHTML = `
      <div class="setting">
        <span class="setting__label">${_('Language')}</span>
        <div class="setting__control language-dropdown-container"></div>
        <ul class="setting__desc">
          <li><strong>Deutsch:</strong> ${_('pilot translation (partial, untranslated text stays English)')}</li>
        </ul>
      </div>

      <div class="setting">
        <span class="setting__label">${_('Date Format')}</span>
        <div class="setting__control calendar-system-dropdown-container"></div>
        <ul class="setting__desc">
          <li><strong>${_('Gregorian')}:</strong> ${_('Standard Western calendar (e.g., "30. Oct. 2024")')}</li>
          <li><strong>${_('Hijri')}:</strong> ${_('Islamic calendar (e.g., "26. Rabi\' ath-Thani 1446")')}</li>
          <li><strong>${_('Gregorian + Hijri')}:</strong> ${_('Both calendars side-by-side')}</li>
        </ul>
      </div>

      ${
        isDesktop
          ? `
      <div class="setting">
        <span class="setting__label">${_('Automatically check for updates')}</span>
        <div class="setting__control" id="auto-update-switch-container"></div>
      </div>
      <div class="l-row l-row--center">
        <button type="button" class="btn-v2 btn-v2--filled" id="check-update-now-btn">${_('Check now')}</button>
      </div>
      `
          : ''
      }

      <div class="setting">
        <span class="setting__label">${_('Object animations')}</span>
        <div class="setting__control" id="object-animations-switch-container"></div>
        <p class="setting__desc">
          ${_('Plays the animated hide/unhide flights of objects. Switch off to hide and unhide instantly, without the flights.')}
        </p>
      </div>
    `;

    this.bindListeners(contentContainer);
  }

  private bindListeners(contentContainer: HTMLElement): void {
    // UI language dropdown (i18n — see src/i18n/)
    const languageDropdownContainer = contentContainer.querySelector(
      '.language-dropdown-container'
    );
    if (languageDropdownContainer) {
      this.languageDropdown = new NnDropdown({
        options: availableLanguages().map(lang => ({
          value: lang.code,
          label: lang.nativeName,
        })),
        selectedValue: getUiLocale(),
        onChange: value => {
          // A locale change re-texts every rendered string — no in-place
          // mechanism covers cached surfaces, the shell chrome and the
          // open drawer at once. Persist (boot applies the stored locale
          // before any view reads _()) and re-boot into the same route.
          void setUiLocale(value).then(() => reloadApp());
        },
        className: 'language-dropdown',
      });

      languageDropdownContainer.appendChild(this.languageDropdown.getElement());
    }

    // Calendar system dropdown
    const calendarDropdownContainer = contentContainer.querySelector(
      '.calendar-system-dropdown-container'
    );
    if (calendarDropdownContainer) {
      const calendarSystem = this.storage.get<string>(
        StorageKeys.CALENDAR_SYSTEM,
        'gregorian'
      );

      this.calendarDropdown = new NnDropdown({
        options: [
          { value: 'gregorian', label: _('Gregorian') },
          { value: 'hijri', label: _('Hijri (Islamic)') },
          { value: 'both', label: _('Gregorian + Hijri') },
        ],
        selectedValue: calendarSystem,
        onChange: value => {
          this.storage.set(StorageKeys.CALENDAR_SYSTEM, value);

          // Emit event for immediate effect (triggers re-render of timestamps)
          this.eventBus.emit('settings:calendar-system-changed', {
            system: value,
          });

          const labels = {
            gregorian: _('Gregorian calendar'),
            hijri: _('Hijri (Islamic) calendar'),
            both: _('Gregorian + Hijri calendars'),
          };

          ToastService.show(
            _('Switched to %s', labels[value as keyof typeof labels]),
            'success'
          );
        },
        className: 'calendar-system-dropdown',
      });

      calendarDropdownContainer.appendChild(this.calendarDropdown.getElement());
    }

    // Object animations (hide/unhide flights). Read fresh at every
    // flight entry — no event needed, the toggle just flips storage.
    const objectAnimationsContainer = contentContainer.querySelector(
      '#object-animations-switch-container'
    );
    if (objectAnimationsContainer) {
      this.objectAnimationsSwitch = new Switch({
        label: '',
        checked: isObjectAnimationsEnabled(),
        onChange: checked => {
          setObjectAnimationsEnabled(checked);
          ToastService.show(
            checked
              ? _('Object animations are on again')
              : _(
                  'Object animations are off — objects hide and unhide instantly'
                ),
            'success'
          );
        },
      });

      objectAnimationsContainer.innerHTML =
        this.objectAnimationsSwitch.render();
      this.objectAnimationsSwitch.setupEventListeners(
        objectAnimationsContainer as HTMLElement
      );
    }

    // Update settings (Desktop only — the settings module API is absent elsewhere)
    const autoUpdateContainer = contentContainer.querySelector(
      '#auto-update-switch-container'
    );
    if (!autoUpdateContainer) return;

    const settingsApi =
      ModuleLoader.getInstance().getApi<SettingsModuleApi>('settings');
    if (settingsApi) {
      this.autoUpdateSwitch = new Switch({
        label: '',
        checked: settingsApi.isAutoCheckEnabled(),
        onChange: checked => {
          settingsApi.setAutoCheckEnabled(checked);
          ToastService.show(
            checked
              ? _('Auto-update check enabled')
              : _('Auto-update check disabled'),
            'success'
          );
        },
      });

      autoUpdateContainer.innerHTML = this.autoUpdateSwitch.render();
      this.autoUpdateSwitch.setupEventListeners(
        autoUpdateContainer as HTMLElement
      );
    }

    const checkNowBtn = contentContainer.querySelector('#check-update-now-btn');
    checkNowBtn?.addEventListener('click', async () => {
      const api =
        ModuleLoader.getInstance().getApi<SettingsModuleApi>('settings');
      await api?.checkUpdateManually(checkNowBtn as HTMLButtonElement);
    });
  }

  public unmount(): void {
    if (this.calendarDropdown) {
      this.calendarDropdown.destroy();
      this.calendarDropdown = null;
    }
    if (this.languageDropdown) {
      this.languageDropdown.destroy();
      this.languageDropdown = null;
    }
    if (this.autoUpdateSwitch) {
      this.autoUpdateSwitch.destroy();
      this.autoUpdateSwitch = null;
    }
    if (this.objectAnimationsSwitch) {
      this.objectAnimationsSwitch.destroy();
      this.objectAnimationsSwitch = null;
    }
  }
}
