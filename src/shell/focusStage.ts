/**
 * Focus Stage (v2) — builds the FS grid of primary domain circles inside
 * #focus-stage and owns the unified morph logic: clicking a circle grows
 * it into the center column (one 646px column: the old 600px surface
 * grew by the retired actions rail's gap + 30px), the other
 * circles shift aside, the
 * domain surface mounts BEFORE the morph — document flow: the column
 * height is its content height, so the FLIP animates to the laid-out
 * final geometry. The close control reverses the morph and restores the
 * grid.
 *
 * Morph technique: FLIP on the real elements via the Web Animations API.
 * The grid switches to `1fr calc(600px + $gap + 30px) 1fr` and every object animates from its * previous geometry to the new one — top-left-anchored translate for the
 * position delta, px-animated width/height for size changes (no scale, so
 * the 2px border stays 2px; animated height is capped at the viewport
 * bottom — the beyond-fold rest snaps invisibly after the animation), and
 * border-radius 50% → column radius only on the active object.
 * `prefers-reduced-motion` skips the animation.
 *
 * Only one domain can be focused at a time (PoC). Surfaces are cached per
 * domain: closing pauses the view, reopening re-mounts and resumes it.
 */

import { _ } from '../i18n';
import { Tooltip } from '../components/ui/Tooltip';
import { AuthService } from '../services/AuthService';
import {
  SoundEventsService,
  type SoundThemeId,
} from '../services/SoundEventsService';
import { NWCService } from '../services/NWCService';
import type { ListOpenPayload } from '../core/events';
import { GlobalSettingsPanel } from './focusSettings';
import { diagLog } from '../services/DiagnosticLogger';
import { PlatformService } from '../services/PlatformService';
import { ToastService } from '../services/ToastService';
import { Router } from '../services/Router';
import { NavigationDispatcher } from '../services/NavigationDispatcher';
import { AddonLoader, type AddonRuntime } from '../addons/AddonLoader';
import { TypedEventBus } from '../core/TypedEventBus';
import {
  isLiveStreamsSidebarWidget,
  hasLiveStreamsBackgroundPin,
  isLiveStreamsEnabled,
} from '../addons/live-streams/index';
import { getNostrMajlisSettings } from '../addons/nostr-majlis/index';
import {
  isBtcPriceEnabled,
  isBtcPriceSidebarWidget,
} from '../addons/btc-price/index';
import {
  isTrendingEnabled,
  isTrendingSidebarWidget,
} from '../addons/trending/index';
import { isWhatsNewDismissed, setWhatsNewDismissed } from '../helpers/whatsNew';
import { WhatsNewSidebarWidget } from './WhatsNewSidebarWidget';
import { WebUpdateBannerWidget } from './WebUpdateBannerWidget';
import {
  parseFocusUrl,
  parseDetachedUrl,
  type DetachedUrlState,
  type FocusUrlState,
} from './focusUrlState';
import { isSelfNav, pushFocusUrl } from './focusHistorySync';
import { closeAllPopups } from '../helpers/popupExclusion';
import { setFocusUiAuthHost } from '../helpers/focusUiAuthHost';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';
import { WebUpdateCheck } from '../services/WebUpdateCheck';
import { NotificationsBadgeManager } from '../components/badges/NotificationsBadgeManager';
import { DMBadgeManager } from '../components/badges/DMBadgeManager';
import { FeedbackBadgeManager } from '../components/badges/FeedbackBadgeManager';
import { HamburgerBadgeManager } from '../components/badges/HamburgerBadgeManager';
import { ListsCountManager } from '../components/badges/ListsCountManager';
import {
  FOCUS_DOMAINS,
  type FocusDomainDef,
  type FocusDomainSurface,
  type FocusSettingsDrawer,
  type FocusSettingsView,
} from './focusDomains';
import {
  loadHiddenObjectIds,
  hideObject,
  saveHiddenObjectIds,
} from './hiddenObjectsStore';
import { attachTouchArming } from './touchArming';
import {
  flyCirclesToEdb,
  flyChipsToGrid,
  flyHideToEdb,
} from './focusHideFlight';
import { NnDropdown } from '../components/ui/NnDropdown';
import {
  FOCUS_OBJECT_SETS,
  applyObjectSet,
  deleteCustomObjectSet,
  hiddenIdsForSet,
  loadCustomObjectSets,
  matchingObjectSetId,
  renameCustomObjectSet,
  saveCustomObjectSet,
} from './focusObjectSets';
import { canHideObject, hideBlockReason } from './focusDependencyGraph';
import { FV_HEADER_ROW_CLASS } from './fvHeader';
import { reportDependencyError } from './dependencyError';
import {
  DETACHED_DETAILS,
  DETACHED_ROUTES,
  type DetachedDetailComponent,
} from './detachedDetails';
import { HiddenFeaturesPanel } from './hiddenFeaturesPanel';
import { FocusLogPanel } from './focusLogPanel';
import {
  WIDGET_IDS,
  WIDGETS_BY_DOMAIN,
  reconcileWidgetHosts,
  widgetAllowed,
  type FocusWidgetLike,
  type WidgetGateDeps,
} from './focusWidgetReconcile';
import { PullToRefresh } from '../components/ui/PullToRefresh';
import {
  applyDomainShutdown,
  applyFocusMachinery,
  isFocusMachineryActive,
  migrateV1AddonsToHiddenStore,
  reapplyFocusMachinery,
  reconcileDomainShutdown,
} from './domainShutdown';

/** URL of the home grid (no domain focused). */
const HOME_ROUTE = '/';

/** Auth/onboarding routes — stage-hosted auth card states (the
 * .focus-stage__auth slot), not domain surfaces. syncFromUrl accepts them
 * as "restored" so it never fights the Router's unauthenticated redirect
 * (a parseFocusUrl miss would otherwise rewrite the URL home mid-login). */
const AUTH_ROUTES = new Set([
  '/login',
  '/welcome',
  '/createnewaccount',
  '/setup',
]);

/** Morph duration/easing — single source for open and close. */
const MORPH_MS = 380;
const MORPH_EASING = 'cubic-bezier(0.4, 0, 0.2, 1)';
/** Column scrolled this far → the scroll-to-top action appears (v1 parity). */
const SCROLL_TOP_THRESHOLD = 100;

/**
 * FV layout mode. Source of truth is CSS: the .focus-stage::after
 * pseudo-element (media-query-driven — the same CSS-as-truth technique as
 * html::after/LayoutService, but with the FV's own boundaries, since the
 *  - phone (<768px): the focused object alone fills the column; the side
 *    stack (a permanent grid child) is turned into the left slide-in
 *    drawer purely by CSS.
 *  - tablet (768px+): the side stack sits beside the focused object
 *    (2 columns) — tablet IS desktop, there is no third tier.
 */
/** Two layouts only: phone (under 768) turns the stack aside into the
 * slide-in drawer via CSS, wide (768+) keeps it as a grid column. */
type FocusStageMode = 'phone' | 'tablet';

/**
 * Widgets mounted into the FV side stacks (v2) — ids, entitlement gate and
 * host reconciliation live in ./focusWidgetReconcile (Inventory Principle,
 * unit-tested; this class only applies the DOM).
 */

/** A view type handed across objects: open this detail in the new column.
 *  param is optional — param-less view types (e.g. the composer) route to
 *  the target surface's secondary detail. */
interface FocusHandoff {
  viewType: string;
  param?: string;
}

/**
 * Unread diodes on the circles (v1 nn-wheel parity): notifications, DMs
 * and unread bookmarks. Same badge classes + SAME badge managers as the
 * classic nav drive them (wired in mount), shown whenever unread exists —
 * always rendered, no hover gating like the move handle.
 */
/**
 * The always-on trio: the three domains the user must see in every
 * object (unread diodes = passive badges, content loads on open — RAM
 * principle). They live in the sidebar's notifiers section — one DOM
 * for every surface; everything else lives on the start view.
 */
const TRIO_DOMAIN_IDS = ['notifications', 'messages', 'bookmarks'] as const;

const DIODES: Record<string, string> = {
  notifications:
    '<span class="diode diode--big" data-focus-diode="notifications"></span>',
  messages:
    '<span class="diode diode--big" data-focus-diode="dm" style="display: none"></span>',
  bookmarks:
    '<span class="diode diode--big" data-focus-diode="bookmarks" data-list-unread="bookmarks"></span>',
  'feedback-board':
    '<span class="diode diode--big" data-focus-diode="feedback-board" style="display: none"></span>',
};

export class FocusStage {
  private root: HTMLElement;
  private grid!: HTMLElement;
  private objects = new Map<string, HTMLElement>();
  private surfaces = new Map<string, FocusDomainSurface>();
  /**
   * Circle order — registry order by default, user-adjustable via drag &
   * drop on the circles' move handles (drop on another circle SWAPS the
   * two positions), persisted per account. Drives the grid DOM order and
   * the side-stack distribution (see reparentSideStacks).
   */
  private order: string[] = [];
  /** SV header row (order reset link) + the link element itself. */
  private svHeader: HTMLElement | null = null;
  private svResetOrderBtn: HTMLElement | null = null;
  /** SV scroll-to-top (rides the sticky header; visible once scrolled). */
  private svScrollTopBtn: HTMLElement | null = null;
  /** Widget hosts mounted in the sidebar's widgets section. */
  private widgetHosts = new Map<
    string,
    { widget: FocusWidgetLike; host: HTMLElement }
  >();
  /** Persisted widget slot order (permutation of WIDGET_IDS). */
  private widgetOrder: string[] = [];
  /** Web-update reload card (core chrome, no addon runtime). */
  private webUpdateWidget: WebUpdateBannerWidget | null = null;
  /** Unread-diode drivers (v1 badge managers over the shell's diodes). */
  private badgeManagers: Array<{
    destroy(): void;
    notifyMachinery(active: boolean): void;
  }> = [];
  /** focus:domain-focused subscription syncing diode ⟺ machinery state. */
  private diodeMachinerySubId: string | null = null;
  /**
   * Hidden object ids (user-hideable circles, docs/todos/hidden-objects.md).
   * Hidden circles are absent from the grid, their code fully unloaded
   * (surfaces destroyed, widgets removed). Fresh ids arrive via the
   * 'focus:objects-hidden-changed' subscription (live grid update).
   */
  private hiddenIds: string[] = [];
  /** focus:objects-hidden-changed subscription (mount → destroy contract). */
  private hiddenSubId: string | null = null;
  /** live-streams:widget-toggle subscription (mount → destroy contract). */
  private widgetToggleSubId: string | null = null;
  /** user:login subscription (mount → destroy contract): drops the auth
   * card once an account is in — the stage returns to its SV/FV state. */
  private loginSubId: string | null = null;
  /** Auth/onboarding slot (mount → destroy contract, see mount()). */
  private authHost: HTMLElement | null = null;
  /** live-streams:background-player subscription (mini player widget). */
  private pinSubId: string | null = null;
  /** nostr-majlis:settings-changed subscription (majlis widgets). */
  private majlisSettingsSubId: string | null = null;
  /** btc-price:widget-toggle subscription (btc price widget). */
  private btcWidgetSubId: string | null = null;
  /** trending:widget-toggle subscription (trending widget). */
  private trendingWidgetSubId: string | null = null;
  /** whats-new:widget-dismiss subscription (X button on the hint widget). */
  private whatsNewDismissSubId: string | null = null;
  /** Core whats-new widget instance (no addon runtime — cached so the
   * reconcile sees a stable object instead of rebind churn). */
  private whatsNewWidget: WhatsNewSidebarWidget | null = null;
  /** wallet-balance:addon-toggle subscription (wallet display widget). */
  private walletSubId: string | null = null;
  private addonRuntimeSubId: string | null = null;
  private surfaceControlsSubId: string | null = null;
  /** Tooltip disposers for the persistent 30px controls (destroy contract). */
  private tooltipDisposers: Array<() => void> = [];
  /** Panel gesture disposers (drag-to-close + outside-click, destroy
   * contract) — one per slide-in sidebar, re-created on remount. */
  private stackDismiss: (() => void) | null = null;
  private settingsPanelGestures: (() => void) | null = null;
  private activeId: string | null = null;
  private morphing = false;
  /** FV mode the stacks were built for (stageMode); re-built on change. */
  private lastStageMode: FocusStageMode = 'phone';
  /** Raw sentinel tier (phone/tablet/desktop) — phone and desktop share
   * the stage's phone mode, so tier flips need their own tracking (the
   * desktop-only header chrome rides them). */
  private lastTier: 'phone' | 'tablet' | 'desktop' = 'phone';
  /** THE single sidebar element — one DOM tree for the FV aside AND
   * the SV panel. Lives in the SV wrapper while unfocused, moves into
   * the focused grid as the FV column; CSS turns it into the phone
   * drawer under 768px (JS toggles .is-open only). */
  private stackAside: HTMLElement | null = null;
  private sidebarOpen = false;
  /** The floating hamburger (phone): toggles the stack drawer; lives on
   * the stage root, OUTSIDE the translated aside (fixed containment). */
  /** The drawer's riding tab (phone): glued to the aside edge, closed it
   * pokes back in at the screen rim, open it sits on the drawer's inner
   * rim — always reachable, opens AND closes the drawer. */
  private drawerHandle: HTMLElement | null = null;
  /** rAF handle of the pending drawer-tab occlusion re-check. */
  private drawerTabOcclusionRaf = 0;
  /** Window listeners of the occlusion re-check — torn down in destroy(). */
  private drawerTabOcclusionTeardown: (() => void) | null = null;
  /** The stack header's gear (active object's settings): opens the ED-b
   * drawer. Re-created per focus; carries the is-active drawer state. */
  private stackSettingsBtn: HTMLElement | null = null;
  /** Phone FV header variants. The timeline header (the EXCEPTION —
   * only the social object's list state): tools row + object chrome,
   * two rows. The generic header (the RULE — every other FV): one line,
   * gear on the sidebar edge + close on the opposite one. Both live in
   * the content column above the surface slot; exactly ONE exists. */
  private timelineHeader: HTMLElement | null = null;
  /** Row 1 of the timeline header: exit + the portaled surface controls. */
  private timelineHeaderTools: HTMLElement | null = null;
  /** Row 2 of the timeline header: the object chrome (gear + feed
   * dropdowns), filled by the variant build in mountContentHeader. */
  private timelineHeaderObjectRow: HTMLElement | null = null;
  /** The generic one-line FV header (gear + close), built in phone mode
   * for every FV that is not the timeline's list state. */
  private fvHeader: HTMLElement | null = null;
  /** The scroll-top's original spot (object root chrome row), recorded
   * when the fv-header re-parents it — the restore contract. */
  private scrollTopGuests: Array<{
    el: HTMLElement;
    parent: HTMLElement;
    next: Element | null;
  }> = [];
  /** fv-header lead guests (e.g. the composer's tab selector riding the
   * sidebar-edge cluster): recorded original DOM spots, restored on
   * header teardown — the same contract as the dropdown guests. */
  private fvHeaderLeadGuests: Array<{
    el: HTMLElement;
    parent: HTMLElement;
    next: Element | null;
  }> = [];
  /** Lead-sync observer (headerLeadSelector surfaces): watches the
   * surface host so the async-built control (e.g. the "+ New" dropdown)
   * portals into the __action cell whenever it appears or re-renders. */
  private fvHeaderLeadMo: MutationObserver | null = null;
  /** Portaled guests with their original DOM spots (restore contract). */
  private timelineHeaderGuests: Array<{
    el: HTMLElement;
    parent: HTMLElement;
    next: Element | null;
  }> = [];
  /** The object-specific dropdown row: the surface's Latest filter + the
   * native tab selector — portaled into the timeline header's dropdowns
   * cell (every breakpoint); the surfaces keep owning their machinery. */
  private dropdownRow: HTMLElement | null = null;
  /** Phone timeline-header cell: watches the cell for layout-driven
   * wrap re-measures (viewport resize, rotation). */
  private dropdownCellRo: ResizeObserver | null = null;
  /** Pending wrap-measure frame (cancelled on teardown). */
  private dropdownWrapRaf = 0;
  private dropdownGuests: Array<{
    el: HTMLElement;
    parent: HTMLElement;
    next: Element | null;
  }> = [];
  private dropdownMo: MutationObserver | null = null;
  /** The SV slide-in wrapper (glass panel + lasche) hosting the single
   * sidebar aside while unfocused; dormant while it plays the FV column. */
  private settingsSidebar: HTMLElement | null = null;
  private settingsOpen = false;
  /** Per-object scroll-to-top action state (button + last scroll source). */
  private scrollTopState = new Map<
    string,
    { btn: HTMLElement; source: HTMLElement | null }
  >();
  /** History sync: back/forward re-derive shell state from the URL. */
  private readonly onRouterHistoryChanged = (): void => {
    if (isSelfNav()) return;
    void this.syncFromUrl(Router.getInstance().getCurrentPath());
  };
  /**
   * Keyboard page scrolling for long views (v1 parity): Space /
   * Shift+Space and PageDown/PageUp scroll the active object's main
   * scroller — the native page-scroll keys don't work because scrolling
   * happens inside an inner container, not on the document.
   */
  private readonly onScrollKeys = (e: KeyboardEvent): void => {
    if (e.code !== 'Space' && e.key !== 'PageDown' && e.key !== 'PageUp') {
      return;
    }
    if (this.isInputFocused()) return;
    if (!this.activeId || this.morphing) return;
    const active = this.objects.get(this.activeId);
    if (!active) return;
    const slot = active.querySelector(
      '[data-focus-slot]'
    ) as HTMLElement | null;
    if (!slot) return;
    const scroller = this.findMainScroller(slot);
    if (!scroller) return;
    e.preventDefault();
    const direction =
      e.key === 'PageUp' || (e.code === 'Space' && e.shiftKey) ? -1 : 1;
    scroller.scrollBy({
      top: direction * window.innerHeight * 0.9,
      behavior: 'smooth',
    });
  };
  /** Input focus guard for the scroll keys (v1 parity). */
  private isInputFocused(): boolean {
    const activeElement = document.activeElement;
    return (
      activeElement instanceof HTMLInputElement ||
      activeElement instanceof HTMLTextAreaElement ||
      (activeElement instanceof HTMLElement && activeElement.isContentEditable)
    );
  }
  /** ED-b bottom drawer (object settings), injected by the shell. */
  private drawer: FocusSettingsDrawer | null = null;
  /** True while the ED-b sits open (any panel) — the hide flight reads it. */
  private drawerOpen = false;
  private settingsView: FocusSettingsView | null = null;
  private settingsDef: FocusDomainDef | null = null;
  private settingsHost: HTMLElement | null = null;
  /** True while the panel came from the surface's secondary detail. */
  private settingsFromSecondary = false;
  /** Hidden Features panel (tab-open ED-b) — mount/destroy contract. */
  private hiddenPanelView: HiddenFeaturesPanel | null = null;
  private hiddenPanelHost: HTMLElement | null = null;
  /** Top-bar object-set selector (destroy contract: NnDropdown portals
   * its menu to <body> — must be torn down with the stage). */
  private setDropdown: NnDropdown | null = null;
  /** The sidebar-side switch (lives in the aside's ui-settings section). */
  private sideSwitchEl: HTMLElement | null = null;
  /** The SV panel's gear (opens the global settings in the ED-b). */
  private svSettingsBtn: HTMLElement | null = null;
  /** The SV global-settings gear (permanent reference — the event-driven
   *  open path marks it active like a real click would). */
  private svSettingsGear: HTMLElement | null = null;
  /** SV hint bubble (move/hide circles how-to) — visible per SV entry
   *  until the user opts out (don't-show-again, per account). */
  private svHintEl: HTMLElement | null = null;
  /** focus:global-settings-open subscription (mount → destroy contract). */
  private globalSettingsOpenSubId: string | null = null;
  /** list:open subscription (ProfileView count clicks — mount → destroy). */
  private listOpenSubId: string | null = null;
  /** Touch armings of the SV circles (long-press reveals move/hide —
   *  pruned on re-creation, torn down in destroy). */
  private circleTouchArmings: Array<ReturnType<typeof attachTouchArming>> = [];
  /** The meta footer (download, version, About) — one element, both
   * surfaces (it never moves: the aside does). */
  private metaEl: DocumentFragment | null = null;
  /** Which side the sidebar occupies — one synced preference (see
   * StorageKeys.FOCUS_UI_STACK_SIDE; first-boot default LEFT on phone,
   * RIGHT on wider tiers). The .is-sidebar-left class on the stage root
   * drives every surface via CSS. */
  private sidebarSide: 'left' | 'right' = 'right';
  /** Flattened system-log panel (tab-open ED-b in a FV) — same contract. */
  private logPanelView: FocusLogPanel | null = null;
  private logPanelHost: HTMLElement | null = null;
  /** Pull-to-refresh gesture on the focused column (Android) — one per
   * open focus, torn down on close and on every object switch. */
  private pullToRefresh: PullToRefresh | null = null;
  /**
   * Detached detail (Phase 5): a hidden owner's detail component rendered
   * directly in the active column — without the owner object. The stashed
   * frame content + back-button state restore on close (syncFromUrl of
   * the detail route, or a new seam nav).
   */
  private detached: {
    component: DetachedDetailComponent;
    activeEl: HTMLElement;
    stash: HTMLElement | null;
    backWasHidden: boolean;
    viewType: string;
    param?: string;
  } | null = null;
  /**
   * Parked detached details (session cache): closing a user-list parks its
   * component instead of destroying it, so reopening the same list (Back
   * from a row's profile, or another count click) restores it INSTANTLY —
   * no re-sweep of the follow graph. Park eviction destroys the oldest
   * component beyond the cap. Torn down with the stage (destroy contract).
   */
  private detachedPark = new Map<string, DetachedDetailComponent>();
  private static readonly DETACHED_PARK_CAP = 3;
  private lastWidth = window.innerWidth;
  /** SV scroll-to-top visibility: the document is the SV's scroller. */
  private onWindowScroll = (): void => {
    if (this.svScrollTopBtn) {
      this.svScrollTopBtn.hidden = window.scrollY <= SCROLL_TOP_THRESHOLD;
    }
  };
  /**
   * NWC connect/disconnect (window events from NWCService): the wallet
   * balance widget follows the LIVE connection — mounts on connect,
   * unloads when the user removes the wallet. Gate = addon flag AND
   * connected, same decision the reconcile pass makes after a reload.
   */
  private onNwcConnectionChanged = (): void => {
    this.setWidgetAvailable(
      'wallet-balance',
      NWCService.getInstance().isConnected()
    );
  };

  private onResize = (): void => {
    const width = window.innerWidth;
    if (width === this.lastWidth) return;
    this.lastWidth = width;
    // Height-only resizes (devtools docked bottom, window grow) must keep
    // the focused column — only WIDTH changes matter for the layout mode.
    if (!this.activeId || this.morphing) return;
    // Mode change (CSS pseudo-element is the truth): re-place the ONE
    // sidebar — phone drawer ↔ wide column beside the object — without
    // losing the focus. teardownStacks moves it home (SV wrapper);
    // reparentSideStacks re-places it for the new mode (and re-sets
    // the columns).
    const mode = this.stageMode();
    const tier = this.stageTier();
    const tierChanged = tier !== this.lastTier;
    this.lastTier = tier;
    if (mode === this.lastStageMode) {
      // Same stage mode, changed TIER (the phone and desktop tiers share
      // the stage's phone mode): the desktop-only header chrome (the
      // timeline back) must appear/vanish — one header rebuild.
      if (!tierChanged) return;
      const def = FOCUS_DOMAINS.find(d => d.id === this.activeId);
      if (!def) return;
      const active = this.objects.get(def.id) as HTMLElement;
      this.mountContentHeader(active, def.id);
      return;
    }
    const def = FOCUS_DOMAINS.find(d => d.id === this.activeId);
    if (!def) return;
    this.teardownStacks();
    const el = this.objects.get(def.id) as HTMLElement;
    el.style.gridColumn = '';
    this.reparentSideStacks(def.id);
    // Same-mode width changes: pure CSS reflow, nothing to do.
  };

  constructor(root: HTMLElement) {
    this.root = root;
    window.addEventListener(
      'router:history-changed',
      this.onRouterHistoryChanged
    );
    window.addEventListener('keydown', this.onScrollKeys);
    if (import.meta.env.DEV) {
      // Dev load monitor: report the cached surfaces + active object.
      // (Shell → services import is allowed; prod builds drop this block.)
      void import('../services/DevLoadMonitor').then(
        ({ registerDevLoadSection }) =>
          registerDevLoadSection('v2-stage', () => ({
            active: this.activeId,
            cachedSurfaces: Array.from(this.surfaces.keys()),
            widgetHosts: Array.from(this.widgetHosts.keys()),
          }))
      );
    }
  }

  /** Build the FS grid into the stage element. */
  mount(): void {
    // Boot auth gate: a reload/cold-start on an auth route (/login, …)
    // must not flash the SV while the boot awaits (connectivity + auth
    // init) run before the Router's first navigate(). Mark the shell
    // synchronously — same chrome-hiding as a filled auth slot;
    // syncFromUrl keeps the flag in sync once routing is live.
    const bootCandidates = [window.location.pathname];
    const lastURL = Router.getInstance().getLastURL();
    if (lastURL) bootCandidates.push(lastURL);
    if (bootCandidates.some(p => AUTH_ROUTES.has(p))) {
      this.root
        .closest('.focus-shell')
        ?.classList.add('focus-shell--auth-route');
    }
    // One-time v1 → v2 migration (marker-guarded, no-op afterwards): the
    // v1 addon flags map into the hidden store BEFORE it is read — first
    // v2 boot / first toggle-to-v2, always synchronous in this same tick.
    migrateV1AddonsToHiddenStore();
    // Hidden set first: both the settings sidebar (trio rows mirror the
    // object visibility at build time) and the grid (hidden circles are
    // not created) read it during mount.
    this.hiddenIds = loadHiddenObjectIds();
    // Boot alignment (v2 contract "visible circle ⟺ machinery on"): the
    // persisted hidden set is the truth — drifted addon flags are
    // corrected before anything builds (fresh profile: every visible
    // object's machinery starts; hidden ones stay cold).
    reconcileDomainShutdown(this.hiddenIds);
    // Boot machinery (focus contract 2026-11-30): with no focus yet the
    // driver starts only the visible diode-trio domains (notifications /
    // messages / bookmarks — their unread diodes show on the SV and in
    // every FV sidebar) plus the widget addons stay loaded via the
    // stage's widget ensure-load. Everything else stays cold until a
    // circle is entered.
    void applyFocusMachinery(null);
    // The right settings sidebar: absorbed the SV top bar AND the ED-t
    // drawer (both removed). The lasche handles are the only triggers —
    // one entry point per concern: circles left (FV), settings right.
    this.mountSettingsSidebar();

    // SV header row (unfocused only): utility controls right-aligned
    // (the order reset lives here too, one shared reset method with the
    // settings slide-in's button); the left side stays empty for now
    // (future SV title/guests). Focused state hides the row entirely
    // (CSS :has on the grid's is-focused state).
    const svHeader = document.createElement('div');
    svHeader.className = 'sv-header';
    svHeader.setAttribute('data-sv-header', '');
    const svResetOrder = document.createElement('button');
    svResetOrder.type = 'button';
    svResetOrder.className = 'btn-v2 btn-v2--outline';
    svResetOrder.dataset.settingsResetOrder = '';
    svResetOrder.textContent = _('Restore default order');
    svResetOrder.addEventListener('click', () => this.resetCircleOrder());
    svHeader.appendChild(svResetOrder);
    // Global settings gear (far right): opens the general settings in
    // the ED-b without leaving the start view. Lives ONLY here — the
    // header row is hidden in a focused view (the :has rule), which is
    // exactly the SV-only access the button always had.
    const gear = document.createElement('button');
    gear.type = 'button';
    gear.className =
      'btn-v2 btn-v2--outline btn-v2--circle sv-header__settings';
    gear.setAttribute('data-focus-stack-settings', '');
    gear.setAttribute('aria-label', _('Settings'));
    gear.innerHTML = `<svg aria-hidden="true"><use href="#icon-settings"/></svg>`;
    gear.addEventListener('click', () => {
      this.svSettingsBtn = gear;
      this.svSettingsGear = gear;
      // The ED-b opens OVER the slide-in (lower z-index) — close it so
      // the drawer is reachable and the two surfaces don't stack.
      if (this.settingsOpen) this.toggleSettingsSidebar();
      this.toggleGlobalSettings(gear);
    });
    this.tooltipDisposers.push(
      Tooltip.attach(gear, _('Settings'), { placement: 'bottom' })
    );
    svHeader.appendChild(gear);
    // Scroll-to-top (rightmost, next to the gear): the SV scrolls the
    // document — the button rides the sticky header and appears once
    // the page left the top (same threshold contract as the FV
    // scroll-top; the icon is the back arrow rotated up, same trick).
    const svScrollTop = document.createElement('button');
    svScrollTop.type = 'button';
    svScrollTop.className =
      'btn-v2 btn-v2--outline btn-v2--circle sv-header__scroll-top';
    svScrollTop.setAttribute('aria-label', _('Scroll to top'));
    svScrollTop.hidden = true;
    svScrollTop.innerHTML = `<svg aria-hidden="true" class="sv-header__scroll-top-icon"><use href="#icon-back"/></svg>`;
    svScrollTop.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    this.tooltipDisposers.push(
      Tooltip.attach(svScrollTop, _('Scroll to top'), { placement: 'bottom' })
    );
    svHeader.appendChild(svScrollTop);
    this.svScrollTopBtn = svScrollTop;
    this.svHeader = svHeader;
    this.svResetOrderBtn = svResetOrder;

    this.grid = document.createElement('div');
    this.grid.className = 'focus-main-layout';
    this.order = this.loadOrder();
    this.widgetOrder = this.loadWidgetOrder();
    // The settings sidebar mounted before the order existed (it is built
    // first) — now that the order is known, gate the reset button.
    this.syncResetOrderVisibility();
    for (const id of this.order) {
      if (this.hiddenIds.includes(id)) continue;
      const def = FOCUS_DOMAINS.find(d => d.id === id);
      if (def) this.grid.appendChild(this.createObject(def));
    }
    this.root.appendChild(svHeader);
    this.root.appendChild(this.grid);

    // Boot focus template (same seam as the auth gate above): a cold
    // start on a focus route must not squat the view in a start-view
    // cell — without is-focused the desktop grid runs
    // repeat(auto-fill, 230px) until open() flips the template, and with
    // a slow sign-in that state lasts minutes (composer squeezed into a
    // 230px circle cell, toolbar stacking vertically). Mark the shell
    // synchronously; open()/close() own both classes from here on
    // (idempotent re-adds, close() removes them).
    for (const p of bootCandidates) {
      if (AUTH_ROUTES.has(p)) continue;
      let state: ReturnType<typeof parseFocusUrl> = null;
      try {
        state = parseFocusUrl(p);
      } catch {
        continue;
      }
      if (!state) continue;
      const defId = state.defId;
      const def = FOCUS_DOMAINS.find(d => d.id === defId);
      if (!def?.createSurface || this.hiddenIds.includes(def.id)) continue;
      this.grid.classList.add('is-focused');
      const target = this.objects.get(defId);
      if (target) {
        target.classList.add('focus-content--active');
        target.style.gridColumn = this.sidebarSide === 'right' ? '1' : '2';
      }
      break;
    }

    // Auth/onboarding slot (seam: helpers/focusUiAuthHost.ts): the classic
    // auth screens render here while the shell owns the screen — the stage
    // background + brand watermark stay the visual anchor underneath. An
    // empty slot is display:none (:empty CSS) so the SV shows; a filled
    // one replaces the SV chrome (CSS :has). Cleared on user:login and on
    // every stage surface change.
    const authHost = document.createElement('div');
    authHost.className = 'focus-stage__auth';
    this.root.appendChild(authHost);
    this.authHost = authHost;
    setFocusUiAuthHost(authHost);
    this.loginSubId = TypedEventBus.getInstance().on('user:login', () => {
      authHost.replaceChildren();
      // Login leaves the auth flow — drop the boot auth gate flag (the
      // post-login navigate is self-nav, syncFromUrl doesn't run).
      this.root
        .closest('.focus-shell')
        ?.classList.remove('focus-shell--auth-route');
      // Focus-scoped machinery: a session boundary destroyed every addon
      // runtime. If an object is still focused (account switch), its
      // closure re-enters — fresh runtime, fresh side-task fetches.
      void reapplyFocusMachinery();
      // Re-arm the sidebar widgets: the machinery delta keeps the widget
      // addons on BOTH sides (it must never unload them), so it never
      // re-loads them either — the stage's widgetFor ensure-load is the
      // designed loader, and only this re-run fires it after the
      // destroy-all of a session boundary (logout, account switch). Also
      // drops the stale hosts that kept pointing at the destroyed
      // runtimes; the runtime-ready listener completes the mounts.
      this.remountWidgets();
    });

    window.addEventListener('resize', this.onResize);
    window.addEventListener('scroll', this.onWindowScroll, { passive: true });
    // Wallet balance widget follows the live NWC connection (see
    // onNwcConnectionChanged) — connect mounts the slot, removing the
    // wallet in settings unloads it. No reload needed.
    window.addEventListener(
      'nwc-connection-restored',
      this.onNwcConnectionChanged
    );
    window.addEventListener(
      'nwc-connection-removed',
      this.onNwcConnectionChanged
    );

    // Web-deploy "App updated." reload card (v2): the service owns
    // detection, the stage owns the DOM — slot 1 of the widget stack.
    WebUpdateCheck.getInstance().start(() =>
      this.setWidgetAvailable('web-update', true)
    );
    // The SV is the boot surface — the hint rides every SV entry.
    this.maybeShowSvHint();
    // Hidden set changed (a circle was hidden via its hide button or
    // restored from the ED-b panel): apply the delta to the live grid.
    this.hiddenSubId = TypedEventBus.getInstance().on(
      'focus:objects-hidden-changed',
      data => this.onObjectsHiddenChanged(data?.hidden ?? [])
    );
    // "Show Live Streams Widget" toggled in the addon object: place (or
    // remove) the widget live while stacks exist — next focus would
    // otherwise only pick the new setting up.
    this.widgetToggleSubId = TypedEventBus.getInstance().on(
      'live-streams:widget-toggle',
      data => this.onWidgetToggle(!!data?.enabled)
    );
    // Background pin gained/lost: the mini player widget appears/disappears
    // live (its only enable condition — independent of any setting).
    this.pinSubId = TypedEventBus.getInstance().on(
      'live-streams:background-player',
      data => {
        this.setWidgetAvailable('live-streams-mini-player', !!data?.pinned);
      }
    );
    // A majlis widget switch flipped in the addon object: re-evaluate
    // BOTH majlis widgets live (the flipped one appears/disappears, the
    // other just re-renders — same re-evaluation, no per-widget branch).
    this.majlisSettingsSubId = TypedEventBus.getInstance().on(
      'nostr-majlis:settings-changed',
      () => {
        const settings = getNostrMajlisSettings();
        this.setWidgetAvailable('nostr-majlis', settings.sidebarWidget);
        this.setWidgetAvailable('nostr-majlis-quran', settings.quranDaily);
      }
    );
    // The "Show BTC Sidebar Widget" switch flipped in the addon object.
    this.btcWidgetSubId = TypedEventBus.getInstance().on(
      'btc-price:widget-toggle',
      data => this.setWidgetAvailable('btc-price', !!data?.enabled)
    );
    // The "Show Sidebar Widget" switch flipped in the Trending object.
    this.trendingWidgetSubId = TypedEventBus.getInstance().on(
      'trending:widget-toggle',
      data => this.setWidgetAvailable('trending', !!data?.enabled)
    );
    // The wallet addon toggled: the display appears/disappears live
    // (its only enable condition — same as classic).
    this.walletSubId = TypedEventBus.getInstance().on(
      'wallet-balance:addon-toggle',
      data => this.setWidgetAvailable('wallet-balance', !!data?.enabled)
    );
    // The whats-new hint's X: persist the per-account dismissal for THIS
    // version, then drop the host via the reconcile-consistent path (a
    // later place/remount re-resolves and stays away — dismissed until
    // the next version bump re-entitles the hint).
    this.whatsNewDismissSubId = TypedEventBus.getInstance().on(
      'whats-new:widget-dismiss',
      () => {
        setWhatsNewDismissed(__APP_VERSION__);
        this.setWidgetAvailable('whats-new', false);
      }
    );
    // An addon runtime finished init (boot, on-demand load, or the
    // account-switch re-init). The re-init replaced every widget instance
    // — stale host refs would keep the slots empty forever, because the
    // flags didn't change and no toggle event re-triggers placement.
    this.addonRuntimeSubId = TypedEventBus.getInstance().on(
      'addons:runtime-ready',
      data => {
        if (data && (WIDGET_IDS as readonly string[]).includes(data.id)) {
          this.remountWidgets();
        }
      }
    );
    // A surface view (re)mounted its refresh controls — portal them into
    // the timeline header's tools cell now (deterministic; the observer
    // misses login-race rebuilds, leaving a dead guest in the header and
    // the live link stranded in its surface home).
    this.surfaceControlsSubId = TypedEventBus.getInstance().on(
      'focus:surface-controls-mounted',
      () => {
        if (this.timelineHeader && this.activeId) {
          this.portalTimelineHeaderControls(this.activeId);
        }
      }
    );
    // A view asks for the global settings panel (e.g. the wallet
    // object's "Open Zap Settings" link) — optional scroll target.
    this.globalSettingsOpenSubId = TypedEventBus.getInstance().on(
      'focus:global-settings-open',
      data => void this.onGlobalSettingsOpenRequest(data?.scrollTo ?? null)
    );
    // list:open seam (v1 MainLayout carried the handler; the shell owns it
    // now): ProfileView's following/followers count clicks — own follows
    // open the follows object, everything else renders the read-only
    // user-list detached in the active column.
    this.listOpenSubId = TypedEventBus.getInstance().on('list:open', data =>
      this.onListOpen(data)
    );
    // Boot widget placement: the placeWidgets() inside mountSettingsSidebar
    // runs BEFORE widgetOrder is loaded (no-op), so the initial mount
    // depended entirely on the user:login listener's remountWidgets —
    // lose that race (signer restore resolving before this listener was
    // wired) and no sidebar widget ever appeared until an unrelated
    // toggle re-triggered placement. The remount here is idempotent
    // (reconcile mount/rebind/drop) and doubles as the designed
    // ensure-load trigger for entitled widget addons at boot.
    this.remountWidgets();
    this.setupBadgeManagers();
  }

  /**
   * Wire the SAME badge managers the classic nav uses to the shell's
   * diode spans (notifications / DMs / unread bookmarks). Scoped to the
   * grid; destroyed on shell unmount.
   */
  private setupBadgeManagers(): void {
    // Idempotent: a grid re-setup destroys the managers and re-wires —
    // the machinery-sync subscription must not stack.
    if (this.diodeMachinerySubId) {
      TypedEventBus.getInstance().off(this.diodeMachinerySubId);
      this.diodeMachinerySubId = null;
    }
    const notif = this.grid.querySelector(
      '[data-focus-diode="notifications"]:not([data-list-unread])'
    ) as HTMLElement | null;
    const dm = this.grid.querySelector(
      '[data-focus-diode="dm"]'
    ) as HTMLElement | null;
    if (notif) {
      this.badgeManagers.push(
        new NotificationsBadgeManager(notif, {
          high: 'diode--prio-high',
          low: 'diode--prio-low',
        })
      );
    }
    if (dm) this.badgeManagers.push(new DMBadgeManager(dm, 'diode--spam'));
    // Feedback Board diode on the SV object row — addon-lazy: the manager
    // reads the persisted flag, it never imports the addon chunk.
    const feedback = this.grid.querySelector(
      '[data-focus-diode="feedback-board"]'
    ) as HTMLElement | null;
    if (feedback) {
      this.badgeManagers.push(
        new FeedbackBadgeManager(feedback, 'diode--prio-low')
      );
    }
    // The drawer tab's dot: same hamburger semantics, but known-DMs-only
    // (spam is the circle diode's "SP" case — see the tab markup).
    const tabDiode = this.root.querySelector(
      '[data-drawer-tab-diode]'
    ) as HTMLElement | null;
    if (tabDiode) {
      this.badgeManagers.push(
        new HamburgerBadgeManager(tabDiode, { knownDmsOnly: true })
      );
    }
    this.badgeManagers.push(new ListsCountManager(this.root));

    // Focus-scoped machinery (2026-11-30): the diode mirrors machinery
    // state — the trio diodes show while their object's machinery runs
    // (loaded) and hide while it is stopped. Synced at mount + on every
    // focus/machinery change.
    const syncDiodeMachinery = (): void => {
      const notifActive = isFocusMachineryActive('notifications');
      const dmActive = isFocusMachineryActive('messages');
      const bookmarksActive = isFocusMachineryActive('bookmarks');
      for (const manager of this.badgeManagers) {
        if (manager instanceof NotificationsBadgeManager) {
          manager.notifyMachinery(notifActive);
        } else if (manager instanceof DMBadgeManager) {
          manager.notifyMachinery(dmActive);
        } else if (manager instanceof HamburgerBadgeManager) {
          manager.notifyMachinery(notifActive || dmActive);
        } else if (manager instanceof ListsCountManager) {
          manager.notifyMachinery(bookmarksActive);
        }
      }
    };
    syncDiodeMachinery();
    this.diodeMachinerySubId = TypedEventBus.getInstance().on(
      'focus:domain-focused',
      () => syncDiodeMachinery()
    );
  }

  /**
   * Open a hidden owner's detail component in the ACTIVE column (Phase
   * 5 seam fallback): the surface's current content is stashed (never
   * destroyed — the surface owns it), the detail element takes the slot,
   * the back action is armed and the history follows the owner's detail
   * route — so the global back button unwinds the detached state via
   * syncFromUrl (which restores the stash instead of navigating).
   *
   * `skipHistoryPush`: the URL already carries the detail route (the
   * call comes FROM syncFromUrl — deep link / back-forward). Pushing
   * again would duplicate the history entry.
   */
  private async openDetachedDetail(
    viewType: string,
    param?: string,
    opts?: { skipHistoryPush?: boolean }
  ): Promise<void> {
    const factory = DETACHED_DETAILS[viewType];
    const activeId = this.activeId;
    const activeEl = activeId ? this.objects.get(activeId) : null;
    if (!factory || !activeId || !activeEl) return;
    // Park-first: a closed user-list re-hosts from the cache (its full
    // row state intact — no factory call, no re-sweep).
    const parkKey = `${viewType}:${param ?? ''}`;
    const parked = this.detachedPark.get(parkKey);
    const component = parked ?? (await factory(param));
    if (parked) this.detachedPark.delete(parkKey);
    // A detached detail already open: unwind it first (back to the
    // stashed content), then swap — a quoted-note click inside the open
    // SNV replaces the detail, it never stacks.
    if (this.detached) this.closeDetachedDetail();
    // The morph may have closed meanwhile — don't orphan the component.
    if (this.activeId !== activeId) {
      component.destroy();
      return;
    }
    const slot = activeEl.querySelector('[data-focus-slot]') as HTMLElement;
    const backBtn = activeEl.querySelector(
      "[data-focus-action='back']"
    ) as HTMLElement | null;
    const scrollTop = this.scrollTopState.get(activeId);
    this.detached = {
      component,
      activeEl,
      stash: (slot.firstElementChild as HTMLElement) ?? null,
      backWasHidden: backBtn?.hidden ?? true,
      viewType,
      ...(param !== undefined && { param }),
    };
    slot.replaceChildren(component.el);
    if (scrollTop) scrollTop.btn.hidden = true;
    if (backBtn) backBtn.hidden = false;
    // History follows the owner's detail route — back unwinds via
    // syncFromUrl. Routes mirror the owner surfaces' detailRoute shapes
    // (DETACHED_ROUTES); the ownerless meta page keeps its plain classic
    // route. The user-list is URL-less: it is a transient state of the
    // hosting profile's /profile/:npub (no history entry of its own).
    if (!opts?.skipHistoryPush) {
      const route = DETACHED_ROUTES[viewType];
      if (route) pushFocusUrl(route(param));
    }
  }

  /** Tear the detached detail down and restore the stashed column content.
   *  Cacheable types (user-list) PARK their component instead of
   *  destroying it — reopening restores the full list without a re-sweep
   *  (openDetachedDetail's park-first lookup). */
  private closeDetachedDetail(): void {
    // A popup open inside the dying detail (zap pill, repost menu) must
    // not linger — central takedown (closeAllPopups doc).
    closeAllPopups();
    const d = this.detached;
    if (!d) return;
    this.detached = null;
    if (d.viewType === 'user-list') {
      this.parkDetachedComponent(`${d.viewType}:${d.param ?? ''}`, d.component);
    } else {
      d.component.destroy();
    }
    const slot = d.activeEl.querySelector('[data-focus-slot]') as HTMLElement;
    if (d.stash) slot.replaceChildren(d.stash);
    const backBtn = d.activeEl.querySelector(
      "[data-focus-action='back']"
    ) as HTMLElement | null;
    if (backBtn) backBtn.hidden = d.backWasHidden;
  }

  /** Park a detached component for instant reuse; evict (destroy) the
   *  oldest beyond the cap. */
  private parkDetachedComponent(
    key: string,
    component: DetachedDetailComponent
  ): void {
    this.detachedPark.delete(key); // re-insert → freshest position
    this.detachedPark.set(key, component);
    while (this.detachedPark.size > FocusStage.DETACHED_PARK_CAP) {
      const oldest = this.detachedPark.keys().next().value as string;
      this.detachedPark.get(oldest)?.destroy();
      this.detachedPark.delete(oldest);
    }
  }

  /**
   * Hidden set changed: apply the delta to the live grid. Hide = circle
   * removed + its surface destroyed and evicted (RAM principle: the
   * object's code is fully unloaded — a fresh surface is created lazily
   * on unhide). Unhide = circle re-created at its stored order position.
   * In the FOCUSED layout the side stacks are rebuilt; in the home grid
   * the DOM order is re-mirrored. Badge managers re-attach when the
   * membership changed (their diodes may have entered/left the grid).
   */
  private onObjectsHiddenChanged(hidden: string[]): void {
    const previous = this.hiddenIds;
    this.hiddenIds = hidden;
    // A hidden-set change that takes away the FOCUSED object (workspace
    // switch from inside an FV, hide on the active circle) throws the
    // user back to the SV — staying inside a hidden object's surface is
    // not a state: its circle leaves the grid and its addon shuts down.
    // Generic for every object: the dependency graph already blocks
    // hiding a REQUIREMENT of a visible object (sanitizeHiddenIds), so
    // the focused object itself is the only one a hidden-set change can
    // pull out from under the user. close() may veto (composer unsaved
    // guard) — the dialog then decides the leave, as with back.
    if (this.activeId && hidden.includes(this.activeId)) {
      this.close({ animate: true });
    }
    // RAM principle (Phase 4): newly hidden addon domains are switched
    // OFF entirely (runtime destroyed), unhidden ones re-enabled — same
    // code path as the classic settings toggle.
    applyDomainShutdown(previous, hidden);
    this.syncObjectSetDropdown();
    this.rebuildSetsExtra();
    // The ED-b tab advertises the parked chips — its label follows the
    // membership change (store-backed, also refreshes a visible tooltip).
    this.drawer?.syncTabLabel();
    // The trio rows follow the object visibility: a hidden domain's
    // sidebar row (label + diode) disappears, unhide restores it. The
    // rows live in every layout (SV grid aside + FV side stacks), so
    // this toggle is the single live-update point — the placeSidebar /
    // teardownStacks visibility loops consult hiddenIds too (focus
    // navigation and the return to SV must not resurrect a hidden row).
    for (const [id, row] of this.trioRows) {
      row.hidden = hidden.includes(id);
    }
    let membershipChanged = false;

    for (const id of hidden) {
      if (previous.includes(id)) continue;
      const el = this.objects.get(id);
      if (!el || id === this.activeId) continue;
      const surface = this.surfaces.get(id);
      if (surface) {
        surface.view?.destroy?.();
        this.surfaces.delete(id);
      }
      this.scrollTopState.delete(id);
      el.remove();
      this.objects.delete(id);
      membershipChanged = true;
      for (const widgetId of WIDGETS_BY_DOMAIN[id] ?? []) {
        this.setWidgetAvailable(widgetId, false);
      }
    }

    for (const id of this.order) {
      if (hidden.includes(id) || this.objects.has(id)) continue;
      const def = FOCUS_DOMAINS.find(d => d.id === id);
      if (!def) continue;
      const circle = this.createObject(def);
      this.objects.set(id, circle);
      // Insert at the stored order position — but only against anchors
      // that are live grid children: in the FOCUSED layout the sidebar
      // aside lives in the grid too (placeSidebar), so a
      // blind insertBefore threw NotFoundError on the first mass-apply
      // from the top bar. The post-loop applyOrderToGrid / stack rebuild
      // normalizes the order either way.
      const index = this.order.indexOf(id);
      let anchor: HTMLElement | null = null;
      for (const laterId of this.order.slice(index + 1)) {
        const laterEl = this.objects.get(laterId) ?? null;
        if (laterEl && laterEl.parentElement === this.grid) {
          anchor = laterEl;
          break;
        }
      }
      if (anchor) this.grid.insertBefore(circle, anchor);
      else this.grid.appendChild(circle);
      membershipChanged = true;
    }

    // A requirer got hidden/unhidden — the hide affordances of the
    // remaining circles flip with it. The button STAYS visible: the
    // disabled state (aria-disabled + styling) explains WHY it can't
    // hide — the dynamic tooltip carries the reason (getter re-reads
    // this.hiddenIds on every show, no re-attach needed).
    for (const [id, el] of this.objects) {
      const btn = el.querySelector(
        "[data-focus-action='hide']"
      ) as HTMLElement | null;
      if (!btn) continue;
      const blocked = !canHideObject(
        id,
        FOCUS_DOMAINS.map(d => d.id),
        this.hiddenIds
      );
      if (blocked) btn.setAttribute('aria-disabled', 'true');
      else btn.removeAttribute('aria-disabled');
    }

    if (!membershipChanged) return;

    if (this.activeId) {
      // Focused: re-place the sidebar (reparentSideStacks re-sets the
      // columns; widgetFor skips hidden domains).
      this.reparentSideStacks(this.activeId);
    } else {
      this.applyOrderToGrid();
    }

    // Widget re-arm — the generic half of the hide/unhide symmetry (the
    // hide loop above drops the hosts explicitly). On unhide the gate
    // (widgetAllowed) passes again: re-derive ALL widget slots from truth
    // — mount missing, drop stale, rebind replaced. A runtime not yet
    // re-loaded rides widgetFor's ensure-load → reapply on resolve. This
    // is the ONE re-arm path for every future source of hidden-set
    // changes (workspace sets included) — no per-widget special cases.
    // AFTER the layout branch: in the FOCUSED layout the aside is only
    // now reparented — widgetsHome() must be live.
    this.remountWidgets();
    // Badge diodes may have entered/left the grid.
    for (const mgr of this.badgeManagers) mgr.destroy();
    this.badgeManagers = [];
    this.setupBadgeManagers();
  }

  /**
   * Re-derive the object-set trigger label from the live hidden set: the
   * active set's name while the state matches it exactly, the neutral
   * placeholder for any custom state (per-object hides, unhide-all).
   */
  private syncObjectSetDropdown(): void {
    if (!this.setDropdown) return;
    this.setDropdown.setValue(matchingObjectSetId(this.hiddenIds) ?? '');
  }

  /**
   * The persisted circle order, validated against the registry: stale ids
   * dropped, unknown domains appended in registry order — the array is
   * always a permutation of FOCUS_DOMAINS.
   */
  private loadOrder(): string[] {
    const ids = FOCUS_DOMAINS.map(d => d.id);
    const stored = PerAccountLocalStorage.getInstance().get<string[] | null>(
      StorageKeys.FOCUS_UI_ORDER,
      null
    );
    if (!Array.isArray(stored)) return ids;
    const valid = stored.filter(id => ids.includes(id));
    return [...valid, ...ids.filter(id => !valid.includes(id))];
  }

  /**
   * The persisted widget slot order, validated against WIDGET_IDS: stale
   * ids dropped, unknown widgets appended in registry order — the array
   * is always a permutation of WIDGET_IDS. Default = the canonical
   * registry order (web-update, whats-new, wallet-balance, btc-price,
   * majlis, quran, live-streams, mini-player).
   */
  private loadWidgetOrder(): string[] {
    const stored = PerAccountLocalStorage.getInstance().get<string[] | null>(
      StorageKeys.FOCUS_WIDGET_ORDER,
      null
    );
    if (!Array.isArray(stored)) return [...WIDGET_IDS];
    const valid = stored.filter(id =>
      (WIDGET_IDS as readonly string[]).includes(id)
    );
    const order = [...valid, ...WIDGET_IDS.filter(id => !valid.includes(id))];
    diagLog('system', 'widget slot order restored', {
      storedIds: valid.length,
      unknownDropped: stored.length - valid.length,
      order: order.join(','),
    });
    return order;
  }

  /** Full teardown (shell unmount): destroy every cached surface. */
  destroy(): void {
    this.drawerTabOcclusionTeardown?.();
    this.drawerTabOcclusionTeardown = null;
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('scroll', this.onWindowScroll);
    // Parked detached details (user-list session cache) — destroy contract.
    for (const parked of this.detachedPark.values()) parked.destroy();
    this.detachedPark.clear();
    this.setDropdown?.destroy();
    this.setDropdown = null;
    this.soundThemeDropdown?.destroy();
    this.soundThemeDropdown = null;
    if (this.widgetToggleSubId) {
      TypedEventBus.getInstance().off(this.widgetToggleSubId);
      this.widgetToggleSubId = null;
    }
    if (this.loginSubId) {
      TypedEventBus.getInstance().off(this.loginSubId);
      this.loginSubId = null;
    }
    setFocusUiAuthHost(null);
    this.authHost = null;
    if (this.pinSubId) {
      TypedEventBus.getInstance().off(this.pinSubId);
      this.pinSubId = null;
    }
    if (this.majlisSettingsSubId) {
      TypedEventBus.getInstance().off(this.majlisSettingsSubId);
      this.majlisSettingsSubId = null;
    }
    // Stop the web-deploy check + drop the banner (fresh mount re-creates
    // both; the service's sticky detection state is reset by destroy()).
    WebUpdateCheck.getInstance().destroy();
    this.webUpdateWidget?.destroy();
    this.webUpdateWidget = null;
    if (this.btcWidgetSubId) {
      TypedEventBus.getInstance().off(this.btcWidgetSubId);
      this.btcWidgetSubId = null;
    }
    if (this.trendingWidgetSubId) {
      TypedEventBus.getInstance().off(this.trendingWidgetSubId);
      this.trendingWidgetSubId = null;
    }
    if (this.walletSubId) {
      TypedEventBus.getInstance().off(this.walletSubId);
      this.walletSubId = null;
    }
    window.removeEventListener(
      'nwc-connection-restored',
      this.onNwcConnectionChanged
    );
    window.removeEventListener(
      'nwc-connection-removed',
      this.onNwcConnectionChanged
    );
    if (this.whatsNewDismissSubId) {
      TypedEventBus.getInstance().off(this.whatsNewDismissSubId);
      this.whatsNewDismissSubId = null;
    }
    // Core whats-new widget: full teardown (markup + host ref), singleton
    // instance dropped so the next mount builds fresh.
    this.whatsNewWidget?.destroy();
    this.whatsNewWidget = null;
    if (this.addonRuntimeSubId) {
      TypedEventBus.getInstance().off(this.addonRuntimeSubId);
      this.addonRuntimeSubId = null;
    }
    if (this.surfaceControlsSubId) {
      TypedEventBus.getInstance().off(this.surfaceControlsSubId);
      this.surfaceControlsSubId = null;
    }
    if (this.globalSettingsOpenSubId) {
      TypedEventBus.getInstance().off(this.globalSettingsOpenSubId);
      this.globalSettingsOpenSubId = null;
    }
    if (this.listOpenSubId) {
      TypedEventBus.getInstance().off(this.listOpenSubId);
      this.listOpenSubId = null;
    }
    for (const arming of this.circleTouchArmings) arming.destroy();
    this.circleTouchArmings = [];
    this.svHintEl?.remove();
    this.svHintEl = null;
    if (this.hiddenSubId) {
      TypedEventBus.getInstance().off(this.hiddenSubId);
      this.hiddenSubId = null;
    }
    window.removeEventListener(
      'router:history-changed',
      this.onRouterHistoryChanged
    );
    window.removeEventListener('keydown', this.onScrollKeys);
    this.onSettingsClosed();
    this.drawer?.setOnClosed(null);
    this.drawer = null;
    this.closeDetachedDetail();
    for (const surface of this.surfaces.values()) {
      surface.view?.destroy?.();
    }
    this.surfaces.clear();
    this.objects.clear();
    this.scrollTopState.clear();
    for (const mgr of this.badgeManagers) mgr.destroy();
    this.badgeManagers = [];
    if (this.diodeMachinerySubId) {
      TypedEventBus.getInstance().off(this.diodeMachinerySubId);
      this.diodeMachinerySubId = null;
    }
    for (const mgr of this.trioBadgeManagers) mgr.destroy();
    this.trioBadgeManagers = [];
    this.trioRows.clear();
    for (const dispose of this.tooltipDisposers) dispose();
    this.tooltipDisposers = [];
    this.stackDismiss?.();
    this.stackDismiss = null;
    this.stackAside = null;
    this.sidebarOpen = false;
    this.removeSettingsSidebar();
    this.svHeader?.remove();
    this.svHeader = null;
    this.svResetOrderBtn = null;
    this.grid?.remove();
  }

  /**
   * History sync: re-derive the shell state from a URL — the Global Back
   * button, browser back/forward and hardware back all move the Router's
   * custom stack; this turns the resulting path back into shell state
   * (which object is focused, which state its surface shows). Boot
   * deep-links (reload on /note/:nevent) come through here too.
   * Returns false when the URL is not shell-owned (classic routes) —
   * the caller leaves those alone.
   */
  /** Drop the auth/onboarding card (leaving the auth flow — see mount()). */
  private clearAuthView(): void {
    this.authHost?.replaceChildren();
  }

  async syncFromUrl(path: string): Promise<boolean> {
    // Boot auth gate flag (see mount()): keep in sync with the live route
    // — drop it once routing leaves the auth flow, restore on return.
    this.root
      .closest('.focus-shell')
      ?.classList.toggle('focus-shell--auth-route', AUTH_ROUTES.has(path));
    if (this.morphing) return true; // a morph is running — do not fight it
    if (AUTH_ROUTES.has(path)) return true; // auth card state — see AUTH_ROUTES
    // Leaving the auth flow (or any non-auth route change): drop the card.
    this.clearAuthView();
    if (path === HOME_ROUTE) {
      if (this.activeId) this.close();
      return true;
    }
    const state = parseFocusUrl(path, this.activeId);
    if (!state) {
      // No owning object: ownerless detached details (zapstore app, epub
      // reader, booking page, relay browser — parseDetachedUrl) host in
      // the active column, mirroring handleFocusNav's fallback — from
      // the SV the first visible object takes the focus. The URL already
      // carries the detail route, no history push.
      const detached = parseDetachedUrl(path);
      if (!detached) return false;
      return this.syncDetachedFromUrl(detached);
    }
    const def = FOCUS_DOMAINS.find(d => d.id === state.defId);
    if (!def?.createSurface) return false;
    if (this.hiddenIds.includes(def.id)) {
      // A URL state of a hidden owner. With a detached detail open this
      // is the RESTORE path (the global back button unwinding the
      // Phase 5 seam fallback — the stash returns to the column). A
      // deep link with nothing detached is a graph bug / dead entry:
      // tripwire, no hidden code is ensure-loaded.
      if (this.detached) {
        this.closeDetachedDetail();
        return true;
      }
      reportDependencyError(
        'focus-stage:syncFromUrl',
        def.id,
        `route "${path}"`
      );
      return false;
    }
    if (this.detached) this.closeDetachedDetail();
    if (this.activeId === def.id) {
      await this.surfaces.get(def.id)?.view?.restoreState?.(state);
      return true;
    }
    await this.switchTo(def, undefined, state);
    return true;
  }

  /** Host an ownerless detached detail from a URL sync (deep link /
   * back-forward): the active object's column, else the first visible
   * object after switching to it — the same fallback handleFocusNav
   * uses for seam-driven ownerless pages (About …). */
  private async syncDetachedFromUrl(
    detached: DetachedUrlState
  ): Promise<boolean> {
    if (this.detached) this.closeDetachedDetail();
    if (this.activeId) {
      await this.openDetachedDetail(detached.viewType, detached.param, {
        skipHistoryPush: true,
      });
      return true;
    }
    const fallback = FOCUS_DOMAINS.find(
      d => !this.hiddenIds.includes(d.id) && d.createSurface
    );
    if (!fallback) return false;
    await this.switchTo(fallback);
    await this.openDetachedDetail(detached.viewType, detached.param, {
      skipHistoryPush: true,
    });
    return true;
  }

  /**
   * v2 eye candy (2026-11-24): the hidden circle's ride into the ED-b.
   * Opens the drawer when closed (tab-open → Hidden Features panel),
   * then focusHideFlight clones the circle and flies it into the fresh
   * compact chip. Fire-and-forget overlay — if the drawer instead shows
   * a gear settings panel, no chip appears and the flight times out to
   * the plain instant hide.
   */
  private flyHideToEdb(domainId: string, circle: HTMLElement): void {
    const drawer = this.drawer;
    if (!drawer) return;
    flyHideToEdb(
      circle,
      () => {
        if (!this.drawerOpen) {
          drawer.open();
          return true; // had to open — the slide needs to settle first
        }
        return false;
      },
      () =>
        drawer.panel.querySelector<HTMLElement>(
          `[data-hidden-grid] [data-domain-id="${domainId}"]`
        ) ?? null,
      // End-of-flight feedback: the object's memory unloading, its name
      // localized (fallback: the raw id — never rendered, registry labels
      // cover every id).
      () =>
        ToastService.show(
          _(
            '%s unloaded from memory',
            FOCUS_DOMAINS.find(d => d.id === domainId)?.label ?? domainId
          ),
          'info'
        )
    );
  }

  /** Target hidden ids for a set id — predefined (computed from its
   * visible list) or custom (stored hidden list). Null = unknown id. */
  private targetHiddenIdsForSet(setId: string): string[] | null {
    const custom = loadCustomObjectSets().find(s => s.id === setId);
    if (custom) return custom.hidden;
    const set = FOCUS_OBJECT_SETS.find(s => s.id === setId);
    return set ? hiddenIdsForSet(set) : null;
  }

  /**
   * Workspace switch (sidebar dropdown): apply an object set. In the SV
   * (no active FV) the transition rides the existing flights — objects
   * leaving the view descend into the drawer (flyCirclesToEdb), objects
   * returning rise from it (flyChipsToGrid swarm). In an FV the switch is
   * instant: the user is not looking at the start view, nothing to watch.
   */
  private applyObjectSetForView(setId: string): void {
    const next = this.targetHiddenIdsForSet(setId);
    if (!next) {
      applyObjectSet(setId); // unknown id — the plain path syncs the store
      return;
    }
    if (this.activeId) {
      saveHiddenObjectIds(next); // FV: instant — no SV grid visible
      return;
    }
    const current = loadHiddenObjectIds();
    const toHide = next.filter(id => !current.includes(id));
    const toUnhide = current.filter(id => !next.includes(id));
    const drawer = this.drawer;
    if (!toHide.length && !toUnhide.length) {
      saveHiddenObjectIds(next); // no-op set — keep the dropdown in sync
      return;
    }
    // ONE end-of-switch toast: fired when every launched flight has
    // landed (instant paths count as landed immediately) — never one per
    // object. Mixed switches summarize both directions in a single toast.
    const labelOf = (id: string): string =>
      FOCUS_DOMAINS.find(d => d.id === id)?.label ?? id;
    let enginesPending = 0;
    let enginesLanded = 0;
    const onFlightDone = (): void => {
      enginesLanded++;
      if (enginesLanded < enginesPending) return;
      if (toHide.length && toUnhide.length) {
        ToastService.show(
          _(
            '%s objects unloaded, %s loaded into memory',
            toHide.length,
            toUnhide.length
          ),
          'info'
        );
      } else if (toHide.length) {
        ToastService.show(
          toHide.length > 1
            ? _('%s objects unloaded from memory', toHide.length)
            : _('%s unloaded from memory', labelOf(toHide[0] ?? '')),
          'info'
        );
      } else if (toUnhide.length) {
        ToastService.show(
          toUnhide.length > 1
            ? _('%s objects loaded into memory', toUnhide.length)
            : _('%s loaded into memory', labelOf(toUnhide[0] ?? '')),
          'success'
        );
      }
    };
    // Clone everything BEFORE the store update tears the surfaces down.
    // Unhide balls only when the chips are on screen (drawer open) — a
    // closed drawer would launch them from off-screen. Unhide-only with
    // a closed drawer stays instant (there is no drawer to open for it).
    if (toUnhide.length && this.drawerOpen && drawer) {
      const unhidePairs = toUnhide
        .map(id => ({
          id,
          chip: drawer.panel.querySelector<HTMLElement>(
            `[data-hidden-grid] [data-domain-id="${id}"]`
          ),
        }))
        .filter((p): p is { id: string; chip: HTMLElement } => !!p.chip);
      if (unhidePairs.length) {
        enginesPending++;
        flyChipsToGrid(
          unhidePairs.map(p => ({ el: p.chip })),
          () =>
            unhidePairs.map(
              ({ id }) =>
                document.querySelector<HTMLElement>(
                  `main.focus-content[data-domain-id="${id}"]`
                ) ?? null
            ),
          true,
          onFlightDone
        );
      }
    }
    if (toHide.length && drawer) {
      const hidePairs = toHide
        .map(
          id =>
            ({
              id,
              circle: document.querySelector<HTMLElement>(
                `main.focus-content[data-domain-id="${id}"]`
              ),
            }) as { id: string; circle: HTMLElement | null }
        )
        .filter((p): p is { id: string; circle: HTMLElement } => !!p.circle);
      if (hidePairs.length) {
        enginesPending++;
        flyCirclesToEdb(
          hidePairs.map(p => p.circle),
          () => {
            if (!this.drawerOpen) {
              drawer.open();
              return true; // had to open — the slide needs to settle first
            }
            return false;
          },
          i =>
            drawer.panel.querySelector<HTMLElement>(
              `[data-hidden-grid] [data-domain-id="${hidePairs[i]?.id}"]`
            ) ?? null,
          onFlightDone
        );
      }
    }
    saveHiddenObjectIds(next);
    // Nothing animated (drawer closed with unhide-only, nothing clonable)
    // — the summary toast is due right away.
    if (enginesPending === 0) onFlightDone();
  }

  /**
   * Wire the ED-b bottom drawer (the shell owns it; the stage mounts the
   * per-object settings panel into its panel on the gear action).
   */
  bindSettingsDrawer(drawer: FocusSettingsDrawer): void {
    this.drawer = drawer;
    // Any close path (tab click, drag snap, programmatic close) tears the
    // mounted panel down and clears the gear's active state.
    drawer.setOnClosed(() => {
      this.drawerOpen = false;
      this.onSettingsClosed();
    });
    // Tab-open (no gear): the drawer opens onto the Hidden Features
    // panel (SV) or an empty panel (FV — future home of the system
    // logs with their diag-log export buttons).
    drawer.setOnOpened(() => {
      this.drawerOpen = true;
      this.onDrawerOpened();
    });
  }

  /**
   * Pull-to-refresh on the focused column (Android, v1 MainLayout
   * parity): the gesture rides every FV whose def opts in
   * (pullToRefresh — relay-backed content). social/profile pull emits
   * the v1 timeline event (the mounted Timeline keeps its prepend
   * semantics); every other object calls the surface's refresh() (fresh
   * fetch, v1 re-navigate equivalent). Attached per openFocus — an
   * object switch re-runs it (teardown first).
   */
  private attachPullToRefresh(
    def: FocusDomainDef,
    surface: FocusDomainSurface
  ): void {
    this.teardownPullToRefresh();
    if (!def.pullToRefresh || !PlatformService.getInstance().isAndroid) {
      return;
    }
    const column = this.objects.get(def.id);
    const slot = column?.querySelector(
      '[data-focus-slot]'
    ) as HTMLElement | null;
    if (!slot) return;
    this.pullToRefresh = new PullToRefresh(slot, () => {
      if (def.id === 'social' || def.id === 'profile') {
        TypedEventBus.getInstance().emit('timeline:pull-refresh');
      } else {
        void surface.view?.refresh?.();
      }
    });
  }

  private teardownPullToRefresh(): void {
    this.pullToRefresh?.destroy();
    this.pullToRefresh = null;
  }

  /**
   * The ED-b opened via its tab (not the gear): on the start view mount
   * the Hidden Features panel; in a focused view (FV) mount the
   * flattened system-log stream + Export DiagLogs. A per-object
   * settings panel (gear) always wins.
   */
  private onDrawerOpened(): void {
    if (this.settingsView || !this.drawer) return;
    this.unmountTabPanels();
    const host = document.createElement('div');
    if (this.activeId) {
      // FV: one continuous log stream (classic global/page split gone;
      // page entries keep the v1 semantics — view-filtered, cleared on
      // navigation) + the diag-log export button.
      host.className = 'focus-settings focus-settings--focus-log';
      this.logPanelHost = host;
      this.logPanelView = new FocusLogPanel();
      this.logPanelView.mount(host);
    } else {
      host.className = 'focus-settings focus-settings--hidden-features';
      this.hiddenPanelHost = host;
      this.hiddenPanelView = new HiddenFeaturesPanel();
      // The stage owns the ED-b — the panel asks it to close after the
      // unhide-all swarm has landed (single hides/unhides never close).
      this.hiddenPanelView.onRequestClose = () => this.drawer?.close();
      this.hiddenPanelView.mount(host);
    }
    this.drawer.panel.appendChild(host);
  }

  /** Tear the tab-open panels down (close or gear takeover). */
  private unmountTabPanels(): void {
    if (this.hiddenPanelView) {
      this.hiddenPanelView.destroy();
      this.hiddenPanelView = null;
      this.hiddenPanelHost?.remove();
      this.hiddenPanelHost = null;
    }
    if (this.logPanelView) {
      this.logPanelView.destroy();
      this.logPanelView = null;
      this.logPanelHost?.remove();
      this.logPanelHost = null;
    }
  }

  /**
   * The gear action: open the ED-b bottom drawer with this object's
   * settings panel. Toggle — clicking again closes via the drawer.
   * While the active surface shows its secondary detail (e.g. the
   * composer), the surface can swap in its own panel
   * (getSettingsForCurrentState) — Timeline settings only in /timeline.
   */
  private async toggleSettings(
    def: FocusDomainDef,
    btn: HTMLElement
  ): Promise<void> {
    if (!this.drawer) return;
    if (this.settingsView) {
      this.drawer.close();
      return;
    }
    // Gear takeover: a mounted tab-open panel (Hidden Features / log
    // stream) yields to the object's own settings panel.
    this.unmountTabPanels();
    const surface = this.surfaces.get(def.id);
    let settings: FocusSettingsView | null = null;
    if (surface?.view?.getSettingsForCurrentState) {
      settings = await surface.view.getSettingsForCurrentState();
    }
    if (!settings && !def.createSettings) return;
    const host = document.createElement('div');
    host.className = 'focus-settings';
    this.settingsHost = host;
    this.settingsDef = def;
    this.settingsView = settings ?? def.createSettings!();
    this.settingsFromSecondary = !!settings;
    this.drawer.panel.appendChild(host);
    this.settingsView.mount(host);
    this.drawer.open();
    btn.classList.add('is-active');
  }

  /** The SV gear: the ED-b carries the GLOBAL settings — the v1 routes
   * that belong to no focus object (relays, media, zaps, cache), one
   * section each, stacked. Same drawer, same close lifecycle as the
   * object settings (toggleSettings), just def-free. */
  private toggleGlobalSettings(btn: HTMLElement | null): void {
    if (!this.drawer) return;
    if (this.settingsView) {
      this.drawer.close();
      return;
    }
    this.unmountTabPanels();
    diagLog('system', 'focus_global_settings_open', { via: 'sv-gear' });
    const host = document.createElement('div');
    host.className = 'focus-settings';
    this.settingsHost = host;
    this.settingsDef = null;
    this.settingsFromSecondary = false;
    this.settingsView = new GlobalSettingsPanel();
    this.drawer.panel.appendChild(host);
    this.settingsView.mount(host);
    this.drawer.open();
    btn?.classList.add('is-active');
  }

  /**
   * Event-driven open of the global settings panel (focus:global-settings-
   * open, e.g. the wallet object's "Open Zap Settings" link): same path
   * as the SV gear click, plus an optional scroll target INSIDE the panel
   * (the sections mount async — bounded wait, then scroll + focus).
   */
  private async onGlobalSettingsOpenRequest(
    scrollTo: string | null
  ): Promise<void> {
    if (!this.drawer) return;
    if (this.settingsView) {
      // Already open — jump straight to the field (best effort: an open
      // OBJECT settings panel has no NWC field; the wait just times out).
      await this.scrollToSettingsField(scrollTo);
      return;
    }
    if (this.settingsOpen) this.toggleSettingsSidebar();
    this.svSettingsBtn = this.svSettingsGear;
    this.toggleGlobalSettings(this.svSettingsGear);
    await this.scrollToSettingsField(scrollTo);
  }

  /** Scroll the ED-b panel to a field once it exists (async section
   *  imports — poll up to ~2s), then focus it. */
  private async scrollToSettingsField(selector: string | null): Promise<void> {
    if (!selector || !this.drawer) return;
    for (let i = 0; i < 40; i++) {
      const el = this.drawer.panel.querySelector(selector);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el.focus({ preventScroll: true });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  /**
   * list:open seam: ProfileView's following/followers count clicks (see
   * ListOpenPayload). Own follows open the real follows object (editable
   * list, machinery-owned); every followers list and a foreign user's
   * follows render as the read-only user-list DETACHED in the active
   * column — the global back unwinds it (openDetachedDetail contract).
   * Other list types (mutes/tribes/… links) have their own objects and
   * no v2 route yet — ignored here, exactly as before this handler.
   */
  private onListOpen(data: ListOpenPayload | undefined): void {
    if (data?.listType !== 'follows' && data?.listType !== 'followers') return;
    const pubkey = data.pubkey;
    if (!pubkey) return;
    const myPubkey = AuthService.getInstance().getCurrentUser()?.pubkey;
    if (data.listType === 'follows' && pubkey === myPubkey) {
      const def = FOCUS_DOMAINS.find(
        d => d.id === 'follows' && !this.hiddenIds.includes(d.id)
      );
      if (def) {
        void this.switchTo(def);
        return;
      }
    }
    void this.openDetachedDetail('user-list', `${data.listType}:${pubkey}`, {
      skipHistoryPush: true,
    });
  }

  /** Drawer closed (any way): tear the settings panel down. */
  private onSettingsClosed(): void {
    this.unmountTabPanels();
    this.stackSettingsBtn?.classList.remove('is-active');
    this.svSettingsBtn?.classList.remove('is-active');
    this.svSettingsBtn = null;
    this.settingsView?.destroy();
    this.settingsView = null;
    this.settingsHost?.remove();
    this.settingsHost = null;
    this.settingsFromSecondary = false;
    this.settingsDef = null;
  }

  /**
   * Focus navigation seam: hand a view type to the ACTIVE surface's
   * column (e.g. a note click in the timeline). When the active surface
   * declines (or nothing is focused), the domain that OWNS the view type
   * takes over: the focus switches to it (one morph) and the detail
   * opens there — e.g. a quoted-article click inside the timeline morphs
   * to the Articles object with the article already in the column.
   * Returns false only when no domain owns the type — the caller
   * (ViewNavigationController) then navigates the classic way.
   */
  handleFocusNav(viewType: string, param?: string): boolean {
    // A surface switch ends the auth flow (sidebar interaction while the
    // auth card is up) — drop the card.
    this.clearAuthView();
    if (this.activeId) {
      const surface = this.surfaces.get(this.activeId);
      if (surface?.view?.handleFocusNav?.(viewType, param)) return true;
    }
    if (this.morphing) return false;
    const def = FOCUS_DOMAINS.find(
      d => !this.hiddenIds.includes(d.id) && d.viewTypes?.includes(viewType)
    );
    if (!def) {
      // No visible owner: a hidden owner's detail renders DETACHED in the
      // active column (Phase 5 feature — not a dependency error), and so
      // do the OWNERLESS meta pages (About …) — the classic layer is
      // display:none under the shell, an unclaimed type would mount
      // invisibly. Only a miss with NO active host and no detached
      // factory falls through to the tripwire.
      const owner = FOCUS_DOMAINS.find(d => d.viewTypes?.includes(viewType));
      const detachedEligible =
        !!DETACHED_DETAILS[viewType] &&
        (!owner || this.hiddenIds.includes(owner.id));
      if (detachedEligible) {
        if (this.activeId) {
          // Fire-and-forget: the seam contract is sync; the component
          // factory imports lazily and swaps into the column when ready.
          void this.openDetachedDetail(viewType, param);
          return true;
        }
        // The start view has no focused column: the first visible object
        // takes the focus and hosts the detached page (the About link
        // rides the sidebar there too).
        const fallback = FOCUS_DOMAINS.find(
          d => !this.hiddenIds.includes(d.id) && d.createSurface
        );
        if (fallback) {
          void this.switchTo(fallback).then(() =>
            this.openDetachedDetail(viewType, param)
          );
          return true;
        }
      }
      if (owner && this.hiddenIds.includes(owner.id)) {
        reportDependencyError(
          'focus-stage:handleFocusNav',
          owner.id,
          `view type "${viewType}" (no active host for detached render)`
        );
      }
      return false;
    }
    if (!def.createSurface) return false;
    void this.switchTo(def, param ? { viewType, param } : { viewType });
    return true;
  }

  private createObject(def: FocusDomainDef): HTMLElement {
    const el = document.createElement('main');
    el.className = 'focus-content';
    el.dataset.domainId = def.id;
    // The hide affordance renders ALWAYS: blocked objects carry it as
    // disabled explanatory chrome (aria-disabled → styling + click
    // guard + the reason tooltip) — the STATE is set at build time, the
    // requirer-change loop below re-syncs it live.
    const hideBlocked = !canHideObject(
      def.id,
      FOCUS_DOMAINS.map(d => d.id),
      this.hiddenIds
    );
    el.innerHTML = `
      <button type="button" class="focus-content__hit">
        ${def.icon ? `<svg class="focus-content__icon"><use href="#${def.icon}"/></svg>` : ''}
        <span class="focus-content__label">${def.label}</span>
      </button>
      <button type="button" class="btn-v2 btn-v2--outline btn-v2--circle focus-content__move" data-focus-action="move" aria-label="${_('Reorder')}">
        <svg aria-hidden="true"><use href="#icon-move"/></svg>
      </button>
      <button type="button" class="btn-v2 btn-v2--outline btn-v2--circle focus-content__hide" data-focus-action="hide" aria-label="${_('Hide')}"${
        hideBlocked ? ' aria-disabled="true"' : ''
      }>
        <svg aria-hidden="true"><use href="#icon-eye-closed"/></svg>
      </button>
      <button type="button" class="btn-v2 btn-v2--outline btn-v2--circle focus-content__back" data-focus-action="back"
        hidden
        aria-label="${_('Back')}">
        <svg aria-hidden="true"><use href="#icon-back"/></svg>
      </button>
      <button type="button" class="btn-v2 btn-v2--outline btn-v2--circle focus-content__scroll-top" data-focus-action="scroll-top"
        hidden
        aria-label="${_('Scroll to top')}">
        <svg aria-hidden="true" class="focus-content__scroll-top-icon"><use href="#icon-back"/></svg>
      </button>
      ${DIODES[def.id] ?? ''}
      <div class="focus-content__content focus-content__content--${def.id}" data-focus-slot></div>
    `;
    // Touch: no hover — a long-press arms the circle (move/hide appear
    // and STAY, see touchArming.ts). The armed circle's tap disarms
    // instead of opening; the affordances' own click handlers pass.
    const touchArming = attachTouchArming(el);
    this.circleTouchArmings = this.circleTouchArmings.filter(a =>
      a.isConnected()
    );
    this.circleTouchArmings.push(touchArming);
    el.addEventListener('click', () => {
      if (touchArming.isArmed()) {
        touchArming.disarm();
        return;
      }
      void this.onObjectClick(def);
    });
    // Move handle: pointer drag reorders the circles (drop on another
    // circle swaps the two positions, persisted per account). The handle
    // click itself must never open the object.
    const moveBtn = el.querySelector(
      "[data-focus-action='move']"
    ) as HTMLElement;
    moveBtn.addEventListener('click', e => e.stopPropagation());
    moveBtn.addEventListener('pointerdown', e => {
      if (this.morphing) return;
      // Focused (FV): no circle drag — the stack content is fixed (trio +
      // widgets), ordering lives on the SV grid.
      if (this.activeId) return;
      this.startOrderDrag(e, def.id, el);
    });
    // Hide affordance (docs/todos/hidden-objects.md): removes the circle
    // from the grid AND unloads the object's code (RAM principle). The
    // event listener applies the change to the live grid — the click
    // itself stays optimistic (no await, no dialog).
    const hideBtn = el.querySelector(
      "[data-focus-action='hide']"
    ) as HTMLElement | null;
    hideBtn?.addEventListener('click', e => {
      e.stopPropagation();
      // Disabled state (dependency block or locked): the affordance is
      // explanatory chrome — the tooltip carries the why, no hide runs.
      if (hideBtn.getAttribute('aria-disabled') === 'true') return;
      if (this.morphing || def.id === this.activeId) return;
      // v2 eye candy (focusHideFlight.ts): the ED-b opens first, then a
      // clone of the circle flies into its compact chip. Pure overlay —
      // the hide itself below stays optimistic and unanimated.
      this.flyHideToEdb(def.id, el);
      hideObject(def.id);
    });
    // Action buttons (back + scroll-to-top): permanent residents of the
    // object root — wide re-parents them into the header row per header
    // mount, phone keeps them in place (the scroll-top floats top-right
    // via CSS). The surface reports detail state via the frame
    // (focusSurfaceFrame.setBackVisible bubbles 'focus:surface-back') —
    // the back follows the uniform rule (backCanAct): visible while a
    // detail replaces the list, or while the stack offers a step back.
    const backBtn = el.querySelector(
      "[data-focus-action='back']"
    ) as HTMLElement;
    el.addEventListener('focus:surface-back', e => {
      const detail = (e as CustomEvent<{ visible?: boolean }>).detail;
      // Every back button of this object — the header row's instance
      // and the fv-header's standard slot (rebuilt per phone swap, so
      // query fresh instead of holding a reference). The uniform back
      // rule decides (backCanAct): a detail open always shows it; a
      // list shows it while the stack offers a step back — except the
      // timeline list arrived from the SV (Close covers that step).
      el.querySelectorAll("[data-focus-action='back']").forEach(b => {
        (b as HTMLElement).hidden = !(
          (detail?.visible ?? false) ||
          this.backCanAct(def)
        );
      });
      if (
        !detail?.visible &&
        this.settingsDef?.id === def.id &&
        this.settingsFromSecondary
      ) {
        // The secondary detail closed (e.g. composer posted/cancelled):
        // its settings panel is state-specific — close the drawer with it.
        this.drawer?.close();
      }
      // Sync the scroll-to-top action with the swap (no scroll event
      // fires when a view replaces another): a fresh detail starts at
      // the top — hide; back on the list means its preserved scroll
      // position — resync (button reappears if the list stayed scrolled).
      const st = this.scrollTopState.get(def.id);
      if (st) {
        if (detail?.visible) {
          st.btn.hidden = true;
        } else {
          const slot = el.querySelector('[data-focus-slot]') as HTMLElement;
          st.source = this.findMainScroller(slot);
          st.btn.hidden = !(
            st.source && st.source.scrollTop > SCROLL_TOP_THRESHOLD
          );
        }
      }
      // The header variant follows the detail state on EVERY
      // breakpoint — the timeline header rides only the list state;
      // details (SNV, composer) and every other FV carry the generic
      // header. The surface's state is settled BEFORE the event (swap,
      // then setBackVisible) — the variant query in mountContentHeader
      // reads it synchronously.
      if (this.activeId === def.id) {
        this.mountContentHeader(el, def.id);
      }
    });
    // An async surface view landed after the header asked for its lead
    // (the action cell was built on an empty surface): one rebuild —
    // the lead hook now finds the view.
    el.addEventListener('focus:surface-header', () => {
      if (this.activeId === def.id) this.mountContentHeader(el, def.id);
    });
    backBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.objectBack(def);
    });

    // Scroll-to-top action: visible once the column's main scroller is
    // scrolled past the threshold, scrolls it back smooth on click. The
    // captured scroll listener reaches BOTH scroll models — the slot
    // itself (articles: the column scrolls) and internal scrollers
    // (social: the timeline scrolls inside the view) — scroll doesn't
    // bubble, but capture on the slot receives every descendant's event.
    const slot = el.querySelector('[data-focus-slot]') as HTMLElement;
    const scrollTopBtn = el.querySelector(
      "[data-focus-action='scroll-top']"
    ) as HTMLElement;
    const scrollTop = { btn: scrollTopBtn, source: null as HTMLElement | null };
    this.scrollTopState.set(def.id, scrollTop);
    slot.addEventListener(
      'scroll',
      e => {
        const t = e.target;
        if (!(t instanceof HTMLElement)) return;
        // Ignore stale events from views swapped out of the column (a
        // detached timeline keeps polling and scrolling) — only elements
        // currently IN the column drive the action.
        if (!slot.contains(t)) return;
        // Only the column's main scroller drives the action — the slot
        // itself, or a descendant scroller occupying most of the column
        // (social timeline). Small nested scrollers (dropdowns) don't.
        if (t !== slot && t.clientHeight < slot.clientHeight * 0.6) return;
        scrollTop.source = t;
        scrollTop.btn.hidden = t.scrollTop <= SCROLL_TOP_THRESHOLD;
      },
      true
    );
    scrollTopBtn.addEventListener('click', e => {
      e.stopPropagation();
      const t = scrollTop.source ?? this.findMainScroller(slot);
      t?.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Settings action (gear): opens the ED-b bottom drawer with THIS
    // Tooltips on every 30px control (nn-tooltip, shared popup portalled
    // to <body>). The aria-label texts already describe the actions —
    // reuse them. Disposers tracked for the destroy contract.
    const tips: Array<[string, HTMLElement | null]> = [
      [_('Reorder'), moveBtn],
      [_('Back'), backBtn],
      [_('Scroll to top'), scrollTopBtn],
    ];
    for (const [text, btn] of tips) {
      if (btn) this.tooltipDisposers.push(Tooltip.attach(btn, text));
    }
    // The hide affordance's tooltip is DYNAMIC (getter evaluated on
    // every show): the hide explanation while the object is hideable,
    // the dependency-graph block reason when it's disabled — requirer
    // hides flip the text with no re-attach.
    if (hideBtn) {
      this.tooltipDisposers.push(
        Tooltip.attach(hideBtn, () => this.hideAffordanceText(def.id))
      );
    }
    this.objects.set(def.id, el);
    return el;
  }

  /**
   * The hide affordance's tooltip text — evaluated on EVERY show (the
   * Tooltip getter contract): the hide explanation while the object is
   * hideable; locked ids their fixed reason; everything else the
   * requiring objects by label (the user's "hide X first" chain).
   */
  private hideAffordanceText(id: string): string {
    const label = FOCUS_DOMAINS.find(d => d.id === id)?.label ?? id;
    const reason = hideBlockReason(
      id,
      FOCUS_DOMAINS.map(d => d.id),
      this.hiddenIds
    );
    if (!reason) {
      return _(
        'Hide feature, it will be hidden and unloaded from the app memory. All background requests are stopped. You can unhide it in the Edge Drawer at the bottom.'
      );
    }
    if (reason.kind === 'locked') {
      return id === 'profile'
        ? _('The profile belongs to every login — it can’t be hidden.')
        : id === 'about'
          ? _('The legal information must stay reachable — it can’t be hidden.')
          : _('This object can’t be hidden.');
    }
    const requirers = reason.requirers
      .map(r => FOCUS_DOMAINS.find(d => d.id === r)?.label ?? r)
      .join(', ');
    return _(
      '%s can’t be hidden, because %s depends on it. If you want to hide it, hide %s first.',
      label,
      requirers,
      requirers
    );
  }

  /**
   * The column's main scroll container: the slot itself when it overflows
   * (articles), otherwise the first descendant that actually scrolls and
   * occupies most of the column (the social timeline's inner scroller).
   * Only called on open and click — never per scroll event.
   */
  private findMainScroller(slot: HTMLElement): HTMLElement | null {
    const scrollable = (n: Element): boolean => {
      const s = window.getComputedStyle(n);
      return (
        (s.overflowY === 'auto' || s.overflowY === 'scroll') &&
        (n as HTMLElement).scrollHeight > (n as HTMLElement).clientHeight
      );
    };
    if (scrollable(slot)) return slot;
    for (const d of slot.querySelectorAll('*')) {
      if (d instanceof HTMLElement && scrollable(d)) return d;
    }
    return null;
  }

  private async onObjectClick(def: FocusDomainDef): Promise<void> {
    if (this.morphing) return; // a morph is running — ignore stray clicks
    if (!def.createSurface) return; // placeholder domain, no surface yet
    // Active body — close lives on the control. NO detail-back here: this
    // handler sits on the OBJECT ROOT and receives every bubbled click
    // inside the focused view (composer textarea included) — a detail
    // step-back would kill the open composer mid-typing. The trio rows
    // (their own buttons, no object-root bubbling) own that behavior.
    if (this.activeId === def.id) return;
    await this.switchTo(def);
  }

  /**
   * Object-to-object switch (also the cross-object seam entry): swap
   * the focus to another domain in ONE morph — the old object shrinks
   * back to its circle while the new one grows into the column. The
   * optional handoff opens a detail on the new surface before the
   * morph, so the column lands on its final content (e.g. the quoted
   * article clicked inside the timeline). A `restore` state (history
   * sync) replaces the handoff: the surface re-derives its state from
   * the parsed URL instead of opening a fresh seam detail.
   */
  private async switchTo(
    def: FocusDomainDef,
    nav?: FocusHandoff,
    restore?: FocusUrlState
  ): Promise<void> {
    const el = this.objects.get(def.id);
    if (!el || !def.createSurface) return;
    if (this.activeId === def.id) {
      // Already focused: only the handoff matters (e.g. an article link
      // clicked while the Articles object is open).
      if (nav) {
        this.surfaces
          .get(def.id)
          ?.view?.handleFocusNav?.(nav.viewType, nav.param);
      }
      return;
    }
    await this.open(def, el, nav, restore);
  }

  private async open(
    def: FocusDomainDef,
    el: HTMLElement,
    nav?: FocusHandoff,
    restore?: FocusUrlState
  ): Promise<void> {
    // Popups of the object we're leaving (zap pills, pickers, menus) die
    // with it — central takedown, before the veto dialog so a claimed
    // slot never coexists with the leave flow (closeAllPopups doc).
    closeAllPopups();
    // Column content switches — object settings (ED-b) belong to the old
    // object and follow it out; the tab-open panels (Hidden Features,
    // log stream) too — they must not ride along into a focused view.
    if (this.settingsView || this.hiddenPanelView || this.logPanelView)
      this.drawer?.close();
    // Entering a focus closes the SV slide-in (the wrapper hosts the
    // sidebar on the start view): its is-open couples the dismiss
    // overlay via :has() — a dormant-but-still-open wrapper would
    // orphan the overlay on the target view.
    if (this.settingsOpen) this.toggleSettingsSidebar();
    // Object-to-object switch: capture the old object up front — it is
    // torn down inside the mutation phase below, so one FLIP pass
    // animates the old object back to its circle while the new one
    // grows into the column (no route detour through the home grid).
    const oldId = this.activeId !== def.id ? this.activeId : null;
    const oldEl = oldId ? this.objects.get(oldId) : undefined;
    const oldSurface = oldId ? this.surfaces.get(oldId) : undefined;
    // Close-intent veto on the object we're switching away from (e.g. a
    // dirty composer): the save-draft dialog decides — the view resumes
    // THIS switch via onDecided (the guard is waved through then).
    if (
      oldSurface?.view?.confirmClose?.(
        () => void this.switchTo(def, nav, restore)
      ) === false
    ) {
      return;
    }
    // A detached detail (Phase 5) belongs to the old host column — its
    // component dies before the teardown animates.
    if (oldId) this.closeDetachedDetail();

    this.morphing = true;
    this.activeId = def.id;
    // Focus-scoped machinery (2026-11-30): entering the circle starts
    // THIS object's machinery + its dependency chain (and silences the
    // previous object's). Awaited so the surface mounts with its runtime
    // and live data path already up.
    await applyFocusMachinery(def.id);
    // The hint is SV-only: entering a focus hides it (no persist — it
    // rides the next SV entry unless opted out).
    this.dismissSvHint(false);
    this.syncSettingsState();
    this.scheduleDrawerTabOcclusion();

    // Surface mounts BEFORE the morph: in document flow the column height
    // is its content height — the FLIP needs the laid-out final geometry.
    // A handoff detail is created first too (into the still-detached
    // frame), so the column grows with the final content instead of a
    // list that swaps away a moment later.
    const surface = await this.ensureSurface(def);
    if (this.activeId !== def.id) {
      this.morphing = false; // closed again while loading
      return;
    }
    if (restore) {
      // History sync (back/forward/deep-link): re-derive the surface's
      // state from the parsed URL. Same detached-frame caveat as the
      // handoff above — set the back action manually for detail states.
      try {
        await surface.view?.restoreState?.(restore);
        const backBtn = el.querySelector(
          "[data-focus-action='back']"
        ) as HTMLElement;
        if (backBtn)
          backBtn.hidden =
            restore.kind === 'list' && !Router.getInstance().canGoBack();
      } catch {
        if (!this.detached) surface.view?.syncUrl?.();
      }
    } else if (nav) {
      if (surface.view?.openDetail) {
        try {
          await surface.view.openDetail(nav.param);
          // The frame's setBackVisible event was dispatched while the
          // frame was still detached (handoff runs before appendChild) —
          // the object's back action is wired via that event, so set it
          // here.
          const backBtn = el.querySelector(
            "[data-focus-action='back']"
          ) as HTMLElement;
          if (backBtn) backBtn.hidden = false;
        } catch {
          // Handoff failed (e.g. detail import) — fall back to the list
          // and its URL instead of bricking the morph.
          surface.view?.syncUrl?.();
        }
      } else {
        // Object-root seam nav (no detail — e.g. 'tribes' from the TV
        // tab row): a deliberate object switch — the URL follows the
        // domain route like a circle click would (push: real step).
        if (surface.view?.syncUrl) surface.view.syncUrl();
        else if (def.route) pushFocusUrl(def.route);
      }
    }

    // Measure the TRUE before-geometry: the old object is still the
    // column, the new one still a circle. FLIP runs in every mode.
    const first = this.measureAll();

    // Mutation phase (one task — no paint in between): swap the focus.
    if (oldId) {
      if (oldSurface) {
        // Ephemeral surfaces (on-demand addon objects) die on switch —
        // leaving the object unloads the addon runtime.
        if (oldSurface.ephemeral) {
          oldSurface.view?.destroy?.();
          this.surfaces.delete(oldId);
        } else {
          oldSurface.view?.pause?.();
          // Handoff switch: the old object keeps its full state (list OR
          // detail) — back returns to exactly what the user came from.
          // Deliberate switches (circle click) reset it to the list.
          if (!nav) {
            oldSurface.view?.reset?.();
          }
        }
        oldSurface.detach();
      }
      // The old column is gone — reset its scroll-to-top action for a
      // clean reopen (same contract as close()).
      const oldSt = this.scrollTopState.get(oldId);
      if (oldSt) {
        oldSt.source = null;
        oldSt.btn.hidden = true;
      }
      if (oldEl) {
        oldEl.classList.remove('focus-content--active');
        oldEl.style.gridColumn = '';
      }
      this.teardownStacks();
    }

    const slot = el.querySelector('[data-focus-slot]') as HTMLElement;
    surface.attach(slot);
    surface.view?.resume?.();
    this.attachPullToRefresh(def, surface);
    el.classList.add('focus-content--active');
    this.grid.classList.add('is-focused');
    // The ONE sidebar places itself beside the object (the same element
    // that hosts the SV panel). FLIP in every mode; the mode decides
    // the column placement (desktop/tablet = beside the object, set
    // inside placeSidebar; phone = the aside is the slide-in drawer,
    // the object owns the only column).
    this.reparentSideStacks(def.id);
    // A reopened (cached) surface may already be scrolled — sync the
    // scroll-to-top action to the restored state.
    const st = this.scrollTopState.get(def.id);
    if (st) {
      st.source = this.findMainScroller(slot);
      st.btn.hidden = !(
        st.source && st.source.scrollTop > SCROLL_TOP_THRESHOLD
      );
    }

    // URL follows the restored state (in place, no history entry): a
    // handoff's detail set its own URL already; otherwise the surface
    // syncs — a preserved detail keeps its route — falling back to the
    // domain route. Circle clicks PUSH (a real history step); restores
    // no-op (pushUrl's same-path guard — the URL is already correct).
    // A hosted detached detail owns the URL — a deferred object open
    // must NOT clobber it with the domain route (the observed deep-link
    // redirect: list open, URL flipped to /timeline).
    if (!nav && !restore && !this.detached) {
      if (surface.view?.syncUrl) surface.view.syncUrl();
      else if (def.route) pushFocusUrl(def.route);
    }

    let morphDone: Promise<unknown> = Promise.resolve();
    if (first) {
      // Watchdog: an animation whose `finished` never settles (window
      // hidden / tab frozen mid-morph) must not stick `morphing` forever
      // — every later click would die on the guard. The race times out
      // silently; the animation itself keeps running (cosmetic only).
      let watchdog: number | undefined;
      morphDone = Promise.race([
        this.flipAll(first),
        new Promise<undefined>(r => {
          watchdog = window.setTimeout(r, MORPH_MS + 400);
        }),
      ]).finally(() => window.clearTimeout(watchdog));
    }

    await morphDone;
    if (this.activeId !== def.id) {
      this.morphing = false; // closed (e.g. resize) during the morph
      return;
    }
    this.morphing = false;
  }

  private close({ animate = true }: { animate?: boolean } = {}): void {
    if (!this.activeId) return;
    if (this.morphing && animate) return; // a morph is already running
    // Popups of the object we're closing (zap pills, pickers, menus) die
    // with it — central takedown (closeAllPopups doc).
    closeAllPopups();
    const def = FOCUS_DOMAINS.find(d => d.id === this.activeId);
    const el = def ? this.objects.get(def.id) : undefined;
    if (!def || !el) return;
    // Close-intent veto (e.g. the composer's unsaved-content guard): the
    // save-draft dialog decides — the view completes the leave by
    // calling back into close() (its closing flag then waves the guard
    // through). Back-button intent is vetoed separately (objectBack).
    if (
      this.surfaces
        .get(def.id)
        ?.view?.confirmClose?.(() => this.close({ animate })) === false
    ) {
      return;
    }
    // A detached detail (Phase 5) dies with its host column.
    this.closeDetachedDetail();
    // Object settings (ED-b) die with their object.
    if (this.settingsView) this.drawer?.close();

    // Capture the focused geometry FIRST (content still mounted): in
    // document flow the column height is its content — after the surface
    // detaches, the box collapses and the morph-back would start from a
    // sliver. FLIP runs in every mode.
    const first = animate ? this.measureAll() : null;

    // Detach the surface first: the view pauses, its element is kept
    // cached so reopening does not refetch everything. The surface
    // returns to its list state — reopening never shows a stale detail.
    // Ephemeral surfaces (on-demand addon objects) are destroyed and
    // evicted instead — leaving the object unloads the addon runtime.
    const surface = this.surfaces.get(def.id);
    if (surface) {
      if (surface.ephemeral) {
        surface.view?.destroy?.();
        this.surfaces.delete(def.id);
      } else {
        surface.view?.pause?.();
        surface.view?.reset?.();
      }
      surface.detach();
    }
    // The column is gone — reset the scroll-to-top action for a clean
    // reopen (hidden until the user scrolls again).
    const st = this.scrollTopState.get(def.id);
    if (st) {
      st.source = null;
      st.btn.hidden = true;
    }

    el.classList.remove('focus-content--active');
    this.grid.classList.remove('is-focused');
    el.style.gridColumn = '';
    this.activeId = null;
    // Focus-scoped machinery: leaving the focus silences everything —
    // runtimes unload, live services stop, sockets idle down.
    void applyFocusMachinery(null);
    this.syncSettingsState();
    this.scheduleDrawerTabOcclusion();
    // Back to the home grid URL (no-op when already there). PUSH: the
    // grid is a state of its own — back from it returns to the object.
    pushFocusUrl(HOME_ROUTE);
    this.teardownStacks();
    this.teardownPullToRefresh();
    // Back in the SV — the hint rides every SV entry (unless opted out).
    this.maybeShowSvHint();
    if (!first) return; // no-animate: plain class flip

    // FLIP back: focused geometry → circle geometry.
    this.morphing = true;
    void this.flipAll(first).then(() => {
      this.morphing = false;
    });
  }

  /**
   * Pointer drag on a circle's move handle (grid state only — never while
   * a domain is focused or a morph runs). The circle follows the cursor
   * visually; the circle under the pointer is highlighted as the drop
   * target. Dropping on another circle swaps the two ids in the stored
   * order and persists it. A few pixels of dead zone keep a shaky click
   * from becoming a drag.
   */
  /**
   * Shared translate-drag mechanics (SV order drag ↔ whole-stack drag):
   * pointerdown → 6px dead zone → the element rides the cursor via
   * transform (its grid slot stays occupied — no mid-drag reflow); the
   * hit test drives the drop highlight; pointerup commits via `onDrop`.
   * Listeners live on window (move/up/cancel) and are removed in cleanup.
   */
  private startTranslateDrag(opts: {
    e: PointerEvent;
    /** The translated element. */
    el: HTMLElement;
    /** Once when the dead zone is crossed (drag classes on). */
    onDragStart: () => void;
    /** Cleanup side of `onDragStart` (classes off). */
    onDragEnd: () => void;
    /** Drop target under the pointer, or null. */
    hitTest: (x: number, y: number) => HTMLElement | null;
    /** Highlight handoff: next replaces prev (also null/null at cleanup). */
    onTargetChange?: (
      next: HTMLElement | null,
      prev: HTMLElement | null
    ) => void;
    /** Drop commit — called after cleanup with the last target. */
    onDrop: (target: HTMLElement | null) => void;
  }): void {
    const el = opts.el;
    opts.e.stopPropagation();
    opts.e.preventDefault(); // no text selection / native drag while moving
    const startX = opts.e.clientX;
    const startY = opts.e.clientY;
    let dragging = false;
    let target: HTMLElement | null = null;

    const onMove = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        dragging = true;
        // pointer-events off: the translated element must not shadow the
        // drop target in elementFromPoint.
        opts.onDragStart();
      }
      el.style.transform = `translate(${ev.clientX - startX}px, ${ev.clientY - startY}px)`;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      const next = hit ? opts.hitTest(ev.clientX, ev.clientY) : null;
      if (next !== target) {
        opts.onTargetChange?.(next, target);
        target = next;
      }
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cleanup);
      el.style.transform = '';
      opts.onDragEnd();
      // Clear the last target's highlight (same job the per-drag cleanup
      // did before the helper existed).
      opts.onTargetChange?.(null, target);
    };
    const onUp = (): void => {
      const t = target;
      cleanup();
      opts.onDrop(t);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cleanup);
  }

  private startOrderDrag(
    e: PointerEvent,
    dragId: string,
    el: HTMLElement
  ): void {
    if (this.activeId || this.morphing) return;
    this.startTranslateDrag({
      e,
      el,
      onDragStart: () => el.classList.add('is-drag-source'),
      onDragEnd: () => el.classList.remove('is-drag-source'),
      hitTest: (x, y) => {
        const hit = document.elementFromPoint(x, y);
        const obj = hit?.closest('[data-domain-id]') as HTMLElement | null;
        return obj && obj !== el && obj.dataset.domainId ? obj : null;
      },
      onTargetChange: (next, prev) => {
        prev?.classList.remove('is-drop-target');
        next?.classList.add('is-drop-target');
      },
      onDrop: t => {
        const dropId = t?.dataset.domainId;
        if (dropId) this.swapOrder(dragId, dropId);
      },
    });
  }

  // ========== FV side-stack widgets (v2) ==========

  /**
   * The widget switch in the Live Streams object flipped: place the
   * widget immediately (default spot) or remove its host — while stacks
   * exist. Without stacks the next focus picks the setting up anyway.
   */
  private onWidgetToggle(enabled: boolean): void {
    this.setWidgetAvailable('live-streams', enabled);
    if (!enabled) {
      // Widget gone: release the runtime unless another always-on reason
      // remains (background pin — the guard lives in
      // live-streams/index.ts isLiveStreamsAutoLoaded).
      void AddonLoader.getInstance().deactivateOnDemand('live-streams');
    }
  }

  /**
   * A widget's availability flipped (setting toggle, background pin):
   * place it immediately (default spot) or remove its host — while
   * stacks exist. Without stacks the next focus picks the state up.
   */
  private setWidgetAvailable(id: string, available: boolean): void {
    if (available) {
      this.placeWidgets();
      return;
    }
    const entry = this.widgetHosts.get(id);
    if (!entry) return;
    entry.widget.setFocusHost(null);
    entry.host.remove();
    this.widgetHosts.delete(id);
  }

  /**
   * Live flag snapshot for the widget gate (the store reads stay here —
   * the reconcile module stays pure).
   */
  private widgetGateDeps(): WidgetGateDeps {
    return {
      hidden: this.hiddenIds,
      liveStreams: {
        enabled: isLiveStreamsEnabled(),
        sidebarWidget: isLiveStreamsSidebarWidget(),
        backgroundPin: hasLiveStreamsBackgroundPin(),
      },
      nostrMajlis: getNostrMajlisSettings(),
      btcPrice: {
        enabled: isBtcPriceEnabled(),
        sidebarWidget: isBtcPriceSidebarWidget(),
      },
      trending: {
        enabled: isTrendingEnabled(),
        sidebarWidget: isTrendingSidebarWidget(),
      },
      walletBalance: {
        connected: NWCService.getInstance().isConnected(),
      },
      // Sticky single-shot service state — once a newer deployment is
      // detected this stays true for the tab's lifetime.
      webUpdate: {
        available: WebUpdateCheck.getInstance().isUpdateAvailable(),
      },
      // Live per-account read at every resolve pass — after a login
      // (remountWidgets) the NEW account's dismissal state decides.
      whatsNew: { dismissed: isWhatsNewDismissed(__APP_VERSION__) },
    };
  }

  /** Which addon runtime backs a widget id. */
  private addonOfWidget(id: string): string {
    if (id === 'nostr-majlis' || id === 'nostr-majlis-quran') {
      return 'nostr-majlis';
    }
    if (id === 'btc-price') return 'btc-price';
    if (id === 'wallet-balance') return 'wallet-balance';
    if (id === 'trending') return 'trending';
    return 'live-streams';
  }

  /**
   * The widget instance for a registered widget id — or null when its
   * runtime is not loaded yet (login race). The widget's enabled flag is
   * an always-on reason, so on first miss the runtime is loaded on
   * demand and the stacks re-applied as soon as it is up.
   */
  private widgetFor(id: string): FocusWidgetLike | null {
    // Entitlement gate (Inventory Principle): flags OFF or domain hidden
    // contribute no widget — and their runtimes must not be ensure-loaded
    // by a widget miss either (no zombie runtime whose widget never
    // renders).
    if (!widgetAllowed(id, this.widgetGateDeps())) return null;
    // Core chrome first: web-update and whats-new have NO addon runtime.
    // This branch MUST precede the addon path — addonOfWidget's unknown-id
    // fallthrough ('live-streams') would otherwise ensure-load an
    // unrelated addon on every resolve miss.
    if (id === 'whats-new') {
      if (!this.whatsNewWidget) {
        this.whatsNewWidget = new WhatsNewSidebarWidget();
      }
      return this.whatsNewWidget;
    }
    if (id === 'web-update') {
      if (!this.webUpdateWidget) {
        this.webUpdateWidget = new WebUpdateBannerWidget();
      }
      return this.webUpdateWidget;
    }
    const addonId = this.addonOfWidget(id);
    const loader = AddonLoader.getInstance();
    const runtime = loader.getRuntime<
      AddonRuntime & {
        widget: FocusWidgetLike | null;
        miniPlayer?: FocusWidgetLike | null;
        quranWidget?: FocusWidgetLike | null;
      }
    >(addonId);
    if (runtime) {
      if (addonId === 'nostr-majlis') {
        return id === 'nostr-majlis-quran'
          ? (runtime.quranWidget ?? null)
          : (runtime.widget ?? null);
      }
      return id === 'live-streams-mini-player'
        ? (runtime.miniPlayer ?? null)
        : (runtime.widget ?? null);
    }
    void loader.ensureLoaded(addonId).then(() => {
      this.reapplyWidgets();
    });
    return null;
  }

  /**
   * Mount the activated widgets into the sidebar's widgets section —
   * their PERMANENT home (the single aside; below the object's primary
   * action row).
   */
  /** One resolution pass over every widget id (fires the ensure-load on
   * misses — the side effect lives here, not in the pure reconcile). */
  private resolveWidgets(): Map<string, FocusWidgetLike | null> {
    const resolved = new Map<string, FocusWidgetLike | null>();
    for (const id of this.widgetOrder) resolved.set(id, this.widgetFor(id));
    return resolved;
  }

  /** The stored widget instances, keyed by widget id. */
  private storedWidgets(): Map<string, FocusWidgetLike> {
    const stored = new Map<string, FocusWidgetLike>();
    for (const [id, entry] of this.widgetHosts) stored.set(id, entry.widget);
    return stored;
  }

  private placeWidgets(): void {
    const home = this.widgetsHome();
    if (!home) return;
    const actions = reconcileWidgetHosts(
      this.widgetOrder,
      this.resolveWidgets(),
      this.storedWidgets()
    );
    for (const action of actions) {
      if (action.kind !== 'mount') continue;
      const host = this.createWidgetHost(action.id);
      home.appendChild(host);
      this.widgetHosts.set(action.id, { widget: action.widget, host });
      action.widget.setFocusHost(host);
    }
    this.applyWidgetOrderToDom(home);
  }

  /** Re-insert the mounted hosts at their persisted slot order. */
  private reapplyWidgets(): void {
    const home = this.widgetsHome();
    if (!home) return;
    this.applyWidgetOrderToDom(home);
    // Mount widgets that became available in the meantime (widgetFor
    // fires ensureLoaded on the first miss; its guard skips ids that
    // already have a host).
    this.placeWidgets();
  }

  /** Mirror the persisted widget order into the slot DOM. */
  private applyWidgetOrderToDom(home: HTMLElement): void {
    for (const id of this.widgetOrder) {
      const entry = this.widgetHosts.get(id);
      if (entry) home.appendChild(entry.host);
    }
  }

  /**
   * Re-resolve every mounted widget against its CURRENT runtime instance.
   * The account-switch addon re-init (destroy + init) replaces all widget
   * objects while the hosts keep pointing at the destroyed ones — without
   * this, slots stay empty after a fresh login until an unrelated toggle
   * re-triggers placement. Also drops hosts whose widget no longer exists
   * under the new account (mirrors a toggle-off).
   */
  private remountWidgets(): void {
    const home = this.widgetsHome();
    if (!home) return;
    const actions = reconcileWidgetHosts(
      this.widgetOrder,
      this.resolveWidgets(),
      this.storedWidgets()
    );
    for (const action of actions) {
      if (action.kind === 'drop') {
        this.setWidgetAvailable(action.id, false);
        continue;
      }
      if (action.kind === 'rebind') {
        const entry = this.widgetHosts.get(action.id);
        if (!entry) continue;
        entry.widget = action.widget;
        action.widget.setFocusHost(entry.host);
        continue;
      }
      const host = this.createWidgetHost(action.id);
      home.appendChild(host);
      this.widgetHosts.set(action.id, { widget: action.widget, host });
      action.widget.setFocusHost(host);
    }
    this.applyWidgetOrderToDom(home);
  }

  /** Where the widget hosts live: the single aside's widgets section —
   * the same nodes in every surface/mode. */
  /** Where the widget hosts live: the single aside's widgets section —
   * the same nodes in every surface/mode. */
  private widgetsHome(): HTMLElement | null {
    return this.stackAside
      ? this.stackSection(this.stackAside, 'widgets')
      : null;
  }

  /** The widget's stage slot: a plain wrapper — the widget mounts its
   * DOM via setFocusHost; placement is fixed (no drag handles). */
  private createWidgetHost(id: string): HTMLElement {
    const host = document.createElement('div');
    host.className = 'focus-widget-slot';
    host.dataset.focusWidget = id;
    return host;
  }

  /** Swap two ids in the stored order, persist, re-apply the grid order. */
  private swapOrder(a: string, b: string): void {
    if (a === b) return;
    const ia = this.order.indexOf(a);
    const ib = this.order.indexOf(b);
    if (ia < 0 || ib < 0) return;
    const idA = this.order[ia];
    const idB = this.order[ib];
    if (idA === undefined || idB === undefined) return;
    this.order[ia] = idB;
    this.order[ib] = idA;
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.FOCUS_UI_ORDER,
      this.order
    );
    this.applyOrderToGrid();
    // Any persisted order deviates from the default by definition.
    this.syncResetOrderVisibility();
  }

  /**
   * "Restore default order" only earns its place while the current order
   * actually deviates from the registry default — hidden while identical
   * (the button would be a no-op there).
   */
  private syncResetOrderVisibility(): void {
    const hidden =
      this.activeId !== null ||
      this.order.join(',') === FOCUS_DOMAINS.map(d => d.id).join(',');
    // The SV header's link carries the gate (SV-only, order must deviate
    // — otherwise the link would be a no-op).
    if (this.svResetOrderBtn) this.svResetOrderBtn.hidden = hidden;
  }

  /** "Restore default order": drop the persisted circle order — the next
   * loadOrder() falls back to the registry order — and mirror it into
   * the grid (no-op while an object is active or morphing, same guard
   * as swapOrder). Shared by the settings slide-in button and the SV
   * header link. */
  private resetCircleOrder(): void {
    PerAccountLocalStorage.getInstance().remove(StorageKeys.FOCUS_UI_ORDER);
    this.order = this.loadOrder();
    this.applyOrderToGrid();
    // Default order restored — both controls hide themselves.
    this.syncResetOrderVisibility();
  }

  /** Mirror the stored order into the grid DOM (grid state only). */
  private applyOrderToGrid(): void {
    if (this.activeId || this.morphing) return;
    for (const id of this.order) {
      const circle = this.objects.get(id);
      if (circle) this.grid.appendChild(circle);
    }
  }

  /**
   * ONE sidebar element in every mode (built once at boot, never
   * rebuilt): wide (768+) places it beside the focused object, phone
   * leaves placement to CSS (the same element becomes the slide-in
   * drawer). Navigation lives on the start view, the FV carries one
   * widget column only.
   */
  private reparentSideStacks(activeId: string): void {
    const mode = this.stageMode();
    this.lastStageMode = mode;
    this.placeSidebar(activeId, mode);
  }

  /**
   * Place the ONE sidebar for a focus: the element moves into the grid
   * beside the object — its sections are ALL shared (widgets, trio,
   * ui-settings, inspectors, meta), the same nodes the SV panel just
   * showed. The per-object chrome (gear, feed dropdowns, write action,
   * exit) lives in the CONTENT column's header row instead — the
   * sidebar has no object-specific section at all. All other circles
   * stay in the grid, hidden by CSS while focused — navigation lives
   * on the start view (X → grid → circle). Wide places the sidebar
   * RIGHT of the focused object (fixed layout); phone turns the same
   * aside into the slide-in drawer via CSS.
   */
  private placeSidebar(activeId: string, mode: FocusStageMode): void {
    const aside = this.stackAside;
    if (!aside) return;
    const active = this.objects.get(activeId) as HTMLElement;
    // The content column's chrome — the variant build (timeline header
    // vs generic one; dropdown guests back first — the old observer
    // disconnects, a fresh one re-portals below).
    this.mountContentHeader(active, activeId);
    // The trio rows stay visible in EVERY focus — the active domain's
    // row too (user decision 2026-11-25: the trio never self-hides; the
    // row is the constant exit/entry back into the view). Only HIDDEN
    // domains lose their rows (hidden objects stilllegung).
    for (const [id, row] of this.trioRows) {
      row.hidden = this.hiddenIds.includes(id);
    }
    // Wide placement follows the sidebar-side preference (content first,
    // sidebar right of it by default). On phone it is cleared again
    // below — the aside is out of flow there (fixed drawer) and stale
    // inline columns would leak into the single-column grid.
    aside.style.gridColumn = this.sidebarSide === 'right' ? '2' : '1';
    active.style.gridColumn = this.sidebarSide === 'right' ? '1' : '2';
    if (this.sidebarSide === 'right') {
      this.grid.insertBefore(aside, active.nextSibling);
    } else {
      this.grid.insertBefore(aside, active);
    }
    if (mode === 'phone') {
      aside.style.gridColumn = '';
      active.style.gridColumn = '';
      // The drawer chrome rides the aside itself: overlay at the stage
      // root (the aside lives inside the grid — no sibling slot there),
      // swipe dismiss bound for the focus's lifetime.
      this.stackDismiss?.();
      // Heal any stale drawer-open classes the aside carried across a
      // focus/tier change (is-open set on the SV, where the tab toggle is
      // a class-only no-op) — the state flag below is the truth.
      if (!this.sidebarOpen) {
        aside.classList.remove('is-open');
        this.root.classList.remove('is-stack-open');
      }
      this.sidebarOpen = false;
      // The dormant wrapper must not stay is-open either — its :has()
      // coupling would keep the dismiss overlay alive over the target
      // view with no visible drawer beside it.
      if (this.settingsOpen) this.toggleSettingsSidebar();
      this.stackDismiss = this.attachSidebarDismiss(
        aside,
        () => this.sidebarSide,
        () => this.sidebarOpen,
        () => {
          if (this.sidebarOpen) this.toggleStackDrawer();
        },
        this.root
      );
      // Left-edge swipe OPENS the drawer (phone): thumb from the left
      // screen rim rightward — v1 thresholds (50px, horizontal-dominant),
      // no 1:1 follow. The drawer side follows the persisted preference
      // (default left), so the swipe mirrors it (rim = drawer side).
      // Torn down with the same lifetime as
      // the dismiss gestures (chain into the stackDismiss disposer).
      let edgeStartX = 0;
      let edgeStartY = 0;
      const EDGE_ZONE_PX = 24;
      const onEdgeTouchStart = (e: TouchEvent): void => {
        const touch = e.touches[0];
        if (!touch) return;
        edgeStartX = touch.clientX;
        edgeStartY = touch.clientY;
      };
      const onEdgeTouchEnd = (e: TouchEvent): void => {
        if (this.sidebarOpen || this.stageTier() !== 'phone') return;
        const touch = e.changedTouches[0];
        if (!touch) return;
        const dx = touch.clientX - edgeStartX;
        const dy = touch.clientY - edgeStartY;
        // The swipe starts at the rim the drawer sits on and moves
        // inward — left drawer: left rim rightward; right drawer (user
        // preference): right rim leftward. Mirrors the persisted side.
        const fromLeft = this.sidebarSide === 'left';
        const nearRim = fromLeft
          ? edgeStartX <= EDGE_ZONE_PX
          : window.innerWidth - edgeStartX <= EDGE_ZONE_PX;
        const inward = fromLeft ? dx >= 50 : dx <= -50;
        if (!nearRim || !inward || Math.abs(dx) <= Math.abs(dy)) {
          return;
        }
        this.toggleStackDrawer();
      };
      document.addEventListener('touchstart', onEdgeTouchStart, {
        passive: true,
      });
      document.addEventListener('touchend', onEdgeTouchEnd, {
        passive: true,
      });
      const dismissDisposer = this.stackDismiss;
      this.stackDismiss = () => {
        dismissDisposer?.();
        document.removeEventListener('touchstart', onEdgeTouchStart);
        document.removeEventListener('touchend', onEdgeTouchEnd);
      };
    }
    // The SV wrapper dormants while its aside plays the FV column.
    this.settingsSidebar?.classList.add('is-dormant');
    aside.scrollTop = 0;
  }

  /** The sidebar's fundamental sections, in fixed order — ALL shared
   * (no object-specific section: the per-object chrome lives in the
   * focused column's header row, see mountContentHeader). */
  private mountStackSections(stack: HTMLElement): void {
    for (const name of [
      'widgets',
      'notifiers',
      'ui-settings',
      'inspectors',
      'meta',
    ]) {
      const section = document.createElement('section');
      section.className = name;
      section.dataset.stackSection = name;
      stack.appendChild(section);
    }
  }

  /** A fundamental section of the sidebar by name. */
  private stackSection(stack: HTMLElement, name: string): HTMLElement {
    return stack.querySelector(`[data-stack-section="${name}"]`) as HTMLElement;
  }

  /**
   * The FV layout mode, read from the stage's own CSS pseudo-element
   * (.focus-stage::after — media-query-driven, see FocusStageMode). CSS
   * is the single source of truth; JS never measures the viewport itself.
   */
  private stageMode(): FocusStageMode {
    return this.stageTier() === 'tablet' ? 'tablet' : 'phone';
  }

  /**
   The raw sentinel tier ('phone' | 'tablet' | 'desktop'). NOTE: the
   * stage's phone mode covers BOTH the phone and the desktop tier —
   * the desktop header chrome (the timeline back) keys off THIS, not
   * off stageMode.
   */
  private stageTier(): 'phone' | 'tablet' | 'desktop' {
    return getComputedStyle(this.root, '::after').content.replace(
      /['"]/g,
      ''
    ) as 'phone' | 'tablet' | 'desktop';
  }

  /**
   * The html::after sentinel tier ('phone' | 'tablet' | 'desktop') —
   * documentElement is ALWAYS attached, so this reads correctly even
   * during mount(), while the stage root itself is still detached (the
   * stage's own ::after reads empty then — the boot-order trap).
   */
  private htmlTier(): 'phone' | 'tablet' | 'desktop' {
    return getComputedStyle(
      document.documentElement,
      '::after'
    ).content.replace(/['"]/g, '') as 'phone' | 'tablet' | 'desktop';
  }

  /**
   * Default sidebar side: phone starts LEFT (thumb reach + edge-swipe
   * open), every wider tier starts RIGHT. Only the FIRST boot reads
   * this — once stored, the user's choice wins everywhere (the switch
   * persists it per account).
   */
  private defaultSidebarSide(): 'left' | 'right' {
    return this.htmlTier() === 'phone' ? 'left' : 'right';
  }

  /** Sidebar side switched (ui-settings): the stage-root class drives
   * every surface via CSS — FV grid columns, phone drawer edge, SV
   * slide-in edge, section alignment. Only the wide grid's inline
   * columns need a DOM re-place while a focus is open. */
  /**
   * SV hint bubble: how to move/hide the circles (long-press on touch
   * tiers, hover on desktop). Rides EVERY SV entry until the user opts
   * out via the "Don't show again" checkbox (per account); the close
   * button dismisses only the current visit.
   */
  private maybeShowSvHint(): void {
    if (this.svHintEl) return;
    // No SV hint on auth/onboarding routes — the card owns the stage and
    // the circles it explains are hidden. Route check (not slot check):
    // at mount time the slot is still empty, the auth screen renders
    // after the Router's unauthenticated redirect.
    if (AUTH_ROUTES.has(Router.getInstance().getCurrentPath())) return;
    if (
      PerAccountLocalStorage.getInstance().get<boolean>(
        StorageKeys.FOCUS_UI_SV_HINT_DONT_SHOW,
        false
      )
    ) {
      return;
    }
    // Touch decision via the html::after sentinel: the STAGE sentinel
    // has only 2 tiers (phone/tablet ≥768 — 'desktop' never occurs), so
    // a desktop browser read 'tablet' and got the long-press text.
    const touch = this.htmlTier() !== 'desktop';
    const hint = document.createElement('div');
    hint.className = 'nn-tooltip focus-sv-hint';
    hint.innerHTML = `
      <div class="nn-tooltip__header">
        <h2 class="h4">${_('Hint')}</h2>
        <button type="button" class="btn-v2 btn-v2--outline btn-v2--circle focus-sv-hint__close" data-sv-hint-close aria-label="${_('Close')}">
          <svg aria-hidden="true"><use href="#icon-close"/></svg>
        </button>
      </div>
      <p class="focus-sv-hint__text">${
        touch
          ? _(
              'To move a circle to another position or unload it from memory, long-press the circle. The hide and move buttons will appear.'
            )
          : _(
              'To move a circle to another position or unload it from memory, hover over the circle. The hide and move buttons appear.'
            )
      }</p>
      <label class="nn-checkbox focus-sv-hint__dontshow">
        <input type="checkbox" data-sv-hint-dontshow />
        <span>${_("Don't show again")}</span>
      </label>
    `;
    // The checkbox only STAGES the opt-out — the close button decides:
    // checked → never again, unchecked → this visit only.
    hint
      .querySelector('[data-sv-hint-close]')
      ?.addEventListener('click', () => {
        const dontShow = hint.querySelector<HTMLInputElement>(
          '[data-sv-hint-dontshow]'
        );
        this.dismissSvHint(!!dontShow?.checked);
      });
    this.root.appendChild(hint);
    this.svHintEl = hint;
  }

  /** Remove the SV hint; `permanent` also stores the opt-out flag. */
  private dismissSvHint(permanent: boolean): void {
    if (permanent) {
      PerAccountLocalStorage.getInstance().set(
        StorageKeys.FOCUS_UI_SV_HINT_DONT_SHOW,
        true
      );
    }
    this.svHintEl?.remove();
    this.svHintEl = null;
  }

  private applySidebarSide(side: 'left' | 'right'): void {
    this.sidebarSide = side;
    this.root.classList.toggle('is-sidebar-left', side === 'left');
    const stack = this.stackAside;
    if (!stack || this.stageMode() !== 'tablet' || !this.activeId) return;
    const active = this.objects.get(this.activeId) as HTMLElement;
    stack.style.gridColumn = side === 'right' ? '2' : '1';
    active.style.gridColumn = side === 'right' ? '1' : '2';
    if (side === 'right') this.grid.insertBefore(stack, active.nextSibling);
    else this.grid.insertBefore(stack, active);
  }

  /**
   * The phone-era nav sidebar: a fixed slide-in panel at the left screen
   * edge holding the single side stack (round 1: handle click toggles —
   * no drag-to-close; the EdgeDrawer marble painter is vertical-only, a
   * left-edge variant is fine-tuning). Mounted lazily while a focus is
   * active in phone mode, removed with the stacks on close. Listeners
   * die with the element (same lifecycle as the stack tools).
   */
  /** Phone drawer: the aside IS the slide-in (CSS mode switch, see
   * aside.focus-sidebar tablet-down) — the riding tab (and the swipe
   * dismiss) only toggle the state class. */
  private toggleStackDrawer(): void {
    if (!this.stackAside) return;
    this.sidebarOpen = !this.sidebarOpen;
    this.stackAside.classList.toggle('is-open', this.sidebarOpen);
    // The stage-root class moves the riding tab with the drawer (pure
    // CSS, same transition — the tab never desyncs from the panel).
    this.root.classList.toggle('is-stack-open', this.sidebarOpen);
    this.drawerHandle?.setAttribute('aria-expanded', String(this.sidebarOpen));
    this.drawerHandle?.setAttribute(
      'aria-label',
      this.sidebarOpen ? _('Close navigation') : _('Open navigation')
    );
    // Re-evaluate the overlap guard: open, the tab rides the panel rim
    // (never occluded); closed, content may sit under the rim again.
    this.scheduleDrawerTabOcclusion();
  }

  /**
   * Occlusion guard for the drawer tab: the fixed mid-rim tab must never
   * sit on an .isl action row — it would eat the row's taps AND block
   * scrolling exactly there (long note, reply button under the tab).
   * While an .isl button/link intersects the tab rect the tab drops out
   * (same 10% dim as the composer typing rule, plus click-through);
   * scrolled away, it returns. The composer textarea keeps its own
   * :focus dim (pure CSS). Hit-tested via elementsFromPoint — no
   * per-frame rect walks over the whole feed.
   */
  private syncDrawerTabOcclusion(): void {
    const tab = this.drawerHandle;
    if (!tab) return;
    let occluded = false;
    if (!this.sidebarOpen) {
      const t = tab.getBoundingClientRect();
      if (t.width > 0 && t.height > 0) {
        const ys = [
          t.top + t.height * 0.25,
          t.top + t.height * 0.5,
          t.top + t.height * 0.75,
        ];
        outer: for (const y of ys) {
          for (const x of [t.left + 4, t.right - 4]) {
            for (const el of document.elementsFromPoint(x, y)) {
              if (
                el.matches('button, a[href]') &&
                el.closest('.isl') &&
                !el.closest('[data-focus-drawer-tab]')
              ) {
                occluded = true;
                break outer;
              }
            }
          }
        }
      }
    }
    tab.classList.toggle('is-occluded', occluded);
  }

  /** rAF-coalesced occlusion re-check (scroll fires per frame). */
  private scheduleDrawerTabOcclusion(): void {
    if (this.drawerTabOcclusionRaf) return;
    this.drawerTabOcclusionRaf = requestAnimationFrame(() => {
      this.drawerTabOcclusionRaf = 0;
      this.syncDrawerTabOcclusion();
    });
  }

  /** Mount the timeline header (the .fv-header-timeline, THE
   * exception — only the social object's list state, on every
   * breakpoint) and home it ABOVE the surface slot — row 1 of the
   * focused column's grid, in flow (no fixed, no padding reserve
   * anywhere). Two rows, one base gap: row 1 the tools (exit +
   * refresh pill + scroll-to-top as portaled guests), row 2 the object
   * chrome (filled by the variant build in mountContentHeader). The
   * drawer has its own riding tab (see drawerHandle). */
  private mountTimelineHeader(active: HTMLElement): void {
    if (!this.timelineHeader) {
      const bar = document.createElement('div');
      bar.id = 'fv-header-timeline';
      bar.className = 'fv-header-timeline';
      // In the column now — clicks must never reach the grid (no object
      // opens underneath).
      bar.addEventListener('click', ev => ev.stopPropagation());
      this.timelineHeader = bar;
    }
    const bar = this.timelineHeader;
    // One sticky block, TWO rows: row 1 = the standard fv-header
    // (mountFvHeader prepends it), row 2 = the object row rebuilt here —
    // the split: the surface's feed dropdowns left, the refresh pill
    // right (cells filled by the variant build in mountContentHeader).
    bar.replaceChildren();
    const objectRow = document.createElement('div');
    objectRow.className = 'fv-header-timeline__object l-row--split';
    objectRow.setAttribute('data-fv-header-timeline-object', '');
    const refreshCell = document.createElement('div');
    refreshCell.className = 'fv-header-timeline__refresh';
    objectRow.appendChild(refreshCell);
    bar.appendChild(objectRow);
    this.timelineHeaderObjectRow = objectRow;
    this.timelineHeaderTools = refreshCell;
    // (Re-)home above the surface slot — row 1 of the column grid.
    const slot = active.querySelector('[data-focus-slot]') as HTMLElement;
    slot?.insertAdjacentElement('beforebegin', bar);
  }

  /**
   * Move the focused surface's refresh controls into the timeline
   * header's RIGHT split cell: the new-notes pill and — when the
   * surface has one — the stuck-polling look-for-notes link (mutually
   * exclusive states). The scroll-to-top does NOT ride here anymore —
   * the fv-header's nav slot owns it. Element moves keep every listener
   * wired; the originals are remembered for teardown.
   */
  private portalTimelineHeaderControls(activeId: string): void {
    if (!this.timelineHeader) return;
    const host = this.objects.get(activeId);
    if (!host) return;
    // Scope the search to the surface's content slot: the timeline header
    // lives INSIDE the host subtree, so a plain host.querySelector would
    // re-find the already-portaled (stale, destroyed timeline's) guest
    // instead of the rebuilt surface's fresh one — the parent check then
    // skipped the move and the live link stayed stranded in its surface.
    const scope =
      (host.querySelector('[data-focus-slot]') as HTMLElement | null) ?? host;
    const refresh = scope.querySelector(
      '.refresh-new-notes'
    ) as HTMLElement | null;
    const link = scope.querySelector(
      '.timeline-look-for-notes-link'
    ) as HTMLElement | null;
    this.portalTimelineHeaderGuest(refresh, '.refresh-new-notes');
    this.portalTimelineHeaderGuest(link, '.timeline-look-for-notes-link');
    this.syncTimelineHeaderRefresh(scope);
  }

  /** Move one control into the timeline header's tools row, remembering
   * its original spot. ONE entry per element (refreshed on re-portal) —
   * duplicate entries with diverging anchors made the restore throw. */
  private portalTimelineHeaderGuest(
    guest: HTMLElement | null,
    selector?: string
  ): void {
    if (!guest || !guest.parentElement || !this.timelineHeaderTools) return;
    if (guest.parentElement === this.timelineHeaderTools) return;
    // Evict a stale guest of the SAME kind left behind by a surface
    // rebuild (login rerender): the destroyed timeline's link/pill was
    // portaled here and its owner's teardown never saw it again (the
    // element lives outside the destroyed view) — the rebuilt surface's
    // guest would stack up NEXT to the dead one.
    if (selector) {
      for (const stale of Array.from(
        this.timelineHeaderTools.querySelectorAll<HTMLElement>(selector)
      )) {
        if (stale === guest) continue;
        stale.remove();
        this.timelineHeaderGuests = this.timelineHeaderGuests.filter(
          g => g.el !== stale
        );
      }
    }
    const rec = {
      el: guest,
      parent: guest.parentElement,
      next: guest.nextElementSibling,
    };
    const existing = this.timelineHeaderGuests.find(g => g.el === guest);
    if (existing) Object.assign(existing, rec);
    else this.timelineHeaderGuests.push(rec);
    this.timelineHeaderTools.appendChild(guest);
  }

  /** The surface's refresh controls ride the timeline header's middle
   * column — the look-for-notes link first, morphing into the refresh
   * pill when new notes wait (mutually exclusive states). Portaled as
   * soon as they exist (async timeline build); already-ported ones skip
   * via the parent check. */
  private syncTimelineHeaderRefresh(host: HTMLElement): void {
    if (!this.timelineHeader) return;
    // Same content-slot scope as portalTimelineHeaderControls: the host
    // subtree contains the header itself — a plain host.querySelector
    // would re-find the already-portaled stale guest.
    const scope =
      (host.querySelector('[data-focus-slot]') as HTMLElement | null) ?? host;
    for (const selector of [
      '.refresh-new-notes',
      '.timeline-look-for-notes-link',
    ]) {
      const guest = scope.querySelector(selector) as HTMLElement | null;
      this.portalTimelineHeaderGuest(guest, selector);
    }
  }

  /** Guests back to their original spots, timeline header removed. The
   * anchors may be stale (the surface rebuilds its controls while the
   * guests ride — e.g. the look-for-notes link morphs into the refresh
   * pill): a dead anchor falls back to append. Like the dropdown
   * restore, this runs AFTER the surface detached — the recorded
   * parents live in the CACHED view element and are disconnected;
   * restore into them ANYWAY so the controls ride the cache back on
   * reopen (the cached timeline never re-creates them — dropping lost
   * the refresh pill). A throw here would kill the whole teardown —
   * half-restored mode switches are exactly the bug this guards
   * against. */
  private unmountTimelineHeader(): void {
    for (const { el, parent, next } of this.timelineHeaderGuests) {
      if (next && next.parentElement === parent) parent.insertBefore(el, next);
      else parent.appendChild(el);
    }
    this.timelineHeaderGuests = [];
    this.timelineHeader?.remove();
    this.timelineHeader = null;
    this.timelineHeaderTools = null;
    this.timelineHeaderObjectRow = null;
  }

  /**
   * The generic one-line FV header (the RULE — every focused view that
   * is not the timeline's list state): the settings gear on the
   * sidebar-side edge, the close X on the opposite one — mirrored with
   * the sidebar-side preference, the same convention the timeline
   * header's tools row follows for its exit. Homed above the surface
   * slot like the timeline header (row 1 of the column grid, in flow).
   */
  /**
   * The object back action — shared by every back button (the wide
   * actions column's and the fv-header's standard slot): history back,
   * v1-parity. The current detail can veto first (e.g. the composer's
   * unsaved-content guard) — the history must not move past a deferred
   * back.
   */
  private objectBack(def: FocusDomainDef): void {
    if (this.activeId !== def.id || this.morphing) return;
    // A hosted detached detail (URL-less user-list) unwinds FIRST — the
    // list is a transient state of this object, the back returns to the
    // stashed content before any history step.
    if (this.detached) {
      this.closeDetachedDetail();
      return;
    }
    const surface = this.surfaces.get(def.id)?.view;
    if (surface?.confirmBack?.() === false) return;
    // A DERIVED detail state (composer secondary, notes variant) whose
    // history chain was destroyed unwinds deterministically into its
    // object instead of following the stale stack: a direct URL entry
    // reloads the app and the persisted stack carries only the
    // pre-entry session (typically the SV) — history back ping-pongs
    // the derived state ↔ SV and the object's list stays unreachable.
    // When the step below IS the object's own chain (its detail or list
    // — the in-app flow), history back stays v1-parity.
    if (surface?.isDerivedDetailOpen?.()) {
      const prev = Router.getInstance().previousPath();
      const prevState = prev ? parseFocusUrl(prev, def.id) : null;
      if (!prevState || prevState.defId !== def.id) {
        surface.back?.();
        return;
      }
    }
    NavigationDispatcher.goBack();
  }

  /**
   * The uniform back rule: every view carries the back button in its
   * slot — visible whenever it can act: a detail is open (its own
   * history step; the logical-parent fallback covers an empty stack),
   * or the session stack offers a step back (list → previous object,
   * e.g. Follows → Notifications). Timeline-list exception: its normal
   * entry is the SV itself — the step back would land there, where the
   * Close already leads — so the back shows only when the user arrived
   * from somewhere else.
   */
  private backCanAct(def: FocusDomainDef): boolean {
    // A hosted detached detail (URL-less user-list) always offers the
    // unwind step (objectBack closes it).
    if (this.detached) return true;
    if (this.surfaces.get(def.id)?.view?.isDetailOpen?.() ?? false) return true;
    const router = Router.getInstance();
    if (!router.canGoBack()) return false;
    if (
      def.timelineHeader &&
      this.stageTier() === 'desktop' &&
      router.previousPath() === HOME_ROUTE
    ) {
      return false;
    }
    return true;
  }

  private mountFvHeader(
    active: HTMLElement,
    def: FocusDomainDef,
    into?: HTMLElement
  ): void {
    const bar = document.createElement('div');
    // The unified contract (fvHeader.ts): the l-row--split molecule
    // carries the two-cluster row — the control cluster on one side,
    // the composer cell on the other, ALWAYS both cells (the composer
    // side stays empty when the object has no write action or a detail
    // is open). The sidebar mirror is ONE container flip in the CSS
    // (the state gate), no per-state cell reordering.
    bar.className = FV_HEADER_ROW_CLASS;
    // Clicks must never reach the grid (no object opens underneath);
    // the timeline view's global dropdown closer treats the header as
    // in-header chrome (same contract the timeline header keeps).
    bar.setAttribute('data-fv-header', '');
    bar.addEventListener('click', ev => ev.stopPropagation());
    // The object gear (per-object settings) — same toggle contract as
    // the timeline header's gear and the wide header's. INNERMOST of the
    // cluster: the common header rule keeps the settings closest to the
    // content, the close always outermost.
    const gear = this.createObjectGear(def);
    const endCell = document.createElement('div');
    endCell.className = 'fv-header__nav';
    if (gear) endCell.appendChild(gear);
    const backSlot = document.createElement('div');
    backSlot.className = 'fv-header__slot fv-header__slot--back';
    const back = document.createElement('button');
    back.type = 'button';
    back.className =
      'btn-v2 btn-v2--outline btn-v2--circle focus-content__back';
    back.setAttribute('data-focus-action', 'back');
    back.setAttribute('aria-label', _('Back'));
    back.hidden = !this.backCanAct(def);
    back.innerHTML = `<svg aria-hidden="true"><use href="#icon-back"/></svg>`;
    back.addEventListener('click', e => {
      e.stopPropagation();
      this.objectBack(def);
    });
    backSlot.appendChild(back);
    // The scroll-to-top action: the object's PERMANENT instance re-parents
    // into its own slot — the floating satellite (headerless v1
    // affordance) would land exactly on this cluster and cover the
    // close. An empty slot drops out (the base .fv-header rule) — no
    // gap while the button is hidden. unmountFvHeader returns it to its
    // RECORDED original spot — the same element identity the wide
    // header's rescue and the timeline header's guests keep.
    const scrollSlot = document.createElement('div');
    scrollSlot.className = 'fv-header__slot fv-header__slot--scroll';
    const scrollTop = active.querySelector(
      "[data-focus-action='scroll-top']"
    ) as HTMLElement | null;
    if (scrollTop?.parentElement) {
      // Record the ORIGINAL spot once (first mount — later mounts find
      // the button elsewhere, the record must keep the chrome row).
      if (!this.scrollTopGuests.some(g => g.el === scrollTop)) {
        this.scrollTopGuests.push({
          el: scrollTop,
          parent: scrollTop.parentElement,
          next: scrollTop.nextElementSibling,
        });
      }
      scrollSlot.appendChild(scrollTop);
    }
    // The close X: pins the OUTER edge in every mirror state (the common
    // header rule — the settings stay innermost).
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn-v2 btn-v2--outline btn-v2--circle fv-header__close';
    close.setAttribute('aria-label', _('Close'));
    close.innerHTML = `<svg aria-hidden="true"><use href="#icon-close"/></svg>`;
    close.addEventListener('click', () => void this.close());
    // Reserved order: the cluster reads gear (innermost) → scroll-top →
    // back → close (outermost). The row-reverse flip mirrors it with the
    // sidebar side — the close stays outermost in both states.
    endCell.appendChild(scrollSlot);
    endCell.appendChild(backSlot);
    endCell.appendChild(close);
    bar.appendChild(endCell);
    // The composer cell (the split's OTHER side, ALWAYS present — the
    // unified contract keeps an empty cell in the row): the write
    // affordance as the QUILL on the object's list state; the current
    // detail's optional lead (e.g. the composer's tab selector pill)
    // rides the same cell while a detail is open. The cell mirrors
    // with the sidebar side like every fv-header control.
    const composerCell = document.createElement('div');
    composerCell.className = 'fv-header__action';
    if (
      def.primaryAction &&
      !this.surfaces.get(def.id)?.view?.isDetailOpen?.()
    ) {
      const write = document.createElement('button');
      write.type = 'button';
      write.className = 'btn-v2 btn-v2--filled btn-v2--circle';
      write.setAttribute('aria-label', def.primaryAction.label);
      write.innerHTML = `<svg aria-hidden="true"><use href="#icon-quill"/></svg>`;
      write.addEventListener('click', ev => {
        ev.stopPropagation();
        def.primaryAction!.run();
      });
      this.tooltipDisposers.push(
        Tooltip.attach(write, def.primaryAction.label, { placement: 'bottom' })
      );
      composerCell.appendChild(write);
    }
    const lead = this.surfaces.get(def.id)?.view?.headerLead?.() ?? null;
    if (lead) {
      // Portal the guest, remembering its original spot (ONE entry
      // per element — refreshed on re-portal, the same dedup the
      // dropdown guests use).
      if (lead.parentElement) {
        const rec = {
          el: lead,
          parent: lead.parentElement,
          next: lead.nextElementSibling,
        };
        const existing = this.fvHeaderLeadGuests.find(g => g.el === lead);
        if (existing) Object.assign(existing, rec);
        else this.fvHeaderLeadGuests.push(rec);
      }
      composerCell.appendChild(lead);
    }
    // Selector-driven lead (list surfaces): the manager builds its
    // control (the "+ New" dropdown) asynchronously — sync once now
    // (cached re-attaches already have it), then keep syncing via the
    // observer: async first render AND re-renders (a folder switch
    // rebuilds the header row with a fresh element) all portal the
    // current match.
    const leadSelector = this.surfaces.get(def.id)?.view?.headerLeadSelector;
    if (leadSelector) {
      this.syncFvHeaderLead(active, leadSelector);
      this.fvHeaderLeadMo?.disconnect();
      this.fvHeaderLeadMo = new MutationObserver(() =>
        this.syncFvHeaderLead(active, leadSelector)
      );
      this.fvHeaderLeadMo.observe(active, { childList: true, subtree: true });
    }
    bar.appendChild(composerCell);
    // Home: INSIDE the timeline header wrapper (its row 1 — prepended
    // before the object row) or standalone above the surface slot —
    // row 1 of the column grid.
    if (into) {
      into.prepend(bar);
    } else {
      const slot = active.querySelector('[data-focus-slot]') as HTMLElement;
      slot?.insertAdjacentElement('beforebegin', bar);
    }
    this.fvHeader = bar;
  }

  /**
   * Selector-based lead sync: portal the CURRENT live match of the
   * surface's headerLeadSelector into the fv-header's __action cell.
   * The portaled copy rides the same cell — a match found INSIDE it is
   * the current rider, not a new guest. A superseded rider (the manager
   * re-rendered, its original spot is gone) is dropped: its recorded
   * original spot died with the old content.
   */
  private syncFvHeaderLead(host: HTMLElement, selector: string): void {
    const cell = this.fvHeader?.querySelector(
      '.fv-header__action'
    ) as HTMLElement | null;
    if (!cell) return;
    let lead: HTMLElement | null = null;
    for (const el of host.querySelectorAll(selector)) {
      if (!cell.contains(el)) {
        lead = el as HTMLElement;
        break;
      }
    }
    const current = cell.querySelector(selector) as HTMLElement | null;
    // No fresh match (mutation between wipe and re-render, unrelated
    // batch append): keep the current rider — never drop it on a
    // transient null, it would flicker away mid-render.
    if (!lead || lead === current) return;
    current?.remove(); // superseded copy — the fresh one replaces it
    if (!lead.parentElement) return;
    const rec = {
      el: lead,
      parent: lead.parentElement,
      next: lead.nextElementSibling,
    };
    const existing = this.fvHeaderLeadGuests.find(g => g.el === lead);
    if (existing) Object.assign(existing, rec);
    else this.fvHeaderLeadGuests.push(rec);
    cell.appendChild(lead);
  }

  /** Teardown of the generic fv-header: lead guests back to their
   * recorded spots FIRST (defensively — the recorded parents may live
   * in a cached, disconnected view element; restore into them ANYWAY,
   * the guests ride the cache back on reopen), then the bar itself.
   * The re-parented scroll-top is the object's PERMANENT resident —
   * it leaves the bar before the bar dies (same identity contract the
   * wide header's rescue and the timeline header's guests keep). */
  private unmountFvHeader(): void {
    this.fvHeaderLeadMo?.disconnect();
    this.fvHeaderLeadMo = null;
    for (const { el, parent, next } of this.fvHeaderLeadGuests) {
      if (next && next.parentElement === parent) parent.insertBefore(el, next);
      else parent.appendChild(el);
    }
    this.fvHeaderLeadGuests = [];
    // The scroll-top back to its RECORDED original spot (the object
    // root's chrome row, where createObject built it) — NOT a bare
    // column-end append: as a direct child of the column it would sit
    // in the retired satellite styling scope and the next header build
    // would re-parent it from the WRONG generation.
    this.fvHeader
      ?.querySelectorAll("[data-focus-action='scroll-top']")
      .forEach(b => {
        const rec = this.scrollTopGuests.find(g => g.el === b);
        if (rec) {
          if (rec.next && rec.next.parentElement === rec.parent)
            rec.parent.insertBefore(b, rec.next);
          else rec.parent.appendChild(b);
        } else {
          b.closest('main.focus-content')?.appendChild(b);
        }
      });
    this.scrollTopGuests = [];
    this.fvHeader?.remove();
    this.fvHeader = null;
  }

  /**
   * The object settings gear (outline circle) — shared by the wide
   * header row, the timeline header's object row and the generic
   * fv-header. Null when the object has no settings panel.
   */
  private createObjectGear(def: FocusDomainDef): HTMLElement | null {
    if (!def.createSettings) return null;
    const gear = document.createElement('button');
    gear.type = 'button';
    gear.className =
      'btn-v2 btn-v2--outline btn-v2--circle focus-sidebar__settings';
    gear.setAttribute('data-focus-stack-settings', '');
    gear.setAttribute('aria-label', _('Settings'));
    gear.innerHTML = `<svg aria-hidden="true"><use href="#icon-settings"/></svg>`;
    gear.addEventListener('click', ev => {
      ev.stopPropagation();
      void this.toggleSettings(def, gear);
    });
    this.stackSettingsBtn = gear;
    this.tooltipDisposers.push(
      Tooltip.attach(gear, _('Settings'), { placement: 'bottom' })
    );
    return gear;
  }

  /**
   * The right settings slide-in (mirrored twin of the nav sidebar): full
   * height, glass, its lasche at the right screen rim — closed the
   * lasche pokes out at the screen edge, open it sits on the panel's
   * inner rim. Start-view host of the ONE sidebar aside (while focused
   * the aside itself moves into the focused grid and this wrapper goes
   * dormant, see placeSidebar). Listeners die with the element (stage
   * destroy removes the root).
   */
  /**
   * The persistent settings content (Interface / Workspace / Appearance
   * & account / Diagnostics). Built ONCE — the shell injects the v1
   * switch + switcher bar into its slots right after stage mount, so
   * re-creating the DOM per panel build would orphan those injections.
   * Permanent residents of the single aside's sections — the same nodes
   * serve the SV panel and the FV column (the aside moves, they don't).
   */
  /** The persistent Workspace slot — a wrapper (workspace row + the
   * dynamic custom-set row) that is a plain document-flow resident of
   * the aside's ui-settings section (re-creating per panel build would
   * orphan the dropdown injection). */
  private setsSlot: HTMLElement | null = null;
  /** The workspace form__row (inside the setsSlot wrapper) — the rebuild
   * home of the dropdown (custom-set changes swap the NnDropdown). */
  private setsWorkspaceRow: HTMLElement | null = null;
  /** The dynamic custom-workspace row under the workspace row — its
   * content is re-derived on every hidden-set change (rebuildSetsExtra). */
  private setsExtraRow: HTMLElement | null = null;
  /** The guests in the aside's two settings sections — one home for
   * both surfaces. Two lifecycles: the stage's own inspector button
   * (boot, permanent) and the shell's elements — replaced wholesale via
   * mountSettingsGuests
   * (the shell mounts on login, clears on logout; no isConnected
   * pruning: at shell-boot time the shell root is not in the document
   * yet, so isConnected lies). */
  private loadmonBtn: HTMLElement | null = null;
  /** Sound toggle row — sits right under the loadmon row. */
  private soundRow: HTMLElement | null = null;
  /** Sound-theme dropdown (destroy contract: portals die with the stage). */
  private soundThemeDropdown: NnDropdown | null = null;
  /** The inspectors' own row: the loadmon button behind its label —
   * the same form__row--oneline pattern as the ui-settings rows. The
   * shell's v1 switch joins as a guest row BEFORE it (see
   * mountSettingsGuests). */
  private loadmonRow: HTMLElement | null = null;
  /** The shell's inspector guests (v1 switch) — replaced wholesale on
   * each mountSettingsGuests call. */
  private inspectorGuests: HTMLElement[] = [];
  private shellUiGuests: HTMLElement[] = [];

  private buildSetsSlot(): HTMLElement {
    // Wrapper for the workspace row + the custom-set row below it (the
    // row's content is derived from the live hidden state on every
    // change — see rebuildSetsExtra).
    const wrap = document.createElement('div');
    wrap.dataset.settingsSetsSlot = '';

    // Label + element, plain document flow — no section headings: the
    // dropdown's leading label names the control.
    const setsSlot = document.createElement('div');
    setsSlot.className = 'form__row form__row--oneline';
    setsSlot.innerHTML = `<label>${_('Workspace')}</label>`;
    this.setsWorkspaceRow = setsSlot;

    // Object-set selector: named bundles of visible objects, applied in
    // one step (everything not in the set is hidden — the same save →
    // event → shutdown-diff path as the per-object hide button). The
    // leading label names the control; the trigger shows the active set
    // (or "Custom" for states no set matches). Custom sets (user-saved)
    // join the predefined options.
    this.setDropdown = this.buildSetDropdown();
    setsSlot.appendChild(this.setDropdown.getElement());
    wrap.appendChild(setsSlot);

    this.setsExtraRow = document.createElement('div');
    wrap.appendChild(this.setsExtraRow);
    this.rebuildSetsExtra();

    return wrap;
  }

  /** One NnDropdown over the predefined + custom sets. Rebuilt (not
   * mutated) when custom sets change — NnDropdown options are fixed at
   * construction. */
  private buildSetDropdown(): NnDropdown {
    const options = [
      ...FOCUS_OBJECT_SETS.map(set => ({
        value: set.id,
        label: set.label,
      })),
      ...loadCustomObjectSets().map(set => ({
        value: set.id,
        label: set.name,
      })),
    ];
    return new NnDropdown({
      options,
      selectedValue: matchingObjectSetId(loadHiddenObjectIds()) ?? '',
      placeholder: _('Custom'),
      onChange: value => {
        if (!value) {
          this.syncObjectSetDropdown();
          return;
        }
        this.applyObjectSetForView(value);
      },
    });
  }

  /** Swap the dropdown for a rebuilt one (custom sets changed). */
  private rebuildSetDropdown(): void {
    if (!this.setDropdown) return;
    this.setDropdown.destroy();
    this.setDropdown = this.buildSetDropdown();
    this.setsWorkspaceRow?.appendChild(this.setDropdown.getElement());
  }

  /**
   * The custom-workspace row(s) under the Workspace dropdown, re-derived
   * from the live hidden state on every change:
   * - predefined set active → nothing (the curated sets are immutable)
   * - custom set active → its name (click = in-place rename) + Delete
   * - Custom state (nothing matches) → name input + Save, which persists
   *   the CURRENT state as a new set (max 3 — over the cap a toast
   *   explains instead of a silent save).
   */
  private rebuildSetsExtra(): void {
    const row = this.setsExtraRow;
    if (!row) return;
    row.replaceChildren();
    const activeId = matchingObjectSetId(this.hiddenIds);

    if (!activeId) {
      // Custom state — the save row.
      const saveRow = document.createElement('div');
      saveRow.className = 'l-row--split workspace-set-row';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'input';
      input.maxLength = 10;
      input.placeholder = _('Name');
      input.setAttribute('aria-label', _('Workspace name'));
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn-v2 btn-v2--outline';
      saveBtn.textContent = _('Save');
      const save = (): void => {
        const name = input.value.trim();
        if (!name) return;
        const set = saveCustomObjectSet(name);
        if (!set) {
          ToastService.show(_('All workspace slots are in use'), 'warning');
          return;
        }
        this.rebuildSetDropdown();
        this.syncObjectSetDropdown();
        this.rebuildSetsExtra();
      };
      saveBtn.addEventListener('click', save);
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') save();
      });
      saveRow.appendChild(input);
      saveRow.appendChild(saveBtn);
      row.appendChild(saveRow);
      return;
    }

    const custom = loadCustomObjectSets().find(s => s.id === activeId);
    if (!custom) return; // predefined set — immutable, no row

    // Custom set active — plain-text name (in-place edit) + Delete.
    const manageRow = document.createElement('div');
    manageRow.className = 'l-row--split workspace-set-row';
    const nameEl = document.createElement('span');
    nameEl.className = 'workspace-set-name';
    nameEl.textContent = custom.name;
    nameEl.addEventListener('click', () => {
      const editor = document.createElement('input');
      editor.type = 'text';
      editor.className = 'input';
      editor.maxLength = 10;
      editor.value = custom.name;
      editor.setAttribute('aria-label', _('Workspace name'));
      nameEl.replaceWith(editor);
      editor.focus();
      let settled = false;
      const commit = (): void => {
        if (settled) return;
        settled = true;
        const next = editor.value.trim();
        if (next && next !== custom.name) {
          renameCustomObjectSet(custom.id, next);
          this.rebuildSetDropdown();
          this.syncObjectSetDropdown();
        }
        this.rebuildSetsExtra();
      };
      editor.addEventListener('keydown', e => {
        if (e.key === 'Enter') commit();
        else if (e.key === 'Escape') {
          settled = true;
          this.rebuildSetsExtra();
        }
      });
      editor.addEventListener('blur', commit);
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-v2 btn-v2--outline';
    delBtn.textContent = _('Delete');
    delBtn.addEventListener('click', () => {
      deleteCustomObjectSet(custom.id);
      this.rebuildSetDropdown();
      this.syncObjectSetDropdown();
      this.rebuildSetsExtra();
    });
    manageRow.appendChild(nameEl);
    manageRow.appendChild(delBtn);
    row.appendChild(manageRow);
  }

  /** The shell hands over its mounted elements (the switchers, the v1
   * switch) — REPLACE per section: the shell owns their lifecycle. They
   * are placed into the section's current home — the section while
   * focused, the slide-in panel otherwise. */
  mountSettingsGuests(
    section: 'ui-settings' | 'inspectors',
    els: HTMLElement[]
  ): void {
    if (section === 'ui-settings') {
      // Replace wholesale: the previous guests leave the aside with
      // this call (one generation in the DOM at a time).
      for (const old of this.shellUiGuests) old.remove();
      this.shellUiGuests = els;
      // ONE home: the aside's ui-settings section — the same element
      // hosts it in the SV wrapper and in the FV grid.
      const home = this.stackAside
        ? this.stackSection(this.stackAside, 'ui-settings')
        : null;
      if (home) for (const el of els) home.appendChild(el);
    } else {
      // Replace wholesale (same contract as the ui-settings branch) and
      // land the guests BEFORE the loadmon row — switch row first.
      for (const old of this.inspectorGuests) old.remove();
      this.inspectorGuests = els;
      const section = this.stackAside
        ? this.stackSection(this.stackAside, 'inspectors')
        : null;
      if (section) {
        for (const el of els) section.insertBefore(el, this.loadmonRow);
      }
    }
  }

  /** The inspector: tooling that watches the app itself — the loadmon
   * button lives in the sidebar's inspectors section (a guest, like the
   * shell's v1 switch beside it). */
  private buildLoadmonButton(): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-v2 btn-v2--outline btn-v2--circle';
    btn.dataset.settingsLoadmon = '';
    btn.setAttribute('aria-label', _('Load Resource Monitor'));
    btn.innerHTML =
      '<svg aria-hidden="true"><use href="#icon-trending-up"/></svg>';

    // Same boot-path discipline as the typed trigger: dynamic import.
    btn.addEventListener('click', () => {
      void import('./loadHud').then(m => m.openLoadHud());
    });
    this.tooltipDisposers.push(
      Tooltip.attach(btn, _('Load Resource Monitor'), {
        placement: 'bottom',
      })
    );

    return btn;
  }

  /** Sound ON/OFF (docs/todos/sound-events.md) — outline = off, filled = on. */
  private buildSoundButton(): HTMLElement {
    const service = SoundEventsService.getInstance();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-v2 btn-v2--outline btn-v2--circle';
    btn.dataset.settingsSound = '';
    btn.setAttribute('aria-label', _('Listen to NoorNote'));
    btn.innerHTML = '<svg aria-hidden="true"><use href="#icon-speaker"/></svg>';

    // Sound-theme pick (Ocean / Sci-Fi, …) — analog to the color-theme
    // switch. Only meaningful while the feature is ON, so the wrap hides
    // together with the toggle state (one syncState drives both).
    const themeDropdown = new NnDropdown({
      options: [
        { value: 'ocean', label: _('Ocean') },
        { value: 'tropic', label: _('Tropic') },
        { value: 'nature', label: _('Alps') },
        { value: 'classic', label: _('Classic') },
        { value: 'scifi', label: _('Sci-Fi') },
      ],
      selectedValue: service.getTheme(),
      className: 'v2-sound-theme-switcher',
      onChange: value => {
        if (
          value !== 'ocean' &&
          value !== 'tropic' &&
          value !== 'nature' &&
          value !== 'classic' &&
          value !== 'scifi'
        ) {
          themeDropdown.setValue(service.getTheme());
          return;
        }
        service.setTheme(value as SoundThemeId);
      },
    });
    const wrap = document.createElement('span');
    wrap.className = 'v2-sound-theme-wrap';
    wrap.dataset.settingsSoundTheme = '';
    wrap.appendChild(themeDropdown.getElement());
    this.soundThemeDropdown = themeDropdown;

    const syncState = () => {
      const on = service.isEnabled();
      btn.classList.toggle('btn-v2--outline', !on);
      btn.classList.toggle('btn-v2--filled', on);
      btn.setAttribute('aria-pressed', String(on));
      wrap.hidden = !on;
    };
    syncState();

    btn.addEventListener('click', () => {
      // The click gesture unlocks WebAudio — the service builds its graph
      // lazily exactly here (RAM principle: nothing exists while OFF).
      service.setEnabled(!service.isEnabled());
      syncState();
    });

    this.tooltipDisposers.push(
      Tooltip.attach(
        btn,
        _(
          'Ocean waves: relay subscriptions\nHDD crackle: localStorage access\nBeep: relay fetch\nClick: relay publish\nForce field: notifications & messages'
        ),
        { placement: 'bottom' }
      )
    );

    // Speaker + theme pick read as ONE control cluster on the row's
    // right edge (label left, controls right — the sidebar row system).
    const cluster = document.createElement('span');
    cluster.className = 'v2-sound-actions';
    cluster.appendChild(btn);
    cluster.appendChild(wrap);
    return cluster;
  }

  /**
   * The right settings slide-in: the start-view home of the ONE sidebar
   * aside (grid state lives in it — object sets, order, v1 switch).
   * While an object is focused the aside plays the FV column instead
   * and this wrapper goes dormant (no floating lasche — the FV carries
   * ONE panel).
   */
  private mountSettingsSidebar(): void {
    const root = document.createElement('div');
    root.id = 'focus-settings-sidebar';
    root.className = 'focus-settings-sidebar';
    root.innerHTML = `
      <div class="focus-settings-sidebar__panel" data-settings-panel role="region" aria-label="${_('UI settings')}"></div>
      <button type="button" class="focus-settings-sidebar__handle" data-settings-handle aria-label="${_('Open UI settings')}" aria-expanded="false">
        <svg width="18" height="18" aria-hidden="true"><use href="#icon-hamburger"/></svg>
      </button>`;

    // THE single sidebar aside — built once, hosted by this wrapper on
    // the start view, moved into the focused grid as the FV column.
    // ONE DOM tree for both surfaces: nothing mirrors, nothing rides.
    const panel = root.querySelector('[data-settings-panel]') as HTMLElement;
    const aside = document.createElement('aside');
    aside.className = 'focus-sidebar';
    aside.dataset.focusStack = '';
    // The fundamental sections, in fixed order — free flow: empty ones
    // collapse into their neighbors' margins (no gaps).
    this.mountStackSections(aside);
    panel.appendChild(aside);
    this.stackAside = aside;
    // The drawer's riding tab: a stage-root fixed control that slides
    // WITH the drawer (same transform timing) — closed it parks at the
    // screen rim, open it sits on the drawer's inner rim (same trick as
    // the SV lasche). Stage root, NOT the aside: the aside is the scroll
    // container, its overflow would clip an overhanging tab. Visible
    // ONLY while the aside plays the phone drawer (CSS scopes it).
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'focus-drawer-tab';
    tab.setAttribute('data-focus-drawer-tab', '');
    tab.setAttribute('aria-label', _('Open navigation'));
    tab.setAttribute('aria-expanded', 'false');
    tab.innerHTML = `<svg width="18" height="18" aria-hidden="true"><use href="#icon-hamburger"/></svg>`;
    // Unread diode (v1 hamburger parity): green, NO number — lights when
    // a notification or a KNOWN unread DM waits; spam-only unread stays
    // dark (that's the DM circle diode's "SP" case), bookmarks never
    // drive this diode (their circle diode already carries them).
    const tabDiode = document.createElement('span');
    tabDiode.className = 'diode focus-drawer-tab__diode';
    tabDiode.setAttribute('data-drawer-tab-diode', '');
    tabDiode.style.display = 'none';
    tab.appendChild(tabDiode);
    tab.addEventListener('click', () => this.toggleStackDrawer());
    this.root.appendChild(tab);
    this.drawerHandle = tab;
    // Occlusion guard listeners: window-capture scroll catches every
    // inner scroller; torn down in destroy() (window outlives the tab).
    const onTabReflow = (): void => this.scheduleDrawerTabOcclusion();
    window.addEventListener('scroll', onTabReflow, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', onTabReflow);
    this.drawerTabOcclusionTeardown = () => {
      window.removeEventListener('scroll', onTabReflow, { capture: true });
      window.removeEventListener('resize', onTabReflow);
      if (this.drawerTabOcclusionRaf) {
        cancelAnimationFrame(this.drawerTabOcclusionRaf);
        this.drawerTabOcclusionRaf = 0;
      }
    };

    this.setsSlot = this.buildSetsSlot();
    this.loadmonBtn = this.buildLoadmonButton();
    // The loadmon inspector behind its own label — the same
    // form__row--oneline row as the ui-settings rows. The shell's v1
    // switch joins as a guest row before it (mountSettingsGuests).
    this.loadmonRow = document.createElement('div');
    this.loadmonRow.className = 'form__row form__row--oneline';
    this.loadmonRow.innerHTML = `<label>${_('Activate LoadMon')}</label>`;
    this.loadmonRow.appendChild(this.loadmonBtn);
    // The sound toggle — its own labeled row, right under the loadmon
    // inspector. Enables the "NoorNote hören" layers (docs/todos/
    // sound-events.md): the ocean drone rides live relay subscriptions.
    this.soundRow = document.createElement('div');
    this.soundRow.className = 'form__row form__row--oneline';
    this.soundRow.innerHTML = `<label>${_('Listen to NoorNote')}</label>`;
    this.soundRow.appendChild(this.buildSoundButton());
    // Sidebar side: ONE synced preference — the stage-root class drives
    // the FV grid columns, the phone drawer edge and this panel's edge
    // via CSS. The switch lives in the aside's ui-settings section (one
    // element, both surfaces).
    this.sidebarSide = PerAccountLocalStorage.getInstance().get<
      'left' | 'right'
    >(StorageKeys.FOCUS_UI_STACK_SIDE, this.defaultSidebarSide());
    this.root.classList.toggle('is-sidebar-left', this.sidebarSide === 'left');

    // Grid tools: workspace, sidebar-side switch, restore-order button
    // (only shows with a custom order) — permanent residents of the
    // aside's ui-settings section.
    const sideDropdown = new NnDropdown({
      options: [
        { value: 'right', label: _('Right') },
        { value: 'left', label: _('Left') },
      ],
      selectedValue: this.sidebarSide,
      onChange: value => {
        if (value !== 'left' && value !== 'right') {
          sideDropdown.setValue(this.sidebarSide);
          return;
        }
        PerAccountLocalStorage.getInstance().set(
          StorageKeys.FOCUS_UI_STACK_SIDE,
          value
        );
        this.applySidebarSide(value);
      },
    });
    // Own container with a leading label — the font-size-switcher
    // pattern (label names the control, the dropdown shows the value).
    const sideEl = sideDropdown.getElement();
    const sideWrap = document.createElement('div');
    sideWrap.className = 'sidebar-side-switcher';
    sideWrap.dataset.settingsSidebarSide = '';
    sideWrap.innerHTML = `<span class="sidebar-side-switcher__label">${_('Sidebar side')}</span>`;
    sideWrap.appendChild(sideEl);
    this.sideSwitchEl = sideWrap;
    // Everything finds its PERMANENT home in the aside's sections —
    // placed once, nothing ever moves between surfaces again.
    const ui = this.stackSection(aside, 'ui-settings');
    if (this.setsSlot) ui.appendChild(this.setsSlot);
    ui.appendChild(this.sideSwitchEl);
    this.stackSection(aside, 'inspectors').appendChild(this.loadmonRow);
    this.stackSection(aside, 'inspectors').appendChild(this.soundRow);
    // Meta footer: the object-less v1 sidebar-bottom trio — download
    // action, release version, About link.
    this.metaEl = this.buildMetaEl();
    this.mountTrioRows();
    this.placeWidgets();
    this.stackSection(aside, 'meta').appendChild(this.metaEl);

    const handle = root.querySelector('[data-settings-handle]') as HTMLElement;
    handle.addEventListener('click', () => this.toggleSettingsSidebar());
    this.tooltipDisposers.push(
      Tooltip.attach(
        handle,
        () =>
          this.settingsOpen ? _('Close UI settings') : _('Open UI settings'),
        { placement: 'bottom' }
      )
    );

    this.root.appendChild(root);
    this.settingsSidebar = root;
    this.settingsOpen = false;
    this.settingsPanelGestures?.();
    this.settingsPanelGestures = this.attachSidebarDismiss(
      root,
      'right',
      () => this.settingsOpen,
      () => {
        if (this.settingsOpen) this.toggleSettingsSidebar();
      }
    );
    this.syncSettingsState();
  }

  /**
   * The surface's feed dropdowns ride the timeline header's dropdowns
   * cell on EVERY breakpoint: the Latest filter + the timeline's NATIVE
   * secondary selector (TimelineView builds it as a real NnDropdown —
   * tab rows never portal, the collapsed-tabs artifact stays home).
   * Portaled with a restore contract; the observer catches surface
   * rebuilds to re-portal the fresh instances.
   */
  private mountSurfaceDropdowns(section: HTMLElement, activeId: string): void {
    const host = this.objects.get(activeId);
    if (!host) return;
    // The cell IS the portal home — both dropdowns pack left inside it
    // (the timeline object row is the split: dropdowns left, gear
    // right). Fixed class — the cell's styling never toggles.
    // The cell IS the portal home — it LEADS the split row (dropdowns
    // left, the refresh cell right). Fixed class — the cell's styling
    // never toggles. Prepend: the refresh cell exists already, the
    // dropdowns cell always takes the FIRST (left) track.
    const row = document.createElement('div');
    row.className = 'fv-header-timeline__dropdowns';
    section.prepend(row);
    // Layout-driven wrap re-measures (resize, rotation, keyboard).
    if (typeof ResizeObserver !== 'undefined') {
      this.dropdownCellRo?.disconnect();
      this.dropdownCellRo = new ResizeObserver(() => this.syncDropdownWrap());
      this.dropdownCellRo.observe(row);
    }
    this.dropdownRow = row;
    this.syncSurfaceDropdowns(host);
    this.dropdownMo = new MutationObserver(() => {
      this.syncSurfaceDropdowns(host);
      // Phone: the timeline builds its refresh controls asynchronously,
      // after the focus opened — the observer catches them whenever
      // they show up.
      this.syncTimelineHeaderRefresh(host);
    });
    this.dropdownMo.observe(host, { childList: true, subtree: true });
  }

  private syncSurfaceDropdowns(host: HTMLElement): void {
    const row = this.dropdownRow;
    if (!row) return;
    const latest = host.querySelector(
      '.timeline-primary-dropdown'
    ) as HTMLElement | null;
    // Latest FIRST in the row (insert at the start): a rebuilt surface
    // ships a fresh dropdown while the old one is already gone (the
    // timeline's destroy tears its dropdown down) — appending would
    // park it BEHIND the secondary and flip the cell order (the timeline
    // header layout expects Latest left, the tab selector right).
    if (latest && latest.parentElement !== row) {
      this.portalDropdownGuest(latest, true);
    }
    // The native secondary (TimelineView builds it as a real NnDropdown
    // — the tab selector, EVERY breakpoint). Direct-child scope: the
    // collapsed-tabs artifact carries the same identity class (nested
    // inside the surface's hidden .tabs row) — only the NATIVE selector
    // is a direct child of the tabs container.
    const secondary = host.querySelector(
      '.timeline-view__tabs-container > .timeline-secondary-dropdown'
    ) as HTMLElement | null;
    const portaledSecondary = row.querySelector(
      ':scope > .timeline-secondary-dropdown'
    );
    // NOTE: no "secondary gone" purge here — once portaled, the native
    // lives OUTSIDE host, so a host lookup can never see it again; a
    // purge keyed on that lookup would kill the live guest on the next
    // observer tick. Replacement (surface rebuilt its header) is
    // handled by the branch below: the fresh native removes the old
    // portaled one on arrival.
    if (secondary && secondary !== portaledSecondary) {
      portaledSecondary?.remove();
      this.portalDropdownGuest(secondary);
    }
    // Replacement purge: guest entries whose element left the DOM (the
    // replaced portaled guest was removed) would re-insert a detached
    // zombie on teardown — prune them.
    this.dropdownGuests = this.dropdownGuests.filter(g => g.el.isConnected);
    // Re-measure the long-value wrap after every portal (a fresh
    // secondary lands with its trigger already built — retry frames
    // cover late NnDropdown construction).
    this.dropdownWrapRaf = requestAnimationFrame(() => this.syncDropdownWrap());
  }

  /** Move one dropdown into the row, remembering its original spot.
   * `atStart` pins the guest to the row's first slot (Latest must lead
   * the order even when it arrives after the tabs were portaled). */
  private portalDropdownGuest(el: HTMLElement, atStart = false): void {
    if (!this.dropdownRow || !el.parentElement) return;
    this.dropdownGuests.push({
      el,
      parent: el.parentElement,
      next: el.nextElementSibling,
    });
    if (atStart) this.dropdownRow.insertBefore(el, this.dropdownRow.firstChild);
    else this.dropdownRow.appendChild(el);
  }

  /** Timeline-header object row: the wrap decision lives on the REFRESH
   * cell — the dropdowns pair (Latest + tab selector) stays side-by-side
   * on EVERY breakpoint, it never breaks. When the row can't hold the
   * pair + the refresh pill on one line, the pill drops to its own line
   * (right-aligned) instead of squeezing the tab selector's label.
   * Measured, not media-queried — the decision is the rendered widths:
   * the label's natural text extent (a Range reads it squeezed AND
   * stretched) + the trigger's chrome + the Latest pill + the refresh
   * cell vs the row width. Runs on cell resizes (RO) and after every
   * portal (sync); retry frames cover late NnDropdown construction. */
  private syncDropdownWrap(retries = 4): void {
    const cell = this.dropdownRow;
    if (!cell) return;
    // A fresh measurement supersedes any pending retry frame (the RO
    // and the sync schedule can both fire — no overlapping chains).
    cancelAnimationFrame(this.dropdownWrapRaf);
    const row = cell.parentElement as HTMLElement | null;
    const latest = cell.querySelector(
      ':scope > .timeline-primary-dropdown'
    ) as HTMLElement | null;
    const trigger = cell
      .querySelector(':scope > .timeline-secondary-dropdown')
      ?.querySelector('.nn-dropdown__trigger') as HTMLElement | null;
    const label = trigger?.querySelector(
      '.nn-dropdown__label'
    ) as HTMLElement | null;
    const refresh = row?.querySelector(
      ':scope > .fv-header-timeline__refresh'
    ) as HTMLElement | null;
    if (!row || !latest || !trigger || !label || !refresh) {
      // Refresh not built (yet) or no Latest dropdown: no wrap decision.
      row?.classList.remove('is-refresh-wrapped');
    } else if (row.clientWidth > 0) {
      // Hidden-row guard: a 0-width row (transient detached state while
      // the surface re-enters) would decide "wrapped" from garbage —
      // leave the state alone, the RO re-runs this on the real attach.
      const range = document.createRange();
      range.selectNodeContents(label);
      const labelW = range.getBoundingClientRect().width;
      // Chrome = padding + arrow + the trigger's internal gap —
      // everything the stretched label doesn't fill.
      const chrome = trigger.offsetWidth - label.clientWidth;
      // =$gap/2 — the split row's gap (see .l-row--split).
      const GAP = 8;
      const need =
        latest.offsetWidth +
        GAP +
        (labelW + chrome) +
        GAP +
        refresh.offsetWidth;
      row.classList.toggle('is-refresh-wrapped', need > row.clientWidth + 1);
    }
    if (retries > 0) {
      this.dropdownWrapRaf = requestAnimationFrame(() =>
        this.syncDropdownWrap(retries - 1)
      );
    }
  }

  /** Dropdowns back to the surface, observer off, row gone. Defensive
   * restore — stale anchors must not throw here (the resize handler
   * would die mid-teardown, see unmountTopline). The restore runs AFTER
   * the surface detached (close order: detach, then teardownStacks):
   * the recorded parents live inside the CACHED view element and are
   * disconnected — restore into them ANYWAY, the guests ride the cache
   * back in on reopen. Dropping on a disconnected parent lost the
   * dropdowns permanently (the cached timeline never rebuilds them).
   * A truly dead parent (header rebuilt while portaled) parks the
   * obsolete element in a garbage tree — harmless, the live element is
   * a later guest entry or a fresh build. */
  private unmountSurfaceDropdowns(): void {
    this.dropdownMo?.disconnect();
    this.dropdownMo = null;
    // Wrap measurement teardown: pending retry frame off, cell RO off.
    cancelAnimationFrame(this.dropdownWrapRaf);
    this.dropdownWrapRaf = 0;
    this.dropdownCellRo?.disconnect();
    this.dropdownCellRo = null;
    for (const { el, parent, next } of this.dropdownGuests) {
      if (next && next.parentElement === parent) parent.insertBefore(el, next);
      else parent.appendChild(el);
    }
    this.dropdownGuests = [];
    this.dropdownRow?.remove();
    this.dropdownRow = null;
  }

  /** The meta footer content — v1 sidebar-bottom parity, minus the
   * date/time display: the download action (system browser on desktop,
   * store-app route on web), the release version and the About link.
   * The rows are appended DIRECTLY into the section — no wrapper div —
   * so the section's `section > *` rhythm spaces each row itself. */
  private buildMetaEl(): DocumentFragment {
    const tpl = document.createElement('template');
    tpl.innerHTML = `
      <div class="focus-meta__row">
        <button type="button" class="btn-v2 btn-v2--outline focus-meta__download" data-meta-download>
          <svg aria-hidden="true"><use href="#icon-download"/></svg>
          ${_('Download NoorNote')}
        </button>
      </div>
      <div class="form__row l-row--split">
        <span class="focus-meta__version">v${__APP_VERSION__}</span>
        <a href="/about" class="focus-meta__about" data-meta-about>${_('About')}</a>
      </div>`;
    tpl.content
      .querySelector('[data-meta-download]')
      ?.addEventListener('click', () => void this.openDownloadPage());
    tpl.content
      .querySelector('[data-meta-about]')
      ?.addEventListener('click', e => {
        e.preventDefault();
        // The shell hosts the classic About view itself (detached in the
        // focused column) — a Router navigate would mount it invisibly.
        this.handleFocusNav('about');
      });
    return tpl.content;
  }

  /** v1 download parity: system browser on desktop, new tab on Android,
   * the static download page on web. */
  private async openDownloadPage(): Promise<void> {
    const url = 'https://noornote.app/download/';
    const platform = PlatformService.getInstance();
    if (platform.isElectron) {
      await window.electronAPI!.openExternal(url);
    } else if (platform.isCapacitor) {
      window.open(url, '_blank', 'noopener,noreferrer');
    } else {
      window.location.href = '/download/';
    }
  }

  private toggleSettingsSidebar(): void {
    if (!this.settingsSidebar) return;
    this.settingsOpen = !this.settingsOpen;
    this.settingsSidebar.classList.toggle('is-open', this.settingsOpen);
    const handle = this.settingsSidebar.querySelector(
      '[data-settings-handle]'
    ) as HTMLElement;
    handle.setAttribute('aria-expanded', String(this.settingsOpen));
    handle.setAttribute(
      'aria-label',
      this.settingsOpen ? _('Close UI settings') : _('Open UI settings')
    );
  }

  private removeSettingsSidebar(): void {
    this.settingsPanelGestures?.();
    this.settingsPanelGestures = null;
    this.settingsSidebar?.remove();
    this.settingsSidebar = null;
    this.settingsOpen = false;
  }

  /**
   * Panel mechanics shared by both slide-in sidebars — the same pattern
   * as the classic mobile sidebar (MainLayout.setupMobileSidebar):
   *  1. Dismiss overlay — a full-screen backdrop under the panel eats the
   *     outside tap/click; clicking it closes the panel (outside taps
   *     never reach the content behind it, exactly like v1).
   *  2. Swipe-to-close — document touchstart/touchend with the v1
   *     thresholds (50px minimum, horizontal-dominant): a swipe toward
   *     the panel's closed edge closes it.
   * The overlay shows via :has() on the sibling state class, so the
   * toggle methods need no overlay wiring. Returns the disposer — the
   * document listeners and the overlay element outlive the sidebar
   * otherwise (destroy contract).
   */
  private attachSidebarDismiss(
    root: HTMLElement,
    dir: 'left' | 'right' | (() => 'left' | 'right'),
    isOpen: () => boolean,
    close: () => void,
    overlayHost?: HTMLElement
  ): () => void {
    // Overlay as the previous sibling of the panel root — the sibling
    // :has() rule in the stylesheet couples its visibility to the panel
    // state. The stack drawer's aside lives inside the grid (no sibling
    // slot there): its overlay hangs off the given host (stage root)
    // instead, matched by the ancestor :has() rule.
    const overlay = document.createElement('div');
    overlay.className = 'focus-sidebar-overlay';
    if (overlayHost) overlayHost.appendChild(overlay);
    else root.parentElement?.insertBefore(overlay, root);
    overlay.addEventListener('click', () => {
      if (isOpen()) close();
    });

    // v1 swipe: threshold-based, no 1:1 follow — close-direction swipe
    // over the panel closes it. The direction may follow the sidebar-side
    // preference (getter), resolved per gesture.
    const MIN_SWIPE_DISTANCE = 50;
    let startX = 0;
    let startY = 0;
    const onTouchStart = (e: TouchEvent): void => {
      const touch = e.touches[0];
      if (!touch) return;
      startX = touch.clientX;
      startY = touch.clientY;
    };
    const onTouchEnd = (e: TouchEvent): void => {
      if (!isOpen()) return;
      const touch = e.changedTouches[0];
      if (!touch) return;
      const CLOSE_SIGN =
        (typeof dir === 'function' ? dir() : dir) === 'left' ? -1 : 1;
      const dx = (touch.clientX - startX) * CLOSE_SIGN; // > 0 = closed-ward
      const dy = touch.clientY - startY;
      // v1 semantics: close-direction only (the open-direction swipe is
      // ignored — the panel is already open), horizontal-dominant, 50px.
      if (
        dx <= 0 ||
        Math.abs(dx) <= Math.abs(dy) ||
        Math.abs(dx) < MIN_SWIPE_DISTANCE
      ) {
        return;
      }
      close();
    };
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchend', onTouchEnd, { passive: true });

    return () => {
      overlay.remove();
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchend', onTouchEnd);
    };
  }

  private syncSettingsState(): void {
    this.syncResetOrderVisibility();
  }

  /**
   * The focused column's object chrome — moved OUT of the sidebar. ONE
   * contract on every breakpoint: the timeline header (tools row +
   * object chrome) for the social list state, the generic one-line
   * fv-header (nav + action cells) for every other FV and state —
   * the write affordance is the quill, the drawer is operated by its
   * riding tab. Rebuilt per focus/mode AND per detail swap (the
   * variant follows the list ↔ detail state).
   */
  private mountContentHeader(active: HTMLElement, activeId: string): void {
    // Re-place (mode change, hidden change, detail swap): the previous
    // generation dies with this call — one header in the column at a
    // time (the timeline header AND the generic one — the variant
    // choice below rebuilds the right one).
    this.unmountTimelineHeader();
    this.unmountFvHeader();
    // Dropdown guests back to the surface BEFORE the rebuild — the old
    // observer disconnects, a fresh one re-portals below.
    this.unmountSurfaceDropdowns();
    const def = FOCUS_DOMAINS.find(d => d.id === activeId);
    if (!def) return;
    // Variant rule (ONE contract on EVERY breakpoint): the timeline
    // header (tools row + object chrome) rides ONLY the social list
    // state; every other FV — the social details (SNV, composer) and
    // all other objects — carries the generic one-line header (nav +
    // action cells).
    const detailOpen =
      this.surfaces.get(activeId)?.view?.isDetailOpen?.() ?? false;
    if (def.timelineHeader && !detailOpen) {
      this.mountTimelineHeader(active);
      // Row 1 INSIDE the wrapper: the STANDARD fv-header (nav: gear,
      // scroll-top slot, back slot, close — action: the quill). No
      // timeline-specific chrome anymore.
      if (!this.timelineHeader) return;
      this.mountFvHeader(active, def, this.timelineHeader);
      // Row 2 (mountTimelineHeader built it fresh): the surface's two
      // feed dropdowns LEFT, the refresh pill RIGHT. The scroll-to-top
      // does NOT ride here — the fv-header's nav slot owns it.
      const row = this.timelineHeaderObjectRow;
      if (!row) return;
      this.mountSurfaceDropdowns(row, activeId);
      // The refresh guests ride the right cell (observer re-syncs —
      // the surface builds its controls asynchronously).
      this.portalTimelineHeaderControls(activeId);
      this.resyncScrollTop(active, activeId, detailOpen);
      return;
    }
    // Every other state/object: the unified fv-header (nav + action).
    this.mountFvHeader(active, def);
    this.resyncScrollTop(active, activeId, detailOpen);
  }

  /** The scroll-to-top state after a header rebuild: a mode/tier/detail
   * rebuild fires NO scroll event — the button's hidden flag (and the
   * scroller reference) must match the scroller's CURRENT position
   * immediately, or the action stays invisible until the user scrolls
   * again. Details always start at the top (hidden). */
  private resyncScrollTop(
    active: HTMLElement,
    activeId: string,
    detailOpen: boolean
  ): void {
    const st = this.scrollTopState.get(activeId);
    if (!st) return;
    if (detailOpen) {
      st.btn.hidden = true;
      return;
    }
    const slot = active.querySelector('[data-focus-slot]') as HTMLElement;
    st.source = this.findMainScroller(slot);
    st.btn.hidden = !(st.source && st.source.scrollTop > SCROLL_TOP_THRESHOLD);
  }

  /** The trio rows: built ONCE into the sidebar's notifiers section —
   * permanent residents of the single aside (a focus HIDES the active
   * domain's row instead of rebuilding it). Keyed by domain id. */
  private trioRows = new Map<string, HTMLElement>();
  /** One permanent diode-driver set for the trio rows — dies with the
   * stage, never per focus. */
  private trioBadgeManagers: Array<{ destroy(): void }> = [];

  /**
   * The always-on trio (notifications / DMs / bookmarks) as .btn-v2
   * rows — REAL buttons, not restyled circles. Each row carries its
   * OWN diode instance (atomic design: the diode exists context-
   * independently — the circles' diodes never move), driven by one
   * permanent manager. Built once into the aside; they never move and
   * they never self-hide: every focus keeps all three rows visible
   * (only a hidden domain loses its row).
   */
  private mountTrioRows(): void {
    const aside = this.stackAside;
    if (!aside) return;
    const notifiers = this.stackSection(aside, 'notifiers');
    for (const id of TRIO_DOMAIN_IDS) {
      const def = FOCUS_DOMAINS.find(d => d.id === id);
      if (!def) continue;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'btn-v2';
      row.setAttribute('data-focus-trio', id);
      // The row's own diode rides inline behind the label; the
      // bookmarks one carries the list-unread attr so its manager's
      // scope query finds it.
      const diodeAttrs =
        id === 'bookmarks' ? ' data-list-unread="bookmarks"' : '';
      row.innerHTML = `<svg aria-hidden="true">${def.icon ? `<use href="#${def.icon}"/>` : ''}</svg> <span>${def.label}</span> <span class="diode" data-focus-trio-diode${diodeAttrs}></span>`;
      row.addEventListener('click', () => {
        // Navigation from the drawer closes it — the tap target is the
        // view behind, not the drawer itself (same-domain step-backs too:
        // the row is a nav control, the drawer never rides along).
        if (this.sidebarOpen) this.toggleStackDrawer();
        // Same-domain trio click: ALWAYS the list route ("show me this
        // object"), never a history step back — a back from a stacked
        // detail (reply SNV → original note …) lands in the PREVIOUS
        // detail instead of the list (reported: ss6). Router.navigate
        // fires the real history-changed sync; the surface's
        // restoreState collapses the detail onto the list. A dirty
        // reply composer keeps its save-draft veto (confirmBack), the
        // dialog's own close then lands on the list as before.
        if (this.activeId === def.id) {
          const view = this.surfaces.get(def.id)?.view;
          if (view?.isDetailOpen?.()) {
            if (view.confirmBack?.() === false) return;
            if (def.route) Router.getInstance().navigate(def.route);
          }
          return;
        }
        void this.onObjectClick(def);
      });
      // Block-level wrapper: the section spacing (margin-bottom) lives
      // HERE, and the block box forces one row per button — inline-level
      // siblings could share a text line.
      const rowWrap = document.createElement('div');
      rowWrap.className = 'focus-sidebar__trio-row';
      rowWrap.appendChild(row);
      // A domain hidden at build time (first mount after a hide) starts
      // with its row gone — the sidebar mirrors the object visibility
      // from the start; onObjectsHiddenChanged keeps it in sync live.
      rowWrap.hidden = this.hiddenIds.includes(id);
      notifiers.appendChild(rowWrap);
      // The WRAPPER is the mapped row: the hide/show toggles must kill
      // the whole row incl. its margin (a hidden button would leave a
      // phantom gap behind).
      this.trioRows.set(id, rowWrap);
      // One driver per row — paints the current state immediately,
      // dies with the stage (no per-focus rebuild, no global reuse).
      const diode = row.querySelector('[data-focus-trio-diode]') as HTMLElement;
      if (id === 'notifications') {
        this.trioBadgeManagers.push(
          new NotificationsBadgeManager(diode, {
            high: 'diode--prio-high',
            low: 'diode--prio-low',
          })
        );
      } else if (id === 'messages') {
        this.trioBadgeManagers.push(new DMBadgeManager(diode, 'diode--spam'));
      } else {
        this.trioBadgeManagers.push(new ListsCountManager(row));
      }
    }
  }

  /** Tear the focus down: portaled controls back to their origins, the
   * content column's header row + FAB die, the ONE sidebar moves home
   * into the SV wrapper. Nothing is rebuilt: every shared section keeps
   * its DOM nodes (the sidebar has no object-specific section at all). */
  private teardownStacks(): void {
    const aside = this.stackAside;
    const wrapper = this.settingsSidebar;
    if (!aside || !wrapper) return;
    // The surface's dropdowns back into the timeline (restore contract).
    this.unmountSurfaceDropdowns();
    // The header dies with the focus (the generic one's unmount returns
    // the permanent scroll-top to the object root).
    this.unmountTimelineHeader();
    this.unmountFvHeader();
    this.stackDismiss?.();
    this.stackDismiss = null;
    this.teardownPullToRefresh();
    this.sidebarOpen = false;
    this.root.classList.remove('is-stack-open');
    this.stackSettingsBtn = null;
    // Home: back into the SV panel, drawer state cleared.
    const panel = wrapper.querySelector('[data-settings-panel]') as HTMLElement;
    panel.appendChild(aside);
    aside.style.gridColumn = '';
    aside.classList.remove('is-open');
    wrapper.classList.remove('is-dormant');
    // All trio rows visible again (the SV shows every domain) — except
    // hidden ones: their rows stay gone (hidden objects stilllegung).
    for (const [id, row] of this.trioRows) {
      row.hidden = this.hiddenIds.includes(id);
    }
    aside.scrollTop = 0;
  }

  /**
   * Shared FLIP used by open and close: every object animates from its
   * `first` geometry to the current (post-layout) one. Border-radius only
   * animates on the active object (circle → column radius → circle).
   */
  private async flipAll(first: Map<HTMLElement, DOMRect>): Promise<void> {
    const reduced = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;
    const animations: Promise<unknown>[] = [];
    // In flow the active column can be far taller than the viewport —
    // animating the full height is wasted relayout work. Cap it at the
    // viewport bottom: the un-capped snap after the animation happens
    // entirely below the fold (invisible).
    const animHeight = (r: DOMRect): number =>
      r.top + r.height <= window.innerHeight
        ? r.height
        : Math.max(0, window.innerHeight - r.top);
    for (const el of this.objects.values()) {
      const firstRect = first.get(el);
      if (!firstRect) continue;
      const lastRect = el.getBoundingClientRect();
      // Anchor at the top-left corner: for equal-size circles this is
      // identical to center-to-center, but the active object grows
      // downward into its content height instead of flying off-screen.
      const dx = firstRect.left - lastRect.left;
      const dy = firstRect.top - lastRect.top;
      const frames: Keyframe[] = [
        {
          transform: `translate(${dx}px, ${dy}px)`,
          width: `${firstRect.width}px`,
          height: `${animHeight(firstRect)}px`,
        },
        {
          transform: 'translate(0, 0)',
          width: `${lastRect.width}px`,
          height: `${animHeight(lastRect)}px`,
        },
      ];
      if (el.classList.contains('focus-content--active')) {
        frames[0]!.borderRadius = '50%';
        frames[1]!.borderRadius = getComputedStyle(el).borderRadius;
      } else if (el.classList.contains('is-compact')) {
        // Compact chips measured as round circles (pre-reparent first
        // rects): animate the radius down with the height instead of
        // snapping to the chip's corner radius.
        frames[0]!.borderRadius = '50%';
      }
      const animation = el.animate(frames, {
        duration: reduced ? 0 : MORPH_MS,
        easing: MORPH_EASING,
      });
      animations.push(animation.finished.catch(() => undefined));
    }
    await Promise.all(animations);
  }

  private measureAll(): Map<HTMLElement, DOMRect> {
    // Force a synchronous layout so rects reflect the current grid state.
    void this.grid.offsetHeight;
    const rects = new Map<HTMLElement, DOMRect>();
    for (const el of this.objects.values()) {
      rects.set(el, el.getBoundingClientRect());
    }
    return rects;
  }

  private async ensureSurface(
    def: FocusDomainDef
  ): Promise<FocusDomainSurface> {
    let surface = this.surfaces.get(def.id);
    if (!surface && def.createSurface) {
      surface = await def.createSurface();
      this.surfaces.set(def.id, surface);
    }
    return surface as FocusDomainSurface;
  }
}
