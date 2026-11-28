/**
 * Focus object settings (v2) — per-object panels for the ED-b bottom
 * drawer, opened by the gear action button on the focused object.
 *
 * Each panel COMPOSES its own small setting list from the same storage
 * helpers the classic settings use — identical storage keys, identical
 * TypedEventBus events, identical toasts — so both UIs share one state.
 * The v1 sections are monoliths (theme/language/layout mixed with feed
 * toggles) and are deliberately NOT mounted here: a panel carries only
 * what its object needs. The classic UI settings dissolve step by step
 * as objects gain panels (docs/todos/v2-focus-ui.md).
 */

import { Switch } from '../components/ui/Switch';
import { NnDropdown } from '../components/ui/NnDropdown';
import { KeySignerClient } from '../services/KeySignerClient';
import { NotificationPrioritySection } from '../components/settings/NotificationPrioritySection';
import { confirmResetBookmarkReadState } from '../services/confirmResetBookmarkReadState';
import { BookmarkReadStateService } from '../services/BookmarkReadStateService';
import {
  isReadSyncEnabled,
  setReadSyncEnabled,
  getReadSyncFrequency,
  setReadSyncFrequency,
  type BookmarkReadSyncFrequency,
} from '../addons/bookmarks/index';
import {
  isProfileListingsEnabled,
  setProfileListingsEnabled,
  isTimelineListingsEnabled,
  setTimelineListingsEnabled,
  getTimelineListingFrequency,
  setTimelineListingFrequency,
  type ListingFrequency,
} from '../addons/marketplace/index';
import { TypedEventBus } from '../core/TypedEventBus';
import { ToastService } from '../services/ToastService';
import { PetnameService } from '../services/PetnameService';
import {
  isPrivateFollowsEnabled,
  setPrivateFollowsEnabled,
} from '../lists/follows';
import {
  isPrivateBookmarksEnabled,
  setPrivateBookmarksEnabled,
} from '../lists/bookmarks';
import { isPrivateMutesEnabled, setPrivateMutesEnabled } from '../lists/mutes';
import {
  isClientTagEnabled,
  setClientTagEnabled,
} from '../helpers/clientTagSetting';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';
import {
  isShowReactionsEnabled,
  setShowReactionsEnabled,
} from '../helpers/reactionsFeedSetting';
import {
  isHideSelfRepostsEnabled,
  setHideSelfRepostsEnabled,
  getSelfRepostGap,
  setSelfRepostGap,
  type SelfRepostGap,
} from '../helpers/selfRepostSetting';
import {
  isHideHighlightsEnabled,
  setHideHighlightsEnabled,
} from '../helpers/highlightSetting';
import {
  isExpiryNoticeEnabled,
  setExpiryNoticeEnabled,
} from '../helpers/nip40';
import {
  renderListSyncButtons,
  bindListSyncButtons,
  runListSyncAction,
  getListSyncMode,
  setListSyncMode,
  type ListSyncListType,
} from '../helpers/ListSyncMode';
import type { FocusSettingsView } from './focusDomains';
import { _ } from '../i18n';

/**
 * Shared base: render the sections into the host element, drop everything
 * on destroy. Switches/radios bind element-scoped listeners only (they
 * die with the host); NnDropdown portals to document.body and needs an
 * explicit destroy() — panels hook that via `teardown`.
 */
abstract class FocusSettingsPanel implements FocusSettingsView {
  protected bus = TypedEventBus.getInstance();
  protected storage = PerAccountLocalStorage.getInstance();
  private host: HTMLElement | null = null;
  private teardownFns: Array<() => void> = [];

  mount(el: HTMLElement): void {
    this.host = el;
    el.innerHTML = this.render();
    this.bind(el);
  }

  destroy(): void {
    for (const fn of this.teardownFns) fn();
    this.teardownFns = [];
    if (this.host) this.host.innerHTML = '';
    this.host = null;
  }

  protected teardown(fn: () => void): void {
    this.teardownFns.push(fn);
  }

  protected abstract render(): string;
  protected abstract bind(el: HTMLElement): void;

  /** v1-parity switch mount: render into the control container. */
  protected mountSwitch(
    container: Element | null,
    checked: boolean,
    onChange: (checked: boolean) => void
  ): void {
    if (!container) return;
    const sw = new Switch({ label: '', checked, onChange });
    container.innerHTML = sw.render();
    sw.setupEventListeners(container as HTMLElement);
  }
}

/**
 * Social Media (Timeline) object settings — the feed-shaping toggles the
 * classic UI settings carried among global options. Every change applies
 * instantly to the open timeline via the same EventBus events v1 emits.
 */
export class FocusSocialSettings extends FocusSettingsPanel {
  protected render(): string {
    const gapOptions: Array<[SelfRepostGap, string]> = [
      ['3d', _('3 days')],
      ['1w', _('1 week')],
      ['3mo', _('3 months')],
      ['1y', _('1 year')],
      ['all', _('All self-reposts (any age)')],
    ];
    const hideSelfReposts = isHideSelfRepostsEnabled();
    return `
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Hide self-reposts')}</span>
          <div class="setting__control" data-focus-setting="hide-self-reposts"></div>
          <p class="setting__desc">
            ${_("Hides reposts of users' own notes from your timeline.")}
          </p>
          <div class="self-repost-gap${hideSelfReposts ? '' : ' is-hidden'}" data-focus-setting="self-repost-gap">
            <span class="setting__label">${_('Disable self-reposts younger than:')}</span>
            ${gapOptions
              .map(
                ([value, label]) => `
              <label class="nn-checkbox nn-checkbox--label-left">
                <span class="setting__label">${label}</span>
                <input type="radio" name="focus-self-repost-gap" value="${value}" ${getSelfRepostGap() === value ? 'checked' : ''} />
              </label>
            `
              )
              .join('')}
          </div>
        </div>
      </section>

      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Show reactions')}</span>
          <div class="setting__control" data-focus-setting="show-reactions"></div>
          <p class="setting__desc">
            ${_('Shows reactions (likes) from people you follow as entries in your timeline.')}
          </p>
        </div>
      </section>

      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Hide highlights')}</span>
          <div class="setting__control" data-focus-setting="hide-highlights"></div>
          <p class="setting__desc">
            ${_("Hides other users' highlight posts that quote an external website, including pure reposts of them.")}
          </p>
        </div>
      </section>

      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Show expiry notice')}</span>
          <div class="setting__control" data-focus-setting="expiry-notice"></div>
          <p class="setting__desc">
            ${_('Shows a "Post expires on …" line under notes with an expiration time (NIP-40).')}
          </p>
        </div>
      </section>

      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Enable post truncation')}</span>
          <div class="setting__control" data-focus-setting="post-truncation"></div>
          <p class="setting__desc">
            ${_('Long posts are collapsed behind a "Show More" button.')}
          </p>
        </div>
      </section>

      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Add client tag')}</span>
          <div class="setting__control" data-focus-setting="client-tag"></div>
          <p class="setting__desc">
            ${_('Marks notes you publish with a "via NoorNote" tag. Off by default.')}
          </p>
        </div>
      </section>
    `;
  }

  protected bind(el: HTMLElement): void {
    // Client tag (opt-in): marks published notes with "via NoorNote".
    // Read by AuthService.signEvent at signing time — no event emission
    // needed (the flag is read per signature, not cached anywhere).
    this.mountSwitch(
      el.querySelector('[data-focus-setting="client-tag"]'),
      isClientTagEnabled(),
      checked => {
        setClientTagEnabled(checked);
        ToastService.show(
          checked
            ? _('Posts will be signed with "via NoorNote"')
            : _('Posts will be signed without client tag'),
          'success'
        );
      }
    );
    // Hide self-reposts + age gap (gap applies only while hidden).
    this.mountSwitch(
      el.querySelector('[data-focus-setting="hide-self-reposts"]'),
      isHideSelfRepostsEnabled(),
      checked => {
        setHideSelfRepostsEnabled(checked);
        this.bus.emit('settings:hide-self-reposts-changed', {
          hidden: checked,
        });
        ToastService.show(
          checked
            ? _('Self-reposts hidden from timeline')
            : _('Self-reposts shown again'),
          'success'
        );
        el.querySelector(
          '[data-focus-setting="self-repost-gap"]'
        )?.classList.toggle('is-hidden', !checked);
      }
    );
    const gapLabels: Record<SelfRepostGap, string> = {
      '3d': _('3 days'),
      '1w': _('1 week'),
      '3mo': _('3 months'),
      '1y': _('1 year'),
      all: _('all'),
    };
    el.querySelectorAll('input[name="focus-self-repost-gap"]').forEach(
      radio => {
        radio.addEventListener('change', () => {
          const value = (radio as HTMLInputElement).value as SelfRepostGap;
          setSelfRepostGap(value);
          this.bus.emit('settings:hide-self-reposts-changed', {
            hidden: true,
          });
          ToastService.show(
            value === 'all'
              ? _('Hiding all self-reposts')
              : _('Hiding self-reposts younger than %s', gapLabels[value]),
            'success'
          );
        });
      }
    );

    // Show reactions (feed entries for followed users).
    this.mountSwitch(
      el.querySelector('[data-focus-setting="show-reactions"]'),
      isShowReactionsEnabled(),
      checked => {
        setShowReactionsEnabled(checked);
        this.bus.emit('settings:show-reactions-changed', { shown: checked });
        ToastService.show(
          checked
            ? _('Reactions from people you follow now appear in your timeline')
            : _('Reactions hidden from your timeline again'),
          'success'
        );
      }
    );

    // Hide others' web-source highlights.
    this.mountSwitch(
      el.querySelector('[data-focus-setting="hide-highlights"]'),
      isHideHighlightsEnabled(),
      checked => {
        setHideHighlightsEnabled(checked);
        this.bus.emit('settings:hide-highlights-changed', { hidden: checked });
        ToastService.show(
          checked
            ? _("Others' highlights hidden")
            : _('Highlights shown again'),
          'success'
        );
      }
    );

    // Expiry notices (NIP-40 line under expiring notes) — rendering-time
    // option, no live event in v1 either.
    this.mountSwitch(
      el.querySelector('[data-focus-setting="expiry-notice"]'),
      isExpiryNoticeEnabled(),
      checked => {
        setExpiryNoticeEnabled(checked);
        ToastService.show(
          checked ? _('Expiry notices shown') : _('Expiry notices hidden'),
          'success'
        );
      }
    );

    // Post truncation (long posts collapsed behind "Show More") — opt-in,
    // the default shows every post in full.
    this.mountSwitch(
      el.querySelector('[data-focus-setting="post-truncation"]'),
      this.storage.getPostTruncationEnabled(),
      checked => {
        this.storage.setPostTruncationEnabled(checked);
        this.bus.emit('settings:post-truncation-changed', {
          enabled: checked,
        });
        ToastService.show(
          checked
            ? _('Post truncation enabled')
            : _('Post truncation disabled - all posts will be shown in full'),
          'success'
        );
      }
    );
  }
}

/**
 * Articles object settings — the article feed source degree. Grows as
 * more article-specific settings move out of the classic UI settings.
 */
export class FocusArticlesSettings extends FocusSettingsPanel {
  protected render(): string {
    return `
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Article feed source, main view')}</span>
          <div class="setting__control" data-focus-setting="article-foaf"></div>
          <p class="setting__desc">
            ${_('Whose articles appear in the main article feed — higher degrees broaden the feed but take longer to build.')}
          </p>
        </div>
      </section>
    `;
  }

  protected bind(el: HTMLElement): void {
    const container = el.querySelector('[data-focus-setting="article-foaf"]');
    if (!container) return;
    const options = [
      { value: '1', label: _('Degree 1, Direct follows') },
      { value: '2', label: _('Degree 2, Friends of friends') },
      {
        value: '3',
        label: _('Degree 3, Friends of friends of friends (slow to build)'),
      },
    ];
    const labels: Record<string, string> = {
      '1': _('Degree 1 (direct follows)'),
      '2': _('Degree 2 (friends of friends)'),
      '3': _('Degree 3 (friends of friends of friends)'),
    };
    const dropdown = new NnDropdown({
      options,
      selectedValue: String(
        this.storage.get<number>(StorageKeys.ARTICLE_FEED_FOAF_DEGREE_MAIN, 1)
      ),
      onChange: value => {
        const degree = Number(value);
        this.storage.set(StorageKeys.ARTICLE_FEED_FOAF_DEGREE_MAIN, degree);
        this.bus.emit('settings:article-foaf-degree-changed', {
          variant: 'main',
          degree,
        });
        ToastService.show(
          _('Main article feed: %s', labels[value] ?? value),
          'success'
        );
      },
      className: 'article-foaf-dropdown',
    });
    container.appendChild(dropdown.getElement());
    // NnDropdown portals its menu to document.body and binds document/
    // window listeners — it must be destroyed explicitly.
    this.teardown(() => dropdown.destroy());
  }
}

/** Registry factories wired on the FocusDomainDefs. */
export const socialSettings = (): FocusSettingsView =>
  new FocusSocialSettings();
export const articlesSettings = (): FocusSettingsView =>
  new FocusArticlesSettings();

/**
 * Notifications object settings — the notification-priority drag list from
 * the classic settings, mounted as-is (same storage keys, same save toast,
 * same `notifications:priorities-changed` event the badge and orchestrator
 * listen on). The v1 section mounts itself into a `#<sectionId>-content`
 * slot, so the panel only renders that slot and cleans up via unmount().
 */
export class FocusNotificationsSettings extends FocusSettingsPanel {
  private section = new NotificationPrioritySection();

  protected render(): string {
    return '<div id="notification-priority-content"></div>';
  }

  protected bind(el: HTMLElement): void {
    this.section.mount(el);
  }

  override destroy(): void {
    this.section.unmount();
    super.destroy();
  }
}

export const notificationsSettings = (): FocusSettingsView =>
  composePanels([new FocusNotificationsSettings()]);

/**
 * Bookmarks object settings — the read-state sync block from the classic
 * addon settings (identical storage keys, toasts and service calls). The
 * addon Enable toggle is deliberately NOT repeated here: enabling/disabling
 * the addon is an addon-lifecycle action (Settings → Addons), not a
 * bookmark-object setting.
 */
export class FocusBookmarksSettings extends FocusSettingsPanel {
  protected render(): string {
    const freqOptions: Array<[BookmarkReadSyncFrequency, string]> = [
      ['rare', 'Rare (every 60 min)'],
      ['moderate', 'Moderate (every 30 min)'],
      ['frequent', 'Frequent (every 15 min)'],
      ['more-frequent', 'More Frequent (every 5 min)'],
      ['realtime', 'Every 60 seconds'],
    ];
    const syncEnabled = isReadSyncEnabled();
    return `
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Sync read bookmarks across relays')}</span>
          <div class="setting__control" data-focus-setting="read-sync"></div>
          <p class="setting__desc">
            ${_('Tracks which bookmarks you have opened and syncs the read-state across your devices (encrypted, only visible to you). When off, the sidebar shows the plain bookmark total.')}
          </p>
        </div>

        <div class="frequency-selector${syncEnabled ? '' : ' is-hidden'}">
          <p class="setting__label">${_('Sync frequency')}</p>
          ${freqOptions
            .map(
              ([value, label]) => `
            <label class="nn-checkbox nn-checkbox--label-left">
              <span class="setting__label">${_(label)}</span>
              <input type="radio" name="focus-bookmarks-read-freq" value="${value}" ${getReadSyncFrequency() === value ? 'checked' : ''} />
            </label>
          `
            )
            .join('')}
          <div class="setting">
            <div class="setting__control">
              <button class="btn-v2 btn-v2--filled" data-focus-setting="reset-read-state">${_('Reset read state')}</button>
            </div>
            <p class="setting__desc">
              ${_('Marks ALL bookmarks as unread again (also on your other devices after their next sync).')}
            </p>
          </div>
        </div>
      </section>
    `;
  }

  protected bind(el: HTMLElement): void {
    this.mountSwitch(
      el.querySelector('[data-focus-setting="read-sync"]'),
      isReadSyncEnabled(),
      checked => {
        setReadSyncEnabled(checked);
        const service = BookmarkReadStateService.getInstance();
        if (checked) void service.start();
        else service.stop();
        // Same visibility coupling as the classic addon settings: the
        // frequency block follows the sync switch, not the addon toggle.
        el.querySelector('.frequency-selector')?.classList.toggle(
          'is-hidden',
          !checked
        );
        // Mounted bookmarks views re-render: unread borders drop when the
        // feature deactivates, appear when it activates.
        this.bus.emit('bookmark:updated');
        ToastService.show(
          checked
            ? _('Bookmark read-state sync enabled')
            : _('Bookmark read-state sync disabled'),
          'success'
        );
      }
    );

    el.querySelectorAll<HTMLInputElement>(
      'input[name="focus-bookmarks-read-freq"]'
    ).forEach(radio => {
      radio.addEventListener('change', () => {
        const value = radio.value as BookmarkReadSyncFrequency;
        setReadSyncFrequency(value);
        ToastService.show(_('Sync frequency: %s', value), 'success');
      });
    });

    el.querySelector(
      '[data-focus-setting="reset-read-state"]'
    )?.addEventListener('click', () => confirmResetBookmarkReadState());
  }
}

export const bookmarksSettings = (): FocusSettingsView =>
  composePanels([
    new FocusListSyncSettings('bookmarks'),
    new FocusBookmarksSettings(),
    new FocusPrivateListSettings({
      hook: 'private-bookmarks',
      label: _('Use private bookmarks (NIP-51)'),
      description: _(
        'Private bookmarks (NIP-51) allow you to bookmark notes without publicly revealing what you bookmarked. Your bookmarks are encrypted and only you can see them.'
      ),
      listName: _('bookmarks'),
      isEnabled: () => isPrivateBookmarksEnabled(),
      setEnabled: setPrivateBookmarksEnabled,
    }),
  ]);

/**
 * Private-list (NIP-51) toggle — the same switch the classic Settings →
 * Privacy section carries, surfaced on the v2 list objects. One panel
 * class, three wirings (follows / bookmarks / mutes): identical storage
 * via the list orchestrators, identical toasts, identical texts — only
 * the labels differ.
 */
export class FocusPrivateListSettings extends FocusSettingsPanel {
  constructor(
    private config: {
      /** data-focus-setting hook name (must be unique per object panel). */
      hook: string;
      label: string;
      description: string;
      /** e.g. "follow lists" — interpolated into the NIP-51 caution line. */
      listName: string;
      isEnabled: () => boolean;
      setEnabled: (enabled: boolean) => void;
      /** NIP-51 caution line — off for non-list toggles (e.g. petnames). */
      caution?: boolean;
    }
  ) {
    super();
  }

  protected render(): string {
    const caution =
      this.config.caution === false
        ? ''
        : `<p class="setting__desc ${this.config.hook}-warning">
            <strong>${_('Caution:')}</strong>
            ${_("Not all Nostr clients support NIP-51 yet. If you use other clients that don't support NIP-51, you won't be able to see your private %s.", this.config.listName)}
          </p>`;
    return `
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_(this.config.label)}</span>
          <div class="setting__control" data-focus-setting="${this.config.hook}"></div>
          <p class="setting__desc">${_(this.config.description)}</p>
          ${caution}
        </div>
      </section>
    `;
  }

  protected bind(el: HTMLElement): void {
    this.mountSwitch(
      el.querySelector(`[data-focus-setting="${this.config.hook}"]`),
      this.config.isEnabled(),
      checked => {
        this.config.setEnabled(checked);
        ToastService.show(
          checked
            ? _('Private %s enabled', this.config.listName)
            : _('Private %s disabled', this.config.listName),
          'success'
        );
      }
    );
  }
}

export class FocusFollowsSettings extends FocusSettingsPanel {
  // Two composed one-toggle panels (the private-lists machinery, toasts
  // and caution lines included): the NIP-51 follows encryption + the
  // NIP-78 private petnames notes (no caution — not a NIP-51 feature).
  private readonly followsPanel = new FocusPrivateListSettings({
    hook: 'private-follows',
    label: _('Use private follows (NIP-51)'),
    description: _(
      'Private Follows (NIP-51) allow you to follow users without publicly revealing who you follow. Your follow list is encrypted and only you can see it.'
    ),
    listName: _('follow lists'),
    isEnabled: () => isPrivateFollowsEnabled(),
    setEnabled: setPrivateFollowsEnabled,
  });

  private readonly petnamesPanel = new FocusPrivateListSettings({
    hook: 'private-petnames',
    label: _('Private petnames'),
    description: _(
      'Adds a note icon next to each profile where you can store an encrypted, private note about that user (NIP-78). Notes are NIP-44 self-encrypted, only you can read them, and they are never published unencrypted. This is separate from public petnames, which live in your contact list and are visible to everyone.'
    ),
    listName: _('petnames'),
    isEnabled: () => PetnameService.getInstance().isPrivateNotesEnabled(),
    setEnabled: enabled =>
      PetnameService.getInstance().setPrivateNotesEnabled(enabled),
    caution: false,
  });

  protected render(): string {
    return `
      <div data-panel="follows"></div>
      <div data-panel="petnames"></div>
    `;
  }

  protected bind(el: HTMLElement): void {
    const followsHost = el.querySelector(
      '[data-panel="follows"]'
    ) as HTMLElement;
    const petnamesHost = el.querySelector(
      '[data-panel="petnames"]'
    ) as HTMLElement;
    this.followsPanel.mount(followsHost);
    this.petnamesPanel.mount(petnamesHost);
    this.teardown(() => {
      this.followsPanel.destroy();
      this.petnamesPanel.destroy();
    });
  }
}

/**
 * List-sync panel (ED-b) — the sync section that used to sit on top of
 * every list view (Easy-Mode hint with the Backup link, or the four
 * Manual-Mode buttons). Renders ListSyncMode.renderListSyncButtons()
 * and routes every action through the ListSyncMode bridge to the list
 * manager mounted on stage — the same handlers the former in-view
 * section bound. Re-renders on mode switches, no matter which surface
 * flipped the mode.
 */
export class FocusListSyncSettings extends FocusSettingsPanel {
  /** Live subscription to the mode-changed event (re-subscribed per mount). */
  private modeSubId: string | null = null;

  constructor(private readonly listType: ListSyncListType) {
    super();
  }

  protected render(): string {
    return renderListSyncButtons();
  }

  protected bind(el: HTMLElement): void {
    bindListSyncButtons(el, {
      onSyncFromRelays: () =>
        runListSyncAction(this.listType, 'sync-from-relays'),
      onSyncToRelays: () => runListSyncAction(this.listType, 'sync-to-relays'),
      onSaveToFile: () => runListSyncAction(this.listType, 'save-to-file'),
      onRestoreFromFile: () =>
        runListSyncAction(this.listType, 'restore-from-file'),
    });
    // Mode switch: OFF = Easy Mode (the default), ON = Manual Mode.
    // switchSyncMode-equivalent persistence emits 'list-sync-mode:changed'
    // — the subscription below re-renders this panel with the new mode.
    this.mountSwitch(
      el.querySelector('[data-list-sync-mode-toggle]'),
      getListSyncMode() === 'manual',
      checked => {
        setListSyncMode(checked ? 'manual' : 'easy');
        ToastService.show(
          _('Switched to %s', checked ? _('Manual Mode') : _('Easy Mode')),
          'success'
        );
      }
    );
    // Re-render on every mode flip (also flips from the classic List
    // Settings addon page). A mode flip re-runs mount() → bind(), so
    // drop the previous subscription before adding the new one.
    if (this.modeSubId !== null) this.bus.off(this.modeSubId);
    this.modeSubId = this.bus.on('list-sync-mode:changed', () => {
      if (el.isConnected) this.mount(el);
    });
    this.teardown(() => {
      if (this.modeSubId !== null) {
        this.bus.off(this.modeSubId);
        this.modeSubId = null;
      }
    });
  }
}

export const followsSettings = (): FocusSettingsView =>
  composePanels([
    // Sync controls first (moved up from the list view head), then the
    // private-lists machinery.
    new FocusListSyncSettings('follows'),
    new FocusFollowsSettings(),
  ]);

export const mutesSettings = (): FocusSettingsView =>
  composePanels([
    new FocusListSyncSettings('mutes'),
    new FocusPrivateListSettings({
      hook: 'private-mutes',
      label: _('Use private mutes (NIP-51)'),
      description: _(
        'Private mutes (NIP-51) allow you to mute users without publicly revealing who you muted. Your mute list is encrypted and only you can see it.'
      ),
      listName: _('mutes'),
      isEnabled: () => isPrivateMutesEnabled(),
      setEnabled: setPrivateMutesEnabled,
    }),
  ]);

/**
 * Tribes object settings — the sync controls (moved up from the list
 * view head). Tribes carry no other object settings yet.
 */
export const tribesSettings = (): FocusSettingsView =>
  composePanels([new FocusListSyncSettings('tribes')]);

/**
 * Marketplace object settings — the two distribution toggles from the
 * classic addon page (the enable switch stays in classic settings).
 * Reuses the marketplace addon's storage helpers, toasts and the
 * 'marketplace:timeline-toggle' event, so both UIs share one state.
 */
export class FocusMarketplaceSettings extends FocusSettingsPanel {
  protected render(): string {
    const freqOptions: Array<[ListingFrequency, string]> = [
      ['rare', _('Rare (every 60 min)')],
      ['moderate', _('Moderate (every 30 min)')],
      ['frequent', _('Frequent (every 15 min)')],
      ['more-frequent', _('More Frequent (every 5 min)')],
      ['realtime', _('Every 60 seconds')],
    ];
    return `
      <section class="section">
        <div class="setting">
          <span class="setting__label">${_("Show user's products on the profile page")}</span>
          <div class="setting__control" data-focus-setting="marketplace-profile-listings"></div>
        </div>
      </section>

      <section class="section">
        <div class="setting">
          <span class="setting__label">${_('Show listings from people I follow in my timeline')}</span>
          <div class="setting__control" data-focus-setting="marketplace-timeline-listings"></div>
          <div class="frequency-selector${isTimelineListingsEnabled() ? '' : ' is-hidden'}" data-focus-setting="marketplace-listing-frequency">
            ${freqOptions
              .map(
                ([value, label]) => `
              <label class="nn-checkbox nn-checkbox--label-left">
                <span class="setting__label">${label}</span>
                <input type="radio" name="focus-listing-frequency" value="${value}" ${getTimelineListingFrequency() === value ? 'checked' : ''} />
              </label>
            `
              )
              .join('')}
          </div>
        </div>
      </section>
    `;
  }

  protected bind(el: HTMLElement): void {
    // Profile products carousel (viewer-side preference, no event needed —
    // the carousel reads the flag when a profile renders).
    this.mountSwitch(
      el.querySelector('[data-focus-setting="marketplace-profile-listings"]'),
      isProfileListingsEnabled(),
      checked => {
        setProfileListingsEnabled(checked);
        ToastService.show(
          checked
            ? _('Products carousel enabled on profiles')
            : _('Products carousel hidden on profiles'),
          'success'
        );
      }
    );
    // Timeline listing injection: emit the same event the classic section
    // emits so MarketplaceTimelineInjector reacts instantly.
    this.mountSwitch(
      el.querySelector('[data-focus-setting="marketplace-timeline-listings"]'),
      isTimelineListingsEnabled(),
      checked => {
        setTimelineListingsEnabled(checked);
        this.bus.emit('marketplace:timeline-toggle', { enabled: checked });
        el.querySelector(
          '[data-focus-setting="marketplace-listing-frequency"]'
        )?.classList.toggle('is-hidden', !checked);
        ToastService.show(
          checked
            ? _('Timeline listings enabled')
            : _('Timeline listings disabled'),
          'success'
        );
      }
    );
    const freqLabels: Record<ListingFrequency, string> = {
      rare: _('Rare (60 min)'),
      moderate: _('Moderate (30 min)'),
      frequent: _('Frequent (15 min)'),
      'more-frequent': _('More Frequent (5 min)'),
      realtime: _('Every 60 seconds'),
    };
    el.querySelectorAll('input[name="focus-listing-frequency"]').forEach(
      radio => {
        radio.addEventListener('change', () => {
          const value = (radio as HTMLInputElement).value as ListingFrequency;
          setTimelineListingFrequency(value);
          ToastService.show(
            _('Listing frequency: %s', freqLabels[value]),
            'success'
          );
        });
      }
    );
  }
}

export const marketplaceSettings = (): FocusSettingsView =>
  new FocusMarketplaceSettings();

export const profileSettings = (): FocusSettingsView =>
  new FocusPrivateListSettings({
    hook: 'private-petnames',
    label: _('Private petnames'),
    description: _(
      'Adds a note icon next to each profile where you can store an encrypted, private note about that user (NIP-78). Notes are NIP-44 self-encrypted, only you can read them, and they are never published unencrypted. This is separate from public petnames, which live in your contact list and are visible to everyone.'
    ),
    listName: _('petnames'),
    isEnabled: () => PetnameService.getInstance().isPrivateNotesEnabled(),
    setEnabled: enabled =>
      PetnameService.getInstance().setPrivateNotesEnabled(enabled),
    caution: false,
  });

/**
 * Compose several settings panels into one vertical stack — each child
 * mounts into its own wrapper, `<hr>` dividers (`--color-3`) separate
 * them. Destroy runs in reverse mount order. Used where a detail state
 * pulls together panels from multiple sources (e.g. the composer's
 * ED-b: custom emojis manager above the scheduled posts list).
 */
export const composePanels = (
  panels: FocusSettingsView[]
): FocusSettingsView => {
  return {
    mount(el: HTMLElement): void {
      const stack = document.createElement('div');
      stack.className = 'focus-settings__stack';
      panels.forEach((panel, i) => {
        if (i > 0) {
          const hr = document.createElement('hr');
          hr.className = 'focus-settings__divider';
          stack.appendChild(hr);
        }
        const child = document.createElement('div');
        child.className = 'focus-settings__panel';
        stack.appendChild(child);
        panel.mount(child);
      });
      el.appendChild(stack);
    },
    destroy(): void {
      [...panels].reverse().forEach(p => p.destroy());
    },
  };
};

/**
 * Global settings panel (ED-b, opened by the SV gear): the settings that
 * belong to no focus object — relays, media, zaps, cache (v1's
 * /settings/* routes) — stacked, one v1 section per wrapper. Unlike the
 * object panels above this one mounts the full v1 monoliths (user
 * decision: global settings keep their complete v1 surface); the heavy
 * sections lazy-load as chunks on first open and unmount with the drawer.
 */
export class GlobalSettingsPanel implements FocusSettingsView {
  private host: HTMLElement | null = null;
  private mounted: Array<{ unmount(): void }> = [];

  mount(el: HTMLElement): void {
    this.host = el;
    // Wrapper sections carry the v1 content containers the sections
    // mount into (SettingsSection.getContentContainer queries
    // #<sectionId>-content within its parent).
    el.innerHTML = `
      <section class="general" data-global-section="general">
        <h2 class="focus-settings__section-title">${_('General')}</h2>
        <div id="general-settings-content" class="settings-sub-page__content"></div>
      </section>
      <section class="relays" data-global-section="relays">
        <h2 class="focus-settings__section-title">${_('Relays')}</h2>
        <div id="relay-settings-content" class="settings-sub-page__content"></div>
      </section>
      <section class="media" data-global-section="media">
        <h2 class="focus-settings__section-title">${_('Media')}</h2>
        <div id="media-content" class="settings-sub-page__content"></div>
      </section>
      <section class="zaps" data-global-section="zaps">
        <h2 class="focus-settings__section-title">${_('Zaps')}</h2>
        <div id="zaps-content" class="settings-sub-page__content"></div>
      </section>
      <section class="cache" data-global-section="cache">
        <h2 class="focus-settings__section-title">${_('Cache')}</h2>
        <div id="cache-settings-content" class="settings-sub-page__content"></div>
      </section>
      <section class="key-signer" data-global-section="key-signer">
        <h2 class="focus-settings__section-title">${_('Key Signer')}</h2>
        <div id="key-signer-content" class="settings-sub-page__content"></div>
      </section>
      <section class="privacy" data-global-section="privacy">
        <h2 class="focus-settings__section-title">${_('Privacy')}</h2>
        <div id="privacy-settings-content" class="settings-sub-page__content"></div>
      </section>`;
    void this.mountSections(el);
  }

  private async mountSections(host: HTMLElement): Promise<void> {
    const [general, relays, media, zaps, cache, keySigner, privacy] =
      await Promise.all([
        import('../components/settings/GeneralSettingsSection'),
        import('../components/settings/RelaySettingsSection'),
        import('../components/settings/MediaServerSection'),
        import('../components/settings/NWCSettingsSection'),
        import('../components/settings/CacheSettingsSection'),
        import('../components/settings/KeySignerSection'),
        import('../components/settings/PrivacySettingsSection'),
      ]);
    // The drawer may have closed while the chunks were loading.
    if (this.host !== host) return;
    const defs: Array<
      [
        new () => {
          mount(p: HTMLElement): Promise<void> | void;
          unmount(): void;
        },
        string,
      ]
    > = [
      [general.GeneralSettingsSection, '[data-global-section="general"]'],
      [relays.RelaySettingsSection, '[data-global-section="relays"]'],
      [media.MediaServerSection, '[data-global-section="media"]'],
      [zaps.NWCSettingsSection, '[data-global-section="zaps"]'],
      [cache.CacheSettingsSection, '[data-global-section="cache"]'],
      [privacy.PrivacySettingsSection, '[data-global-section="privacy"]'],
    ];
    for (const [Ctor, selector] of defs) {
      const wrap = host.querySelector(selector) as HTMLElement | null;
      if (!wrap) continue;
      const section = new Ctor();
      await Promise.resolve(section.mount(wrap));
      if (this.host !== host) {
        section.unmount();
        return;
      }
      this.mounted.push(section);
    }
    // KeySigner: takes its client via constructor (classic KeySignerView
    // shape), so it mounts outside the generic no-arg defs loop.
    const keySignerWrap = host.querySelector(
      '[data-global-section="key-signer"]'
    ) as HTMLElement | null;
    if (keySignerWrap) {
      const section = new keySigner.KeySignerSection(
        KeySignerClient.getInstance()
      );
      await Promise.resolve(section.mount(keySignerWrap));
      if (this.host !== host) {
        section.unmount();
        return;
      }
      this.mounted.push(section);
    }
  }

  destroy(): void {
    for (const section of this.mounted) section.unmount();
    this.mounted = [];
    if (this.host) this.host.innerHTML = '';
    this.host = null;
  }
}
