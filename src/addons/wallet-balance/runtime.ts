/**
 * Wallet Balance addon runtime.
 *
 * Loaded dynamically by AddonLoader only when the addon flag is ON.
 * The static import of WalletBalanceDisplay below is the single entry
 * point that pulls the heavy module into its own chunk — core code no
 * longer imports WalletBalanceDisplay directly.
 *
 * Owns the sidebar balance widget; torn down by destroy() so timers, DOM
 * nodes and the listeners never leak across logout / account-switch /
 * toggle-off. The addon page display is owned by WalletBalanceAddonView.
 *
 * Destroy contract — must fully unwind:
 *   - WalletBalanceDisplay.destroy() removes the 3 window listeners
 *     (nwc-connection-restored, zap-sent, fiat-currency-changed), clears
 *     the 60s update interval, removes the toggle button click handler,
 *     sets a `destroyed` flag so in-flight async writes are skipped, and
 *     detaches its root element from the DOM.
 *   - `display` is nulled so GC can reclaim the instance and its NWC/
 *     ExchangeRate service references.
 */

import { WalletBalanceDisplay } from '../../components/ui/WalletBalanceDisplay';
import type { AddonContext, AddonRuntime } from '../AddonLoader';

const runtime: AddonRuntime & { widget: WalletBalanceDisplay | null } = {
  widget: null,

  async init(_ctx: AddonContext): Promise<void> {
    if (this.widget) return; // idempotent
    this.widget = new WalletBalanceDisplay();
    // Focus UI (v2) only: the display mounts detached and the focus
    // stage re-parents it into a side-stack slot via setFocusHost()
    // (structural FocusWidgetLike contract). The classic v1 sidebar
    // container is gone (2.0 flip).
  },

  async destroy(): Promise<void> {
    if (!this.widget) return;
    this.widget.destroy();
    this.widget = null;
  },
};

export default runtime;
