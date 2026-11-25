/**
 * WalletBalanceAddonView
 *
 * View for the Wallet Balance object (start view): shows the live
 * transaction list. Enable/disable lives in the OBJECT visibility —
 * hiding the object shuts the addon down (domainShutdown), no in-view
 * switch (the old v1 toggle is gone).
 */

import { View } from '../../components/views/View';
import type { WalletTransactionList } from './WalletTransactionList';
import { _ } from '../../i18n';

export class WalletBalanceAddonView extends View {
  private container: HTMLElement;
  private contentEl: HTMLElement | null = null;
  private txList: WalletTransactionList | null = null;

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-wallet-balance';

    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Wallet Balance')}</h1>
        <div data-addon-content="wallet-balance"></div>
      </div>
    `;

    this.contentEl = this.container.querySelector(
      '[data-addon-content="wallet-balance"]'
    );

    // The runtime is loaded (the object is open) — the tx list always
    // mounts; the legacy enable flag only still gates the sidebar chip.
    void this.mountTxList();
  }

  private async mountTxList(): Promise<void> {
    if (!this.contentEl || this.txList) return;
    const { WalletTransactionList } = await import('./WalletTransactionList');
    this.txList = new WalletTransactionList();
    this.contentEl.appendChild(this.txList.getElement());
  }

  private unmountTxList(): void {
    this.txList?.destroy();
    this.txList = null;
    if (this.contentEl) this.contentEl.innerHTML = '';
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Pull-to-refresh (v2): re-mount the transaction list — a fresh relay
   * fetch for the object's content. The balance widget is the runtime's
   * and stays untouched (it lives in the side-stack slot).
   */
  public refresh(): void {
    this.unmountTxList();
    void this.mountTxList();
  }

  public destroy(): void {
    this.unmountTxList();
    this.contentEl = null;
    this.container.innerHTML = '';
  }
}
