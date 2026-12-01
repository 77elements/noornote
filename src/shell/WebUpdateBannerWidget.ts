/**
 * Web-update sidebar widget (v2) — "App updated." + Reload when a newer
 * web deployment was detected (WebUpdateCheck). Core chrome like the
 * whats-new hint: no addon runtime — the stage provides the instance and
 * the entitlement comes from the service's sticky detection state
 * (widgetGateDeps.webUpdate.available). Slot 1 (top) of the widget stack.
 */

import { reloadApp } from '../helpers/reloadApp';
import { _ } from '../i18n';
import type { FocusWidgetLike } from './focusWidgetReconcile';

export class WebUpdateBannerWidget implements FocusWidgetLike {
  private host: HTMLElement | null = null;

  /** Focus UI (v2): render into the stage's side-stack slot (null =
   * teardown — the markup dies with the host node, listeners included). */
  setFocusHost(host: HTMLElement | null): void {
    this.host = host;
    if (!host) return;
    host.innerHTML = `
      <div class="sidebar-widget sidebar-web-update">
        <span class="sidebar-web-update__text">${_('App updated.')}</span>
        <button type="button" class="btn-v2 btn-v2--filled sidebar-web-update__reload">${_('Reload')}</button>
      </div>
    `;
    host
      .querySelector('.sidebar-web-update__reload')
      ?.addEventListener('click', () => reloadApp());
  }

  /** Full teardown: detach markup + drop the host reference. */
  destroy(): void {
    if (this.host) this.host.innerHTML = '';
    this.host = null;
  }
}
