/**
 * BtcPriceAddonView
 *
 * View for the BTC Price object (start view): the live "1 BTC = …" rate
 * display plus the "Show BTC Sidebar Widget" switch and the shared Fiat
 * Currency dropdown in the addon content zone. Enable/disable lives in
 * the OBJECT visibility — hiding the object shuts the addon down
 * (domainShutdown), no in-view switch (the old v1 toggle is gone).
 */

import { View } from '../../components/views/View';
import { Switch } from '../../components/ui/Switch';
import { NnDropdown } from '../../components/ui/NnDropdown';
import { TypedEventBus } from '../../core/TypedEventBus';
import { ToastService } from '../../services/ToastService';
import { ExchangeRateService } from '../../services/ExchangeRateService';
import { KeychainStorage } from '../../services/KeychainStorage';
import { AddonLoader } from '../AddonLoader';
import {
  isBtcPriceEnabled,
  isBtcPriceSidebarWidget,
  setBtcPriceSidebarWidget,
} from './index';
import type { BtcPriceSidebarWidget } from './BtcPriceSidebarWidget';
import type { BtcPriceRuntime } from './runtime';
import { _ } from '../../i18n';

export class BtcPriceAddonView extends View {
  private container: HTMLElement;
  private contentEl: HTMLElement | null = null;
  private widgetSwitch: Switch | null = null;
  private currencyDropdown: NnDropdown | null = null;
  private display: BtcPriceSidebarWidget | null = null;
  private toggleSubId: string | null = null;

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-btc-price';

    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('BTC Price')}</h1>
        <div data-addon-content="btc-price"></div>
      </div>
    `;

    this.contentEl = this.container.querySelector(
      '[data-addon-content="btc-price"]'
    );

    // The runtime is loaded (the object is open) — the content always
    // mounts; the legacy enable flag only still gates the sidebar chip.
    void this.mountContent();

    this.toggleSubId = TypedEventBus.getInstance().on(
      'btc-price:addon-toggle',
      (payload: { enabled: boolean }) => {
        if (payload.enabled) void this.mountContent();
        else this.unmountContent();
      }
    );
  }

  private async mountContent(): Promise<void> {
    if (!this.contentEl || this.display) return;

    this.contentEl.innerHTML = `
      <div class="btc-price-display"></div>
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Show BTC Sidebar Widget')}</span>
          <div class="setting__control" data-btc-sidebar-switch-mount></div>
          <p class="setting__desc">${_('Show the "1 BTC = …" rate line in the sidebar.')}</p>
        </div>
        <div class="setting">
          <span class="setting__label">${_('Fiat Currency')}</span>
          <div class="setting__control" data-btc-currency-mount></div>
          <p class="setting__desc">${_('Shared with Zaps and the Wallet Balance addon, changing it updates everywhere.')}</p>
        </div>
      </section>
    `;

    const { BtcPriceSidebarWidget } = await import('./BtcPriceSidebarWidget');
    if (!this.contentEl || this.display) return; // unmounted while loading

    this.display = new BtcPriceSidebarWidget({
      container: () =>
        this.contentEl?.querySelector('.btc-price-display') ?? null,
      visible: () => isBtcPriceEnabled() && !!this.contentEl,
    });
    this.display.mount();

    this.setupWidgetSwitch();
    await this.setupCurrencyDropdown();
  }

  private setupWidgetSwitch(): void {
    const mount = this.contentEl?.querySelector(
      '[data-btc-sidebar-switch-mount]'
    );
    if (!mount) return;

    this.widgetSwitch = new Switch({
      label: '',
      checked: isBtcPriceSidebarWidget(),
      onChange: checked => {
        setBtcPriceSidebarWidget(checked);
        AddonLoader.getInstance()
          .getRuntime<BtcPriceRuntime>('btc-price')
          ?.widget?.refresh();
        // The Focus UI stage places/removes the widget slot live.
        TypedEventBus.getInstance().emit('btc-price:widget-toggle', {
          enabled: checked,
        });
      },
    });
    mount.innerHTML = this.widgetSwitch.render();
    this.widgetSwitch.setupEventListeners(this.contentEl as HTMLElement);
  }

  private async setupCurrencyDropdown(): Promise<void> {
    const mount = this.contentEl?.querySelector('[data-btc-currency-mount]');
    if (!mount) return;

    const stored = await KeychainStorage.loadFiatCurrency();
    if (!this.contentEl) return; // unmounted while loading

    const currencies =
      ExchangeRateService.getInstance().getAvailableCurrencies();
    const options = currencies.map(c => ({
      value: c.code,
      label: `${c.symbol} ${c.name} (${c.code})`,
    }));

    this.currencyDropdown = new NnDropdown({
      options,
      selectedValue: stored ?? 'EUR',
      onChange: async code => {
        await KeychainStorage.saveFiatCurrency(code);
        window.dispatchEvent(
          new CustomEvent('fiat-currency-changed', {
            detail: { currency: code },
          })
        );
        ToastService.show(_('Fiat currency saved'), 'success');
      },
    });
    mount.appendChild(this.currencyDropdown.getElement());
  }

  private unmountContent(): void {
    this.currencyDropdown?.destroy();
    this.currencyDropdown = null;
    this.widgetSwitch?.destroy();
    this.widgetSwitch = null;
    this.display?.destroy();
    this.display = null;
    if (this.contentEl) this.contentEl.innerHTML = '';
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Pull-to-refresh (v2): the widget's refresh — one public-API fetch
   * (10s cooldown) updates the sidebar widget and this view's rate line
   * (same element, re-parented by the stage). No view rebuild.
   */
  public refresh(): void {
    this.display?.refresh();
  }

  public destroy(): void {
    if (this.toggleSubId) {
      TypedEventBus.getInstance().off(this.toggleSubId);
      this.toggleSubId = null;
    }
    this.unmountContent();
    this.contentEl = null;
    this.container.innerHTML = '';
  }
}
