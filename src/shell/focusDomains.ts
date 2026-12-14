/**
 * Focus domains (v2) — the config-driven registry of the FS primary
 * objects (docs/todos/v2-focus-ui.md, "Primär"). The shell/stage knows no
 * domain-ifs: every domain is a typed entry in this registry; surfaces are
 * created lazily by the stage when a circle takes the focus.
 *
 * PoC status: only "Social Media" has a real surface (the full Timeline).
 * All other entries render as circles but have no surface yet — they stay
 * placeholders until their views get wired (one entry at a time).
 *
 * Note: "Live Streams" lives behind the AddonLoader; its surface will go
 * through the addon runtime (not a direct view import) when it is wired.
 */

import { _ } from '../i18n';
import { delegateToFocusUi } from '../helpers/focusUiNavigation';
import type { FocusDetailVariant, FocusUrlState } from './focusUrlState';
import { articlesSurface } from './focusArticlesSurface';
import { socialSurface } from './focusSocialSurface';
import { messagesSurface } from './focusMessagesSurface';
import { bookmarksSurface } from './focusBookmarksSurface';
import { followsSurface } from './focusFollowsSurface';
import { marketplaceSurface } from './focusMarketplaceSurface';
import { focusLiveStreamsSurface } from './focusLiveStreamsSurface';
import { focusTabbedObjectSurface } from './focusTabbedObjectSurface';
import { focusAddonObjectSurface } from './focusAddonObjectSurface';
import { focusSearchSurface } from './focusSearchSurface';
import { focusRecipesSurface } from './focusRecipesSurface';
import { mediaSurface } from './focusMediaSurface';
import { mutesSurface } from './focusMutesSurface';
import { aboutSurface } from './focusAboutSurface';
import { whatsNewSurface } from './focusWhatsNewSurface';
import { profileSurface } from './focusProfileSurface';
import { tribesSurface } from './focusTribesSurface';
import { notificationsSurface } from './focusNotificationsSurface';
import {
  articlesSettings,
  bookmarksSettings,
  followsSettings,
  marketplaceSettings,
  mutesSettings,
  notificationsSettings,
  profileSettings,
  socialSettings,
  tribesSettings,
} from './focusSettings';

/**
 * Structural contract for the view behind a surface. Kept structural on
 * purpose — the shell must not import concrete view classes.
 */
export interface FocusDomainSurfaceView {
  pause?(): void;
  resume?(): void;
  destroy?(): void;
  /**
   * Focus navigation seam: render a view type inside this surface's
   * column (note/article details). Return false for types the surface
   * does not own — the stage then routes them to the domain that owns
   * the type (cross-object switch) or, if none, to the classic
   * navigation.
   */
  handleFocusNav?(viewType: string, param?: string): boolean;
  /**
   * Open the surface's detail for a seam param, resolving once the
   * detail element is mounted (FocusListDetailSurface provides it). The
   * stage awaits this on cross-object handoffs so the morph lands on
   * the final content instead of an intermediate list. Param-less calls
   * route to the surface's secondary detail when one is configured.
   */
  openDetail?(param?: string, variant?: FocusDetailVariant): Promise<void>;
  /**
   * Return to the surface's root list state: destroy any in-column
   * detail and re-attach the list. Called when the surface is detached
   * from the focus column (close), so reopening always starts at the
   * list — never in a stale detail.
   */
  reset?(): void;
  /**
   * Pull-to-refresh (v2, Android): re-run the surface's data fetch — the
   * v1 re-navigate equivalent (fresh fetch, content rebuilt at top).
   * Optional: surfaces without refetchable content omit it; the stage
   * attaches the gesture only on defs that set pullToRefresh.
   */
  refresh?(): Promise<void> | void;
  /**
   * Per-object settings override for the ED-b (gear action): while this
   * surface shows its secondary detail, it can swap the domain's default
   * settings panel for a detail-specific one (e.g. the scheduled posts
   * list while the composer is open). Resolve null → the stage uses
   * def.createSettings().
   */
  getSettingsForCurrentState?(): Promise<FocusSettingsView | null>;
  /**
   * Leave the in-column detail and return to the surface's list (the
   * object's back action button — only shown while a detail is open).
   */
  back?(): void;
  /**
   * Optional back-veto: return false to defer the back (e.g. the
   * composer asks "Save as draft?" and re-triggers back afterwards).
   */
  confirmBack?(): boolean;
  /**
   * True while a DERIVED detail state replaces the list (the composer
   * secondary or a URL-variant detail like the notes timeline). The
   * stage's objectBack consults it: a derived state whose history chain
   * was destroyed (deep link / direct URL entry) unwinds deterministically
   * into the object's list instead of following the stale stack.
   */
  isDerivedDetailOpen?(): boolean;
  /**
   * Close-intent veto — same dialog as confirmBack, but the completion
   * is the CALLER's leave action (stage close / object switch), which
   * the view invokes once the decision is made. The view's default
   * onClose models the Back intent (list within the object), which is
   * the wrong landing for a close/switch.
   */
  confirmClose?(onDecided: () => void): boolean;
  /**
   * Sync the browser URL with the surface's current state (list ↔
   * detail). Called by the stage when a surface (re)mounts, so a
   * preserved detail keeps its own route.
   */
  syncUrl?(): void;
  /**
   * History-restore: bring the surface back to the state a parsed URL
   * describes (back/forward/deep-link). The URL is already correct —
   * implementations must not push another history step (pushUrl's
   * same-path guard makes the surface's own sync calls no-ops).
   */
  restoreState?(state: FocusUrlState): Promise<void> | void;
  /**
   * True while a detail (primary or secondary) replaces the surface's
   * list. The stage's phone header variant reads it synchronously (the
   * timeline header rides only the list state; details carry the
   * generic header).
   */
  isDetailOpen?(): boolean;
  /**
   * An element the surface's current detail wants mounted in the
   * fv-header's sidebar-edge cluster (phone), beside the settings gear
   * — e.g. the composer's tab selector pill. The stage MOVES the
   * element out of the detail's DOM (portal) and restores it to its
   * original spot on header teardown. Null = no reservation: the
   * cluster stays gear-only.
   */
  headerLead?(): HTMLElement | null;
  /**
   * Selector of a manager-rendered control that RIDES the fv-header's
   * `__action` cell portaled — e.g. the list header's "+ New" dropdown
   * (bookmarks, tribes). Unlike `headerLead()` (read once at header
   * mount), the stage keeps a MutationObserver on the surface host and
   * syncs the CURRENT match: async first render, manager re-renders
   * and cached re-attaches all portal the live element (a superseded
   * portaled copy is dropped). Null/omitted = no lead sync.
   */
  headerLeadSelector?: string;
}

/** A mounted domain surface, ready to attach into the focus column. */
export interface FocusDomainSurface {
  /**
   * Mount the surface's content into the stage's column slot
   * (.focus-content__content). The slot is the domain's content root —
   * surfaces own their content, the stage owns the slot.
   */
  attach(slot: HTMLElement): void;
  /** Detach the surface's content from the slot (content stays cached). */
  detach(): void;
  /** Optional view handle for pause/resume/destroy lifecycle. */
  view?: FocusDomainSurfaceView;
  /**
   * The surface's scope is the visit itself (on-demand addon objects):
   * leaving the object destroys the view and evicts the cached surface —
   * the addon runtime unloads (view.destroy → deactivateOnDemand).
   * Non-ephemeral surfaces pause + reset and stay cached.
   */
  ephemeral?: boolean;
}

/**
 * Per-object settings panel for the ED-b bottom drawer (the gear action
 * button). Panels compose their OWN small setting list from the SAME
 * storage helpers the classic settings use — identical storage keys,
 * identical TypedEventBus events — so both UIs share one state. The v1
 * sections are monoliths (theme/language/layout mixed with feed toggles)
 * and are deliberately NOT mounted here: a panel carries only what its
 * object needs. The classic UI settings dissolve step by step as objects
 * gain panels.
 */
export interface FocusSettingsView {
  mount(el: HTMLElement): void;
  destroy(): void;
}

/**
 * The ED-b bottom drawer API the stage needs for object settings.
 * Implemented by the shell's EdgeDrawer via structural typing — the
 * stage never imports the shell.
 */
export interface FocusSettingsDrawer {
  panel: HTMLElement;
  open(): void;
  close(): void;
  /** Callback fired on every transition to closed (tab, drag, program). */
  setOnClosed(cb: (() => void) | null): void;
  /**
   * Callback fired on every transition to OPEN (tab click/drag) — the
   * stage mounts the Hidden Features panel when the tab opens the drawer
   * on the start view without a per-object settings panel; in a focused
   * view the panel stays empty (future: system logs + diag-log export).
   */
  setOnOpened(cb: (() => void) | null): void;
  /**
   * Re-sync the closed tab's label — hidden-object membership changed
   * (hide flight landed / unhide swarm) and the label advertises the
   * parked chips. Also refreshes a tooltip visible right now.
   */
  syncTabLabel(): void;
}

export interface FocusDomainDef {
  /** Stable id, also carried as data-domain-id on the FS object. */
  id: string;
  /** Translated label shown in the circle — a getter: this module
   * loads before the i18n catalog is applied, an eager string would
   * freeze in English. */
  label: string;
  /**
   * Sprite symbol id (public/icons.svg) shown as the circle's icon. Same
   * sprite the classic navigation uses.
   */
  icon?: string;
  /**
   * URL the browser shows while this domain holds the focus ('' = home
   * grid). Social uses the new /timeline; the other domains keep their
   * classic URLs once their surfaces are wired.
   */
  route?: string;
  /**
   * View types this domain's surface can render in the focus navigation
   * seam. Cross-object routing: when the ACTIVE surface declines a view
   * type, the stage switches the focus to the domain that owns it (e.g.
   * a quoted-article click in the timeline morphs to the Articles
   * object). Declared on the def — surfaces are created lazily, so
   * ownership cannot be queried off an instance.
   */
  viewTypes?: string[];
  /**
   * Pull-to-refresh opt-in (Android): the object's content comes from
   * the relays and can gain new entries — the FV column gets the v1
   * pull-down gesture. Static/local objects (tools, editors, computed
   * views) stay without it.
   */
  pullToRefresh?: boolean;
  /**
   * Create the domain surface for the focus column. Async so heavy views
   * are dynamically imported (code-split) only when first focused.
   */
  createSurface?: () => Promise<FocusDomainSurface>;
  /**
   * Per-object settings panel (ED-b bottom drawer, gear action button).
   * Presence = the object shows the settings action at all. Sync — the
   * panels are lightweight (Switch/NnDropdown compositions), unlike the
   * surfaces.
   */
  createSettings?: () => FocusSettingsView;
  /**
   * Primary object action (Write Note / Write Article): shown as a row
   * in the FV side panel (the phone header row is retired — the action
   * belongs to the object, so it rides the object's panel). Routed
   * through the focus navigation seam.
   */
  primaryAction?: { label: string; run: () => void };
  /**
   * This domain's list state rides the dedicated timeline header
   * (.fv-header-timeline — tools row + object chrome); every other FV —
   * including this domain's own details (SNV, composer) — carries the
   * generic one-line header (.fv-header: gear + close).
   */
  timelineHeader?: boolean;
  /**
   * Addon-backed domain: the object is provided by an AddonLoader addon.
   * Marked now, rendered differently later (docs/todos/v2-focus-ui.md).
   */
  addon?: boolean;
  // NOTE: object dependencies (requires/locked) live ONLY in
  // shell/focusDependencyGraph.ts — the single source of truth
  // (docs/todos/dependency-graph.md). Do not re-declare edges here.
}

/** FS primary domains in display order. `(a)` = addon-backed domain. */
export const FOCUS_DOMAINS: readonly FocusDomainDef[] = [
  {
    id: 'social',
    pullToRefresh: true,
    get label() {
      return _('Social Media');
    },
    icon: 'icon-home',
    route: '/timeline',
    timelineHeader: true,
    // 'note-reply' = the reply composer as the note detail's variant —
    // this object is the fallback owner when no surface is active (the
    // active surface answers first via the stage's seam dispatch).
    viewTypes: ['single-note', 'new-note', 'note-reply'],
    createSurface: socialSurface,
    createSettings: socialSettings,
    primaryAction: {
      get label() {
        return _('Write Note');
      },
      run: () => {
        delegateToFocusUi('new-note');
      },
    },
  },
  {
    id: 'profile',
    pullToRefresh: true,
    get label() {
      return _('Profile');
    },
    icon: 'icon-profile',
    route: '/profile',
    viewTypes: ['profile', 'profile-edit'],
    createSurface: profileSurface,
    createSettings: profileSettings,
    // list = own profile (circle click), detail = foreign profile (seam
    // 'profile'), secondary = the flat profile editor (/profile/edit).
  },
  {
    id: 'articles',
    pullToRefresh: true,
    get label() {
      return _('Articles');
    },
    icon: 'icon-articles',
    route: '/articles',
    viewTypes: ['article', 'write-article'],
    createSurface: articlesSurface,
    createSettings: articlesSettings,
    primaryAction: {
      get label() {
        return _('Write Article');
      },
      run: () => {
        delegateToFocusUi('write-article');
      },
    },
  },
  {
    id: 'media',
    pullToRefresh: true,
    get label() {
      return _('Media');
    },
    icon: 'icon-video',
    route: '/media',
    viewTypes: ['write-video'],
    createSurface: mediaSurface,
    primaryAction: {
      get label() {
        return _('Post Media');
      },
      run: () => delegateToFocusUi('write-video'),
    },
  },
  {
    id: 'live-streams',
    pullToRefresh: true,
    get label() {
      return _('Live Streams');
    },
    icon: 'icon-play',
    addon: true,
    route: '/live-streams',
    viewTypes: ['live-stream-detail'],
    // On-demand addon object (ephemeral surface): entering the object
    // loads the addon, leaving it unloads again — unless the sidebar
    // widget is on or a background stream stays pinned (always-on
    // reasons, see live-streams/index.ts isLiveStreamsAutoLoaded).
    // list = the addon view (switches + live feed), detail = a stream
    // (/live-streams/stream/:naddr, inline player + background pin).
    createSurface: focusLiveStreamsSurface,
  },
  {
    id: 'marketplace',
    pullToRefresh: true,
    get label() {
      return _('Marketplace');
    },
    icon: 'icon-shopping-bag',
    addon: true,
    route: '/marketplace',
    viewTypes: ['listing', 'write-listing', 'edit-listing'],
    createSurface: marketplaceSurface,
    createSettings: marketplaceSettings,
    primaryAction: {
      get label() {
        return _('Post Listing');
      },
      run: () => delegateToFocusUi('write-listing'),
    },
    // Settings (gear): profile-carousel and timeline-injection toggles
    // plus injection frequency, from the classic addon page.
    // list = the listing feed, detail = a listing (/listing/:naddr),
    // secondary = the listing composer (/marketplace/post).
  },
  {
    id: 'recipes',
    pullToRefresh: true,
    get label() {
      return _('Recipes');
    },
    icon: 'icon-book-open',
    route: '/recipes',
    // The v1 scc recipes tab as its own object; card clicks go to
    // /article/:naddr (the stage morphs to the Articles object).
    createSurface: focusRecipesSurface,
  },
  {
    id: 'notifications',
    pullToRefresh: true,
    get label() {
      return _('Notifications');
    },
    icon: 'icon-notifications',
    route: '/notifications',
    createSurface: notificationsSurface,
    createSettings: notificationsSettings,
  },
  {
    id: 'messages',
    pullToRefresh: true,
    get label() {
      return _('Messages');
    },
    icon: 'icon-email',
    route: '/messages',
    viewTypes: ['messages', 'new-message'],
    createSurface: messagesSurface,
  },
  {
    id: 'follows',
    pullToRefresh: true,
    get label() {
      return _('Follows');
    },
    icon: 'icon-follows',
    route: '/lists/follows',
    viewTypes: [],
    createSurface: followsSurface,
    createSettings: followsSettings,
    // Always-on, extended features merged in. Settings (gear): the
    // private-lists toggle from the classic Settings → Privacy section.
  },
  {
    id: 'muted',
    pullToRefresh: true,
    get label() {
      return _('Muted');
    },
    icon: 'icon-mute',
    route: '/lists/muted',
    createSurface: mutesSurface,
    createSettings: mutesSettings,
  },
  {
    id: 'bookmarks',
    pullToRefresh: true,
    get label() {
      return _('Bookmarks');
    },
    icon: 'icon-bookmark',
    route: '/lists/bookmarks',
    createSurface: bookmarksSurface,
    createSettings: bookmarksSettings,
  },
  {
    id: 'tribes',
    pullToRefresh: true,
    get label() {
      return _('Tribes');
    },
    icon: 'icon-tribe',
    route: '/lists/tribes',
    viewTypes: ['tribes'],
    createSurface: tribesSurface,
    createSettings: tribesSettings,
    // Every manager change emits tribe:updated; the TV tab row rebuilds
    // on it (TimelineView), the TV "Edit tribes" link routes here via
    // the 'tribes' view type (focus navigation seam).
  },
  {
    id: 'faces',
    get label() {
      return _('Faces');
    },
    icon: 'icon-eye-open',
    addon: true,
    route: '/faces',
    // Profile-recognition addon as an object (Group-Chats pattern): hide
    // is the only switch, the settings live in the view. On-demand —
    // entering loads the runtime, leaving releases it (ephemeral).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { ProfileRecognitionAddonView } = await import(
          '../addons/profile-recognition/ProfileRecognitionAddonView'
        );
        return new ProfileRecognitionAddonView();
      },
    }),
  },
  {
    id: 'search',
    get label() {
      return _('Search');
    },
    icon: 'icon-search',
    route: '/search',
    // The Search object (v2): its own circle. Result clicks navigate via
    // the Router (shared detail routes) — the stage morphs to the owning
    // object (SNV in Social, DMV in Messages).
    createSurface: focusSearchSurface,
  },
  {
    id: 'custom-emojis',
    pullToRefresh: true,
    get label() {
      return _('Custom Emojis');
    },
    icon: 'icon-emoji',
    addon: true,
    route: '/custom-emojis',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { CustomEmojisView } = await import(
          '../addons/custom-emojis/CustomEmojisView'
        );
        return new CustomEmojisView();
      },
    }),
  },
  {
    id: 'follow-packs',
    pullToRefresh: true,
    get label() {
      return _('Follow Packs');
    },
    icon: 'icon-tribes-circles',
    addon: true,
    route: '/follow-packs',
    viewTypes: ['follow-pack', 'follow-pack-notes', 'follow-pack-edit'],
    // The create affordance = the fv-header quill (composer pattern —
    // like Write Note / Write Article): the pack composer rides the
    // secondary detail seam at /follow-packs/new (own URL, quill hidden
    // while composing), the in-grid button is dropped (v2).
    primaryAction: {
      get label() {
        return _('Create New Follow Pack');
      },
      run: () => {
        delegateToFocusUi('follow-pack-create');
      },
    },
    createSurface: async () => {
      const { FocusListDetailSurface } = await import(
        './focusListDetailSurface'
      );
      const { FollowPacksView } = await import(
        '../addons/follow-packs/FollowPacksView'
      );
      const { encodeNaddr } = await import('../services/NostrToolsAdapter');
      // The list instance doubles as the composer host — createDetail
      // renders the manager's create form into its own detail element
      // (the list is awaited before a secondary opens, so the view
      // exists here — same guarantee the articles composer rides).
      let listView: InstanceType<typeof FollowPacksView> | null = null;
      const surface = new FocusListDetailSurface({
        navViewType: 'follow-pack',
        listRoute: '/follow-packs',
        detailRoute: (naddr, variant) =>
          `/follow-pack/${naddr}${variant?.notes ? '/notes' : ''}`,
        // The pack-notes timeline ("See Notes") replaces the pack detail
        // as the notes variant — the /notes suffix on the detail URL.
        notesNavViewType: 'follow-pack-notes',
        createList: async () => {
          listView = new FollowPacksView({
            // Pack card click → routed detail (fv-header back + scroll-top,
            // URL follows /follow-pack/:naddr). Same seam as the articles
            // surface's onOpenArticle.
            onOpenDetail: pack =>
              void surface.openDetail(
                encodeNaddr({
                  kind: 39089,
                  pubkey: pack.authorPubkey,
                  identifier: pack.id,
                })
              ),
            // The quill owns the create affordance in v2.
            hideCreateButton: true,
          });
          return listView;
        },
        createDetail: async (naddr, variant) => {
          if (variant?.notes) {
            if (!listView) throw new Error('follow-packs list not mounted');
            return listView.createPackDetailView('notes', naddr, () =>
              surface.back()
            );
          }
          const { FollowPackDetailView } = await import(
            '../components/views/FollowPackDetailView'
          );
          return new FollowPackDetailView(naddr);
        },
        // The pack composer (secondary detail — the article editor's
        // pattern): Cancel → back to the list, publish → the new pack's
        // routed detail replaces the composer. The SAME composer answers
        // the edit flow (Edit List → /follow-pack/:naddr/edit, the
        // marketplace edit-listing pattern): a successful update hands
        // the edited pack over — the routed detail replaces the composer.
        secondary: {
          navViewType: ['follow-pack-create', 'follow-pack-edit'],
          route: '/follow-packs/new',
          paramRoute: naddr => `/follow-pack/${naddr}/edit`,
          createDetail: async param => {
            if (!listView) throw new Error('follow-packs list not mounted');
            if (param) {
              return listView.createPackDetailView('edit', param, pack => {
                if (pack) {
                  void surface.openDetail(
                    encodeNaddr({
                      kind: 39089,
                      pubkey: pack.authorPubkey,
                      identifier: pack.id,
                    })
                  );
                } else {
                  surface.back();
                }
              });
            }
            return listView.createDetailView(pack => {
              if (pack) {
                void surface.openDetail(
                  encodeNaddr({
                    kind: 39089,
                    pubkey: pack.authorPubkey,
                    identifier: pack.id,
                  })
                );
              } else {
                surface.back();
              }
            });
          },
        },
      });
      return surface.asSurface();
    },
  },
  {
    id: 'follower-notification',
    pullToRefresh: true,
    get label() {
      return _('Follower Alerts');
    },
    icon: 'icon-bell',
    addon: true,
    route: '/follower-alerts',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface) — unless the
    // notification system is user-enabled (always-on reason, guarded in
    // the view's destroy).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { FollowerNotificationAddonView } = await import(
          '../addons/follower-notification/FollowerNotificationAddonView'
        );
        return new FollowerNotificationAddonView();
      },
    }),
  },
  {
    id: 'calendar',
    get label() {
      return _('Calendar');
    },
    icon: 'icon-calendar',
    addon: true,
    route: '/calendar',
    // Tabbed object: detail = the booking tab deep link
    // (/calendar/booking); personal is the default tab (bare route).
    createSurface: focusTabbedObjectSurface({
      create: async initialTab => {
        const { CalendarAddonView } = await import(
          '../addons/calendar/CalendarAddonView'
        );
        return new CalendarAddonView(initialTab ?? undefined);
      },
      tabFromState: state =>
        state.kind === 'detail' && state.param === 'booking' ? 'booking' : null,
      defaultTab: 'personal',
      tabUrl: tab => (tab === 'booking' ? '/calendar/booking' : '/calendar'),
    }),
  },
  {
    id: 'note-taking',
    get label() {
      return _('Note taking');
    },
    icon: 'icon-edit',
    addon: true,
    route: '/note-taking',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface) — unless a note's
    // reminder still lies in the future (always-on reason, guarded in
    // the view's destroy).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { NoteTakingAddonView } = await import(
          '../addons/note-taking/NoteTakingAddonView'
        );
        return new NoteTakingAddonView();
      },
    }),
  },
  {
    id: 'scheduled-posts',
    get label() {
      return _('Scheduled Posts');
    },
    icon: 'icon-clock',
    addon: true,
    route: '/scheduled-posts',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { ScheduledPostsAddonView } = await import(
          '../addons/scheduled-posts/ScheduledPostsAddonView'
        );
        return new ScheduledPostsAddonView();
      },
    }),
  },
  {
    id: 'badges',
    pullToRefresh: true,
    get label() {
      return _('Badges');
    },
    icon: 'icon-badge',
    addon: true,
    route: '/badges',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface) — unless the addon is
    // user-enabled (always-on reason, guarded in the view's destroy).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { BadgesView } = await import('../addons/badges/BadgesView');
        return new BadgesView();
      },
    }),
  },
  {
    id: 'analytics',
    pullToRefresh: true,
    get label() {
      return _('Analytics');
    },
    icon: 'icon-trending-up',
    addon: true,
    route: '/analytics',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface; the collector and
    // its event subscriptions release with the view's destroy).
    createSurface: focusTabbedObjectSurface({
      ephemeral: true,
      create: async initialTab => {
        const { AnalyticsAddonView } = await import(
          '../addons/analytics/AnalyticsAddonView'
        );
        return new AnalyticsAddonView(initialTab ?? undefined);
      },
      tabFromState: state =>
        state.kind === 'detail' &&
        (state.param === 'top-posts' || state.param === 'diagrams')
          ? state.param
          : null,
      defaultTab: 'overview',
      tabUrl: tab => (tab ? `/analytics/${tab}` : '/analytics'),
    }),
  },
  {
    id: 'feedback-board',
    pullToRefresh: true,
    get label() {
      return _('Feedback Board');
    },
    icon: 'icon-grid-dots',
    addon: true,
    route: '/feedback-board',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface) — unless the addon is
    // user-enabled (always-on reason, guarded in the view's destroy).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { FeedbackBoardAddonView } = await import(
          '../addons/feedback-board/FeedbackBoardView'
        );
        return new FeedbackBoardAddonView();
      },
      // '/feedback-board/:naddr' opens the ticket modal
      // (deep link — the view ignores invalid/non-board naddrs).
      restore: (handle, state) => {
        if (state.kind === 'detail' && state.param) {
          void (
            handle as unknown as {
              openDeepLink(naddr: string): Promise<void>;
            }
          ).openDeepLink(state.param);
        }
      },
    }),
  },
  {
    id: 'hashtag-subscriptions',
    pullToRefresh: true,
    get label() {
      return _('Hashtag Alerts');
    },
    icon: 'icon-tag',
    addon: true,
    route: '/hashtag-alerts',
    createSurface: focusAddonObjectSurface({
      load: async () => {
        const { HashtagSubscriptionsAddonView } = await import(
          '../addons/hashtag-subscriptions/HashtagSubscriptionsAddonView'
        );
        return new HashtagSubscriptionsAddonView();
      },
    }),
  },
  {
    id: 'bulk-delete',
    get label() {
      return _('Bulk Delete');
    },
    icon: 'icon-trash',
    addon: true,
    route: '/bulk-delete',
    // On-demand addon object — the definition case: load while the user
    // works with it, unload when they leave (ephemeral surface).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { BulkDeleteView } = await import(
          '../addons/bulk-delete/BulkDeleteView'
        );
        return new BulkDeleteView();
      },
    }),
  },
  {
    id: 'majlis',
    get label() {
      return _('Nostr Majlis');
    },
    icon: 'icon-globe',
    addon: true,
    route: '/nostr-majlis',
    // On-demand addon object (ephemeral surface): entering the object
    // loads the addon, leaving it unloads again — unless one of the two
    // majlis widgets is active (always-on reasons, see
    // nostr-majlis/index.ts isNostrMajlisAutoLoaded). Detail = a tab
    // deep link (/nostr-majlis/:tab; salah is the default tab,
    // the bare route).
    createSurface: focusTabbedObjectSurface({
      ephemeral: true,
      create: async initialTab => {
        const { NostrMajlisAddonView } = await import(
          '../addons/nostr-majlis/NostrMajlisAddonView'
        );
        return new NostrMajlisAddonView(initialTab ?? undefined);
      },
      tabFromState: state =>
        state.kind === 'detail' && state.param && state.param !== 'salah'
          ? state.param
          : null,
      defaultTab: 'salah',
      tabUrl: tab => (tab ? `/nostr-majlis/${tab}` : '/nostr-majlis'),
    }),
  },
  {
    id: 'group-chats',
    pullToRefresh: true,
    get label() {
      return _('Group Chats');
    },
    icon: 'icon-message',
    addon: true,
    route: '/group-chats',
    // On-demand addon object: entering the object loads the addon,
    // leaving it unloads again (ephemeral surface) — unless Nostrord or
    // Armada is user-enabled (always-on reasons, guarded in the view's
    // destroy).
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { GroupChatsAddonView } = await import(
          '../addons/group-chats/GroupChatsAddonView'
        );
        return new GroupChatsAddonView();
      },
    }),
  },
  {
    id: 'wallet-balance',
    pullToRefresh: true,
    get label() {
      return _('Wallet Balance');
    },
    icon: 'icon-zap',
    addon: true,
    route: '/wallet-balance',
    createSurface: focusAddonObjectSurface({
      load: async () => {
        const { WalletBalanceAddonView } = await import(
          '../addons/wallet-balance/WalletBalanceAddonView'
        );
        return new WalletBalanceAddonView();
      },
    }),
  },
  {
    id: 'btc-price',
    pullToRefresh: true,
    get label() {
      return _('BTC Price');
    },
    icon: 'icon-trending-up',
    addon: true,
    route: '/btc-price',
    // NOT ephemeral (like wallet-balance): the object provides the FV
    // side-stack widget — leaving the object must not unload the runtime
    // the widget lives in.
    createSurface: focusAddonObjectSurface({
      load: async () => {
        const { BtcPriceAddonView } = await import(
          '../addons/btc-price/BtcPriceAddonView'
        );
        return new BtcPriceAddonView();
      },
    }),
  },
  {
    id: 'trending',
    pullToRefresh: true,
    get label() {
      return _('Trending');
    },
    icon: 'icon-bar-chart',
    addon: true,
    route: '/trending',
    // NOT ephemeral: the object provides the FV side-stack widget (slot
    // 'trending', last position) — leaving the object must not unload
    // the runtime the widget lives in (btc-price pattern).
    createSurface: focusAddonObjectSurface({
      load: async () => {
        const { TrendingAddonView } = await import(
          '../addons/trending/TrendingAddonView'
        );
        return new TrendingAddonView();
      },
    }),
  },
  {
    id: 'word-filter',
    get label() {
      return _('Word Filter');
    },
    icon: 'icon-eye-closed',
    addon: true,
    // Classic slug (no hyphen) — keep the v1 URL canonical. On-demand
    // addon object: ON while the object is open, OFF after leaving —
    // unless words are configured (always-on, see isWordFilterAutoLoaded).
    route: '/wordfilter',
    createSurface: focusAddonObjectSurface({
      ephemeral: true,
      load: async () => {
        const { WordFilterAddonView } = await import(
          '../addons/content-word-filter/WordFilterAddonView'
        );
        return new WordFilterAddonView();
      },
    }),
  },
  {
    id: 'whats-new',
    get label() {
      return _("What's New");
    },
    icon: 'icon-sparkles',
    route: '/whats-new',
    // The classic WhatsNewView as its own object (before the About
    // circle, which closes the row): release highlight + notes of the
    // current version — the sidebar widget it linked from is classic
    // chrome. Static page: no seam views, no settings, no edges.
    viewTypes: ['whats-new'],
    createSurface: whatsNewSurface,
  },
  {
    id: 'about',
    get label() {
      return _('About');
    },
    // § — the About object carries the legal information every
    // installation must show (it is LOCKED, see focusDependencyGraph).
    icon: 'icon-legal',
    route: '/about',
    // The ownerless classic AboutView as its own object (the LAST
    // circle): the classic layer is display:none under the shell, so the
    // v1 Router route can never render it visibly — the shell hosts the
    // static page itself. No seam views, no settings, no edges.
    viewTypes: ['about'],
    createSurface: aboutSurface,
  },
];
