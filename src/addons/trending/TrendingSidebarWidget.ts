/**
 * TrendingSidebarWidget — Top-10 trending notes in the FV sidebar stack
 * (slot `trending`, last position of WIDGET_IDS), plus a "More" link to
 * the /trending object.
 *
 * FocusWidgetLike contract: the stage mounts the widget via setFocusHost
 * (the side-stack slot) — no classic v1 sidebar mount. Data rides the
 * trending module API (TTL-cached pipeline, shared with the view — the
 * widget never refetches on its own; a fresh cache paints instantly, a
 * cold widget triggers one shared pipeline run).
 *
 * Row layout (2 columns, Grid): profile pic left, info stack right —
 * name + relative time on line 1, 2 lines of truncated content below.
 * Vertical rhythm $gap (1rem).
 */

import { ModuleLoader } from '../../core/ModuleLoader';
import type { TrendingModuleApi } from '../../modules/trending/contracts';
import { Router } from '../../services/Router';
import { UserProfileService } from '../../services/UserProfileService';
import { formatTimeAgo } from '../../helpers/formatTimeAgo';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { _ } from '../../i18n';
import type { TrendingEntry } from './trendingFusion';

export class TrendingSidebarWidget {
  private host: HTMLElement | null = null;
  private loading = false;

  /** FocusWidgetLike (v2): render into the stage's side-stack slot. */
  setFocusHost(host: HTMLElement | null): void {
    this.host = host;
    if (!host) return;
    host.innerHTML = `
      <div class="sidebar-widget sidebar-trending" data-trending-widget>
        <div class="sidebar-trending__header">
          <span class="sidebar-trending__title">${_('Trending')}</span>
        </div>
        <div class="sidebar-trending__list" data-trending-list>
          <div class="sidebar-widget__empty pulsate">${_('Loading…')}</div>
        </div>
        <a href="/trending" class="sidebar-trending__more btn-v2 btn-v2--outline" data-trending-more>${_('More')}</a>
      </div>
    `;
    host.querySelector('[data-trending-more]')?.addEventListener('click', e => {
      e.preventDefault();
      Router.getInstance().navigate('/trending');
    });
    void this.update();
  }

  /** One render pass — cache-first, one shared pipeline run when cold. */
  private async update(): Promise<void> {
    if (!this.host || this.loading) return;
    this.loading = true;
    try {
      const api =
        ModuleLoader.getInstance().getApi<TrendingModuleApi>('trending');
      if (!api) return;
      const result = await api.getTrending();
      this.render(result?.entries?.slice(0, 10) ?? []);
    } finally {
      this.loading = false;
    }
  }

  private render(entries: TrendingEntry[]): void {
    if (!this.host) return;
    const list = this.host.querySelector('[data-trending-list]');
    if (!list) return;
    if (entries.length === 0) {
      list.innerHTML = `<div class="sidebar-widget__empty">${_('Nothing trending right now')}</div>`;
      return;
    }
    const profiles = UserProfileService.getInstance();
    // Batch-prefetch the row authors (one cache-miss pass; render-ready
    // helpers fall back while fetching and update via their subscribers).
    void profiles.getUserProfiles(entries.map(e => e.event.pubkey));

    list.innerHTML = entries
      .map(entry => {
        const { event } = entry;
        const id = event.id ?? '';
        const name = escapeHtml(profiles.getDisplayName(event.pubkey));
        const picture = profiles.getDisplayPicture(event.pubkey);
        const snippet = escapeHtml(
          event.content.replace(/\s+/g, ' ').trim().slice(0, 140)
        );
        return `
          <a class="sidebar-trending__row" href="/note/${escapeHtmlAttr(id)}" data-event-id="${escapeHtmlAttr(id)}">
            <img class="profile-pic profile-pic--medium" src="${escapeHtmlAttr(picture)}" alt="" width="40" height="40" loading="lazy" decoding="async" />
            <span class="sidebar-trending__info">
              <span class="sidebar-trending__meta">
                <span class="sidebar-trending__name">${name}</span>
                <span class="sidebar-trending__time compact">${escapeHtml(formatTimeAgo(event.created_at * 1000))}</span>
              </span>
              <span class="sidebar-trending__snippet">${snippet}</span>
            </span>
          </a>`;
      })
      .join('');

    list
      .querySelectorAll<HTMLAnchorElement>('.sidebar-trending__row')
      .forEach(row => {
        row.addEventListener('click', e => {
          e.preventDefault();
          const id = row.dataset.eventId;
          if (id) Router.getInstance().navigate(`/note/${id}`);
        });
      });
  }

  /** Full teardown: the markup dies with the host node (listeners included). */
  destroy(): void {
    if (this.host) this.host.innerHTML = '';
    this.host = null;
  }
}
