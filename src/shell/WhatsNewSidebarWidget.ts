/**
 * WhatsNewSidebarWidget — the "What's new in v{APP_VERSION}" sidebar hint
 * (v2, core chrome — NOT an addon: the whats-new object is a locked static
 * page, so the widget needs no addon runtime; widgetFor() short-circuits
 * here BEFORE the addon path, whose unknown-id fallthrough would otherwise
 * ensure-load an unrelated addon).
 *
 * Inventory Principle: the whats-new domain is LOCKED (never hideable), so
 * the widget is visibility-entitled like the other sidebar widgets — "the
 * widgets ARE SV content". The X is NOT an object enable switch: it
 * dismisses the version-scoped hint (per account, helpers/whatsNew.ts);
 * the next release bumps __APP_VERSION__ and the hint reappears
 * automatically. The object itself (SV circle + /whats-new page) stays
 * reachable regardless.
 */

import { _ } from '../i18n';
import { Router } from '../services/Router';
import { TypedEventBus } from '../core/TypedEventBus';
import type { FocusWidgetLike } from './focusWidgetReconcile';

declare const __APP_VERSION__: string;

export class WhatsNewSidebarWidget implements FocusWidgetLike {
  private host: HTMLElement | null = null;

  /** Focus UI (v2): render into the stage's side-stack slot (null =
   * teardown — the markup dies with the host node, listeners included). */
  setFocusHost(host: HTMLElement | null): void {
    this.host = host;
    if (!host) return;
    host.innerHTML = `
      <div class="sidebar-widget sidebar-whats-new" data-whats-new>
        <div class="sidebar-widget__cols">
          <a href="/whats-new/" class="sidebar-whats-new__link">
            <span>${_("What's new in v%s", __APP_VERSION__)}</span>
          </a>
          <button
            class="sidebar-widget__refresh sidebar-whats-new__close"
            type="button"
            data-action="whats-new-dismiss"
            aria-label="${_('Dismiss')}"
            title="${_('Dismiss')}"
          >
            <svg><use href="#icon-close"/></svg>
          </button>
        </div>
      </div>
    `;
    // The link rides the same navigation path the SV circle takes — the
    // v2 route /whats-new resolves to the whats-new object (focusUrlState).
    host
      .querySelector('.sidebar-whats-new__link')
      ?.addEventListener('click', e => {
        e.preventDefault();
        Router.getInstance().navigate('/whats-new');
      });
    // Dismiss: the STAGE persists the per-account state and drops the host
    // (setWidgetAvailable's reconcile-consistent drop path) — the widget
    // itself stays dumb DOM + one event.
    host
      .querySelector('[data-action="whats-new-dismiss"]')
      ?.addEventListener('click', () => {
        TypedEventBus.getInstance().emit('whats-new:widget-dismiss', {});
      });
  }

  /** Full teardown: detach markup + drop the host reference. */
  destroy(): void {
    if (this.host) this.host.innerHTML = '';
    this.host = null;
  }
}
