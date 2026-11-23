/**
 * RelaySelector Component
 * Reusable relay selection dropdown for posting
 *
 * Features:
 * - Multi-select checkbox dropdown
 * - TEST mode support (single relay, disabled)
 * - Clean URL display (removes wss:// prefix)
 */

import { _ } from '../../i18n';
import { flipMenuToFreeSpace } from '../../helpers/dropdownPositioning';
import {
  claimPopup,
  nextPopupId,
  releasePopup,
} from '../../helpers/popupExclusion';

export interface RelaySelectorConfig {
  availableRelays: string[];
  selectedRelays: Set<string>;
  isTestMode: boolean;
  onChange: (selectedRelays: Set<string>) => void;
  /**
   * Icon-only trigger (.nn-dropdown--icon, globe glyph): the note
   * composers collapse the labeled "Post to" control to an icon (typing
   * area maximization); the editors keep the labeled pill. The selection
   * text stays in the visually-hidden label span (screen readers) and
   * the trigger's aria-label.
   */
  icon?: boolean;
}

export class RelaySelector {
  private config: RelaySelectorConfig;
  private container: HTMLElement | null = null;
  private documentClickHandler: ((e: MouseEvent) => void) | null = null;
  /** App-wide popup slot id (popupExclusion) — one popup open at a time. */
  private readonly popupId = nextPopupId('relay-selector');

  constructor(config: RelaySelectorConfig) {
    this.config = config;
  }

  /**
   * Render relay selector HTML
   */
  public render(): string {
    const relayOptions = this.config.availableRelays
      .map(relay => {
        const isSelected = this.config.selectedRelays.has(relay);
        const cleanUrl = relay.replace(/^wss?:\/\//, '');

        return `
        <label class="nn-checkbox">
          <input
            type="checkbox"
            value="${relay}"
            ${isSelected ? 'checked' : ''}
            ${this.config.isTestMode ? 'disabled' : ''}
          />
          <span>${cleanUrl}</span>
        </label>
      `;
      })
      .join('');

    return `
      <div class="post-note-relay-selector">
        ${this.config.icon ? '' : `<label class="relay-selector-label">${_('Post to:')}</label>`}
        <div class="nn-dropdown nn-dropdown--multi${this.config.icon ? ' nn-dropdown--icon' : ''}">
          <button class="nn-dropdown__trigger" type="button" aria-label="${_('Post to:')} ${this.getSelectionText()}" ${this.config.isTestMode ? 'disabled' : ''}>
            ${this.config.icon ? '<svg class="nn-dropdown__icon" aria-hidden="true"><use href="#icon-globe"/></svg>' : ''}
            <span class="nn-dropdown__label">${this.getSelectionText()}</span>
            <span class="nn-dropdown__arrow" aria-hidden="true"></span>
          </button>
          <div class="nn-dropdown__menu">
            ${relayOptions}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Setup event listeners after rendering
   */
  public setupEventListeners(container: HTMLElement): void {
    this.container = container;

    const wrapper = container.querySelector('.nn-dropdown') as HTMLElement;
    const trigger = container.querySelector('.nn-dropdown__trigger');
    const menu = container.querySelector('.nn-dropdown__menu') as HTMLElement;

    if (!wrapper || !trigger || !menu || this.config.isTestMode) return;

    // Toggle dropdown on trigger click. Opening claims the app-wide popup
    // slot — any other open popup (emoji/GIF picker, another dropdown)
    // closes in the same tap (popupExclusion).
    trigger.addEventListener('click', e => {
      e.stopPropagation();
      if (wrapper.classList.contains('nn-dropdown--open')) {
        this.closeDropdown(wrapper);
        return;
      }
      claimPopup(this.popupId, () => this.closeDropdown(wrapper), wrapper);
      wrapper.classList.add('nn-dropdown--open');
      // Position-sensitive open: flip the menu toward the free space —
      // the toolbar-row icon trigger sits at the screen's bottom edge,
      // so the menu must drop up there (same logic as the NnDropdown
      // component; measured after the menu becomes visible).
      flipMenuToFreeSpace(wrapper, menu);
    });

    // Handle checkbox changes
    const checkboxes = menu.querySelectorAll('input[type="checkbox"]');
    checkboxes.forEach(checkbox => {
      checkbox.addEventListener('change', e => {
        const input = e.target as HTMLInputElement;
        if (input.checked) {
          this.config.selectedRelays.add(input.value);
        } else {
          this.config.selectedRelays.delete(input.value);
        }
        this.updateDisplay();
        this.config.onChange(this.config.selectedRelays);
      });
    });

    // Close dropdown when clicking outside (only while actually open —
    // the claim's close path runs through closeDropdown as well).
    this.documentClickHandler = (e: MouseEvent) => {
      if (
        wrapper.classList.contains('nn-dropdown--open') &&
        !wrapper.contains(e.target as Node)
      ) {
        this.closeDropdown(wrapper);
      }
    };
    document.addEventListener('click', this.documentClickHandler);
  }

  /**
   * Update display text
   */
  public updateDisplay(): void {
    if (!this.container) return;

    const label = this.container.querySelector('.nn-dropdown__label');
    if (label) {
      label.textContent = this.getSelectionText();
    }
    // The icon-only trigger carries its state in the aria-label (the
    // visible label text is visually hidden there).
    const trigger = this.container.querySelector('.nn-dropdown__trigger');
    if (trigger) {
      trigger.setAttribute(
        'aria-label',
        `${_('Post to:')} ${this.getSelectionText()}`
      );
    }
  }

  /**
   * Get selection display text
   */
  private getSelectionText(): string {
    if (this.config.isTestMode) {
      return 'Local relay (TEST mode)';
    }

    const count = this.config.selectedRelays.size;
    if (count === 0) return 'Select relays...';
    if (count === 1) return '1 relay';
    return `${count} relays`;
  }

  /**
   * Close the relay menu and drop its app-wide popup claim.
   */
  private closeDropdown(wrapper: HTMLElement): void {
    wrapper.classList.remove('nn-dropdown--open');
    releasePopup(this.popupId);
  }

  /**
   * Cleanup event listeners
   */
  public destroy(): void {
    releasePopup(this.popupId);
    if (this.documentClickHandler) {
      document.removeEventListener('click', this.documentClickHandler);
      this.documentClickHandler = null;
    }
    this.container = null;
  }
}
