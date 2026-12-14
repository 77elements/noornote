/**
 * TrendingAddonView — the Trending object page (v2 FV object, /trending).
 *
 * Layout per user spec: the "Show Sidebar Widget" switch at the top, the
 * Top-30 fused trending list below. The switch is the LEGAL widget toggle
 * (trending:widget-toggle — the stage places/removes the side-stack slot
 * live); the object itself is activated by SV visibility, no enable
 * switch (Focus Principle).
 *
 * Data rides the trending module API (TTL-cached multi-source RRF
 * pipeline in TrendingOrchestrator). Pull-to-refresh forces the pipeline.
 */

import { View } from '../../components/views/View';
import { Switch } from '../../components/ui/Switch';
import { ModuleLoader } from '../../core/ModuleLoader';
import { TypedEventBus } from '../../core/TypedEventBus';
import type { TrendingModuleApi } from '../../modules/trending/contracts';
import { Router } from '../../services/Router';
import { UserProfileService } from '../../services/UserProfileService';
import { formatTimeAgo } from '../../helpers/formatTimeAgo';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { _ } from '../../i18n';
import {
  isTrendingGmFilter,
  isTrendingSidebarWidget,
  setTrendingGmFilter,
  setTrendingSidebarWidget,
} from './index';
import { isGmPost, type TrendingEntry } from './trendingFusion';

const VIEW_LIMIT = 30;

export class TrendingAddonView extends View {
  private container: HTMLElement;
  private contentEl: HTMLElement | null = null;
  private widgetSwitch: Switch | null = null;
  private gmSwitch: Switch | null = null;
  /** The FULL fused list — the GM filter + the 30-limit apply at render. */
  private fusedEntries: TrendingEntry[] = [];

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-trending';

    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Trending')}</h1>
        <p class="trending-sources">${_('Rankings aggregated from relay.ditto.pub and trending.relays.land')}</p>
        <div data-addon-content="trending"></div>
      </div>
    `;
    this.contentEl = this.container.querySelector(
      '[data-addon-content="trending"]'
    );
    void this.mountContent();
  }

  private async mountContent(): Promise<void> {
    if (!this.contentEl) return;
    this.contentEl.innerHTML = `
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Show Sidebar Widget')}</span>
          <div class="setting__control" data-trending-sidebar-switch-mount></div>
          <p class="setting__desc">${_('Show the top 10 trending notes in the sidebar.')}</p>
        </div>
      </section>
      <div class="trending-gm" data-trending-gm>
        <span class="trending-gm__label">${_('Filter out "GM" posts')}</span>
        <span data-trending-gm-switch-mount></span>
      </div>
      <div class="trending-list" data-trending-list>
        <div class="trending-list__empty pulsate">${_('Loading…')}</div>
      </div>
    `;
    this.setupWidgetSwitch();
    this.setupGmSwitch();
    await this.loadList(false);
  }

  private setupWidgetSwitch(): void {
    const mount = this.contentEl?.querySelector(
      '[data-trending-sidebar-switch-mount]'
    );
    if (!mount) return;
    this.widgetSwitch = new Switch({
      label: '',
      checked: isTrendingSidebarWidget(),
      onChange: checked => {
        setTrendingSidebarWidget(checked);
        // The Focus UI stage places/removes the widget slot live.
        TypedEventBus.getInstance().emit('trending:widget-toggle', {
          enabled: checked,
        });
      },
    });
    mount.innerHTML = this.widgetSwitch.render();
    this.widgetSwitch.setupEventListeners(this.contentEl as HTMLElement);
  }

  /** The "Filter out GM posts" switch — one row above the list, right. */
  private setupGmSwitch(): void {
    const mount = this.contentEl?.querySelector(
      '[data-trending-gm-switch-mount]'
    );
    if (!mount) return;
    this.gmSwitch = new Switch({
      label: '',
      checked: isTrendingGmFilter(),
      onChange: checked => {
        setTrendingGmFilter(checked);
        // No refetch needed — the fused result in the TTL cache is
        // untouched; only the rendered Top-30 re-filters.
        this.renderList();
      },
    });
    mount.innerHTML = this.gmSwitch.render();
    this.gmSwitch.setupEventListeners(this.contentEl as HTMLElement);
  }

  /** Load (or force-reload) the fused list and render the Top-30. */
  private async loadList(force: boolean): Promise<void> {
    if (!this.contentEl) return;
    const list = this.contentEl.querySelector('[data-trending-list]');
    if (!list) return;
    try {
      const api =
        ModuleLoader.getInstance().getApi<TrendingModuleApi>('trending');
      if (!api) throw new Error('trending module unavailable');
      const result = await api.getTrending(force);
      this.fusedEntries = result.entries;
      this.renderList();
    } catch {
      list.innerHTML = `<div class="trending-list__empty">${_('Nothing trending right now')}</div>`;
    }
  }

  /** The fused list, GM-filtered per the switch, limited to the Top-30. */
  private visibleEntries(): TrendingEntry[] {
    const filtered = isTrendingGmFilter()
      ? this.fusedEntries.filter(entry => !isGmPost(entry.event.content))
      : this.fusedEntries;
    return filtered.slice(0, VIEW_LIMIT);
  }

  private renderList(): void {
    const list = this.contentEl?.querySelector('[data-trending-list]');
    if (!list) return;
    const renderEntries = this.visibleEntries();
    if (renderEntries.length === 0) {
      list.innerHTML = `<div class="trending-list__empty">${_('Nothing trending right now')}</div>`;
      return;
    }
    const profiles = UserProfileService.getInstance();
    void profiles.getUserProfiles(renderEntries.map(e => e.event.pubkey));

    list.innerHTML = `
      <div class="trending-list__grid">
        ${renderEntries
          .map((entry, i) => {
            const { event } = entry;
            const id = event.id ?? '';
            const name = escapeHtml(profiles.getDisplayName(event.pubkey));
            const picture = profiles.getDisplayPicture(event.pubkey);
            const snippet = escapeHtml(
              event.content.replace(/\s+/g, ' ').trim().slice(0, 160)
            );
            return `
              <a class="trending-list__row" href="/note/${escapeHtmlAttr(id)}" data-event-id="${escapeHtmlAttr(id)}" data-index="${i}">
                <img class="profile-pic profile-pic--medium" src="${escapeHtmlAttr(picture)}" alt="" width="40" height="40" loading="lazy" decoding="async" />
                <span class="trending-list__info">
                  <span class="trending-list__meta">
                    <span class="trending-list__name">${name}</span>
                    <span class="trending-list__time compact">${escapeHtml(formatTimeAgo(event.created_at * 1000))}</span>
                  </span>
                  <span class="trending-list__snippet">${snippet}</span>
                </span>
              </a>`;
          })
          .join('')}
      </div>
    `;

    list
      .querySelectorAll<HTMLAnchorElement>('.trending-list__row')
      .forEach(row => {
        row.addEventListener('click', e => {
          e.preventDefault();
          const id = row.dataset.eventId;
          if (id) Router.getInstance().navigate(`/note/${id}`);
        });
      });
  }

  /** Pull-to-refresh (v2 Android): force the pipeline past the TTL. */
  async refresh(): Promise<void> {
    await this.loadList(true);
  }

  destroy(): void {
    this.widgetSwitch?.destroy();
    this.widgetSwitch = null;
    this.gmSwitch?.destroy();
    this.gmSwitch = null;
    this.contentEl = null;
    this.container.innerHTML = '';
    this.fusedEntries = [];
  }

  getElement(): HTMLElement {
    return this.container;
  }
}
