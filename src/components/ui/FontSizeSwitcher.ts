/**
 * FontSizeSwitcher
 * Inline − / + controls for font-size scaling.
 * Mounted in .user-login-bar before AccountSwitcher.
 */

import { _ } from '../../i18n';
import { FontSizeService } from '../../services/FontSizeService';
import { TypedEventBus } from '../../core/TypedEventBus';

export class FontSizeSwitcher {
  private element: HTMLElement;
  private fontSizeService: FontSizeService;
  private subscription: string;

  /** Button family: v1 classic `.btn` (default) or the v2 outline
   * pills. Appearance only — behavior and JS hooks are identical. */
  constructor(options: { variant?: 'v1' | 'v2' } = {}) {
    const variant = options.variant ?? 'v1';
    this.fontSizeService = FontSizeService.getInstance();
    this.element = this.createElement(variant);
    this.updateButtonStates();

    this.subscription = TypedEventBus.getInstance().on(
      'font-size:changed',
      () => {
        this.updateButtonStates();
      }
    );
  }

  private createElement(variant: 'v1' | 'v2'): HTMLElement {
    const container = document.createElement('div');
    container.className = 'font-size-switcher';
    const btnClass =
      variant === 'v2'
        ? 'btn-v2 btn-v2--outline btn-v2--circle'
        : 'btn btn--secondary btn--square';
    container.innerHTML = `
      <span class="font-size-switcher__label">${_('Font Size')}</span>
      <div class="font-size-switcher__btns">
        <button class="${btnClass} font-size-switcher__btn--decrease" type="button" title="${_('Decrease font size')}">&minus;</button>
        <button class="${btnClass} font-size-switcher__btn--increase" type="button" title="${_('Increase font size')}">+</button>
      </div>
    `;

    container
      .querySelector('.font-size-switcher__btn--decrease')!
      .addEventListener('click', () => this.fontSizeService.cycleDown());

    container
      .querySelector('.font-size-switcher__btn--increase')!
      .addEventListener('click', () => this.fontSizeService.cycleUp());

    return container;
  }

  private updateButtonStates(): void {
    const scale = this.fontSizeService.getScale();
    const dec = this.element.querySelector(
      '.font-size-switcher__btn--decrease'
    ) as HTMLButtonElement;
    const inc = this.element.querySelector(
      '.font-size-switcher__btn--increase'
    ) as HTMLButtonElement;
    if (dec) dec.disabled = scale === 'small';
    if (inc) inc.disabled = scale === 'x-large';
  }

  public getElement(): HTMLElement {
    return this.element;
  }

  public destroy(): void {
    TypedEventBus.getInstance().off(this.subscription);
    this.element.remove();
  }
}
