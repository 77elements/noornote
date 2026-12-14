/**
 * Trending addon runtime (AddonLoader lifecycle).
 *
 * Owns the sidebar trending widget; torn down by destroy() so the widget
 * DOM and its in-flight fetch never leak across logout / account-switch /
 * toggle-off. The object page display is owned by TrendingAddonView.
 *
 * No pollers: the widget fetches once per mount (TTL-cached pipeline in
 * TrendingOrchestrator — shared with the view, no refetch on every mount).
 */

import type { AddonContext, AddonRuntime } from '../AddonLoader';
import { diagLog } from '../../services/DiagnosticLogger';
import { TrendingSidebarWidget } from './TrendingSidebarWidget';

export class TrendingRuntime implements AddonRuntime {
  private initialized = false;
  /** Public so the view can refresh it live via AddonLoader.getRuntime(). */
  public widget: TrendingSidebarWidget | null = null;

  async init(ctx: AddonContext): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.widget = new TrendingSidebarWidget();
    diagLog('addons', 'trending: runtime init', {
      npub: ctx.npub?.slice(0, 12),
    });
  }

  async destroy(): Promise<void> {
    if (!this.initialized) return;
    this.initialized = false;
    this.widget?.destroy();
    this.widget = null;
    diagLog('addons', 'trending: runtime destroy');
  }
}

export default new TrendingRuntime();
