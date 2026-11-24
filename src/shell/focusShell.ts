/**
 * Focus Shell (v2) — the mount layer for the Focus UI.
 *
 * Built from scratch, step by step ("operation on the open heart"): the
 * shell is a single-column, 100%-wide wrapper. Nothing from the classic
 * interface is reused or re-mounted here. Classic chrome is hidden by the
 * `html.ui--focus` CSS gate (styles/components/_focus-shell.scss) while
 * the shell owns the screen.
 *
 * Edge drawer (ED-b bottom — AGENTS.md shorthand): a browser-tab style
 * handle at the bottom screen edge. Click (or drag on touch) slides the
 * panel in as an overlay ON TOP of the shell content — content is never
 * pushed aside. Hosts the focused object's settings (and the tab-open
 * Hidden Features / log panels).
 *
 * The old ED-t (top drawer, switcher bar) died with the settings sidebar
 * absorbing its content. The v1 switch lives in the settings sidebar's
 * Interface section (TEMP — it moves out again as soon as Settings gets
 * its proper place inside the shell).
 *
 * Rescue hatch (dev): `?focusui=0` boots the classic interface even when
 * the flag is on (see helpers/focusUiSetting.ts).
 */

import { Switch } from '../components/ui/Switch';
import { Tooltip } from '../components/ui/Tooltip';
import { AccountSwitcher } from '../components/ui/AccountSwitcher';
import { FontSizeSwitcher } from '../components/ui/FontSizeSwitcher';
import { ThemeSwitcher } from '../components/ui/ThemeSwitcher';
import { applyFocusUi, setFocusUiEnabled } from '../helpers/focusUiSetting';
import { setFocusUiNavHandler } from '../helpers/focusUiNavigation';
import { AuthService } from '../services/AuthService';
import { LayoutService } from '../services/LayoutService';
import { PlatformService } from '../services/PlatformService';
import {
  isDataSaverEnabled,
  setDataSaverEnabled,
} from '../services/DataSaverService';
import { ViewMountingService } from '../services/ViewMountingService';
import { Router } from '../services/Router';
import { ToastService } from '../services/ToastService';
import { TypedEventBus } from '../core/TypedEventBus';
import { FocusStage } from './focusStage';
import { loadHiddenObjectIds } from './hiddenObjectsStore';

import { _ } from '../i18n';

const SHELL_ID = 'focus-shell';
/** Movement beyond this many px counts as a drag, below it as a click. */
const CLICK_SLOP_PX = 6;
/** Live stage instance — cleaned up on shell unmount. */
let stage: FocusStage | null = null;
/** Active switcher bar (settings sidebar) — destroyed on shell unmount. */
let switchBar: { destroy(): void } | null = null;

/** Drawer id — ED-b (bottom) only; the old ED-t died with the settings
 * sidebar absorbing its content. See AGENTS.md abbreviations. */
type EdgeDrawerId = 'ed-b';

const clamp = (v: number, min: number, max: number): number =>
  Math.min(Math.max(v, min), max);

/**
 * One slide-in panel at a screen edge with a browser-tab handle.
 * Instance: ED-b (bottom). Panel heights live ONLY in
 * _focus-shell.scss (--panel-h) — this class reads them at mount time.
 *
 * Geometry (see _focus-shell.scss): the drawer box is the panel; the tab
 * is absolutely positioned OUTSIDE the box (negative offset), so the
 * closed transform (translateY(±100%)) parks the panel off-screen while
 * the tab stays visible at the screen edge. Open, the tab sits merged on
 * the panel frame like a folder tab.
 */
class EdgeDrawer {
  private root!: HTMLElement;
  private panelEl!: HTMLElement;
  private tab!: HTMLButtonElement;
  private isOpen = false;
  private activePointer: number | null = null;
  private startY = 0;
  private hasMoved = false;
  private lastOffset = 0;
  private panelHeight: number;
  /** Fired on every transition to closed (FocusSettingsDrawer contract). */
  private onClosedCb: (() => void) | null = null;
  /** Fired on every transition to open (FocusSettingsDrawer contract). */
  private onOpenedCb: (() => void) | null = null;
  /** Panel-content watcher for the OPEN state: the tab's label names the
   * panel content (hidden-features chips mounted/unmounted, unhide-all
   * empties the grid) — the observer re-syncs aria-label + a visible
   * tooltip. The CLOSED state can't be observed this way (the panel is
   * empty then) — there the injected hasContent store check is the
   * truth. Dies with the root (no destroy; collected with the panel). */
  private contentObserver: MutationObserver | null = null;

  constructor(
    private readonly id: EdgeDrawerId,
    fallbackPanelHeight: number,
    /**
     * Optional content check for the closed tab's label. The drawer's
     * panel is EMPTY while closed (tab panels mount on open, unmount on
     * close) — so "does the drawer hold content?" can never be answered
     * from the panel DOM. The shell injects the store-backed truth
     * instead (hidden objects parked in the ED-b — survives reloads).
     */
    private readonly hasContent?: () => boolean
  ) {
    this.panelHeight = fallbackPanelHeight;
  }

  mount(
    parent: HTMLElement,
    decoratePanel?: (panel: HTMLElement) => void
  ): void {
    this.root = document.createElement('div');
    this.root.id = this.id;
    this.root.className = 'focus-drawer focus-drawer--bottom';
    this.root.innerHTML = `
      <div class="focus-drawer__panel" data-drawer-panel role="region" aria-label="${_('Bottom panel')}"></div>
      <button type="button" class="focus-drawer__tab" data-drawer-tab
        aria-expanded="false"></button>
    `;
    if (decoratePanel) {
      const panel = this.root.querySelector(
        '[data-drawer-panel]'
      ) as HTMLElement;
      decoratePanel(panel);
    }
    this.tab = this.root.querySelector(
      '[data-drawer-tab]'
    ) as HTMLButtonElement;
    this.tab.setAttribute('aria-label', this.tabLabel());
    // Same label for both tabs (top/bottom); the tooltip flips its side so
    // it never opens off-screen at the screen edge. Content is a getter —
    // it re-evaluates on every show, so the label flips with the drawer
    // state (Open ↔ Close).
    Tooltip.attach(this.tab, () => this.tabLabel(), {
      placement: 'top',
    });
    this.tab.addEventListener('pointerdown', this.onPointerDown);
    this.tab.addEventListener('pointermove', this.onPointerMove);
    this.tab.addEventListener('pointerup', this.onPointerUp);
    this.tab.addEventListener('pointercancel', this.onPointerCancel);
    this.panelEl = this.root.querySelector(
      '[data-drawer-panel]'
    ) as HTMLElement;
    // OPEN-state label tracking: panel mounts/unmounts (tab panel, gear
    // settings, hide-flight chip landing) flip the close label live.
    this.contentObserver = new MutationObserver(() => this.syncTabLabel());
    this.contentObserver.observe(this.panelEl, {
      childList: true,
      subtree: true,
    });
    parent.appendChild(this.root);
    // Sync the drag math with the stylesheet (constructor value is only a
    // fallback in case the custom property ever fails to resolve).
    const cssHeight = parseFloat(
      getComputedStyle(this.root).getPropertyValue('--panel-h')
    );
    if (Number.isFinite(cssHeight) && cssHeight > 0) {
      this.panelHeight = cssHeight;
    }
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (this.activePointer !== null) return;
    this.activePointer = e.pointerId;
    this.startY = e.clientY;
    this.hasMoved = false;
    this.lastOffset = this.isOpen ? 0 : this.panelHeight;
    // Synthetic pointers (tests) have no active pointer id to capture.
    try {
      this.tab.setPointerCapture(e.pointerId);
    } catch {
      /* dragging still works via the tab's own listeners */
    }
    this.root.classList.add('is-dragging');
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.activePointer) return;
    const dy = e.clientY - this.startY;
    if (Math.abs(dy) > CLICK_SLOP_PX) this.hasMoved = true;
    if (!this.hasMoved) return;
    // Offset along the close direction: 0 = fully open, height = closed.
    const along = dy;
    this.lastOffset = clamp(
      this.isOpen ? along : this.panelHeight + along,
      0,
      this.panelHeight
    );
    this.root.style.transform = `translateY(${this.lastOffset}px)`;
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.activePointer) return;
    this.activePointer = null;
    this.root.classList.remove('is-dragging');
    if (!this.hasMoved) {
      this.setOpen(!this.isOpen); // plain click toggles
      return;
    }
    // Drag: snap to the nearer end state.
    this.setOpen(this.lastOffset < this.panelHeight / 2);
  };

  private onPointerCancel = (e: PointerEvent): void => {
    if (e.pointerId !== this.activePointer) return;
    this.activePointer = null;
    this.root.classList.remove('is-dragging');
    this.snapToState();
  };

  /** Clear the inline drag transform and animate back to the stored state. */
  private snapToState(): void {
    this.root.style.transform = '';
    this.root.classList.toggle('is-open', this.isOpen);
    this.tab.setAttribute('aria-expanded', String(this.isOpen));
    // The tab's label flips with the state — including a tooltip that is
    // visible RIGHT NOW (syncTabLabel refreshes it in place).
    this.syncTabLabel();
  }

  /** Re-evaluate the tab label: aria-label + a visible tooltip (the
   * refresh is a no-op while the tab does not currently show one).
   * Public — the stage calls it when hidden-object membership changes
   * (hide flight landed, unhide swarm): the store-backed hasContent
   * getter flips, the label follows without a re-hover. */
  syncTabLabel(): void {
    const label = this.tabLabel();
    this.tab.setAttribute('aria-label', label);
    Tooltip.refresh(this.tab, label, { placement: 'top' });
  }

  private tabLabel(): string {
    if (this.isOpen) {
      // Open: the panel is mounted — the label names what is being
      // closed. The hidden-features chips while the panel shows them
      // (contentObserver keeps this live), a plain drawer otherwise
      // (gear settings panel, log stream).
      return this.panelEl?.querySelector('.focus-content-compact')
        ? _('Close hidden features')
        : _('Close drawer');
    }
    // Closed: the tab advertises what is inside — hidden features when
    // objects are parked in the ED-b (injected store check — the panel
    // DOM is empty while closed), a plain drawer otherwise. The tooltip
    // content is a getter, it re-evaluates on every show.
    return this.hasContent?.() ? _('Open hidden features') : _('Open drawer');
  }

  private setOpen(open: boolean): void {
    const wasOpen = this.isOpen;
    this.isOpen = open;
    this.snapToState();
    if (wasOpen && !open) this.onClosedCb?.();
    if (!wasOpen && open) this.onOpenedCb?.();
  }

  // Public API (FocusSettingsDrawer contract): the stage opens the ED-b
  // with a per-object settings panel and learns about closes from any
  // path (tab click, drag snap, programmatic close).
  get panel(): HTMLElement {
    return this.panelEl;
  }

  open(): void {
    this.setOpen(true);
  }

  close(): void {
    this.setOpen(false);
  }

  setOnClosed(cb: (() => void) | null): void {
    this.onClosedCb = cb;
  }

  setOnOpened(cb: (() => void) | null): void {
    this.onOpenedCb = cb;
  }
}

/**
 * The three switchers (theme / font-size / account — v1's
 * .user-login-bar, renamed). Mounts as soon as a session exists, follows
 * account switches in place, clears on logout (the classic login flow
 * takes over). Placement is the stage's business — the switchers ride
 * between the slide-in panel and the focused stack's ui-settings section.
 */
function mountSwitchBar(place: (els: HTMLElement[]) => void): {
  destroy(): void;
} {
  const bus = TypedEventBus.getInstance();
  let placed: HTMLElement[] = [];

  let themeSwitcher: ThemeSwitcher | null = null;
  let fontSizeSwitcher: FontSizeSwitcher | null = null;
  let accountSwitcher: AccountSwitcher | null = null;

  const mount = (npub: string, pubkey: string): void => {
    themeSwitcher = new ThemeSwitcher();
    fontSizeSwitcher = new FontSizeSwitcher({ variant: 'v2' });
    accountSwitcher = new AccountSwitcher({
      npub,
      pubkey,
      onLogout: async () => {
        await AuthService.getInstance().signOut();
        // Re-apply the interface mode: the logged-out context reads the
        // focus flag as OFF, so the shell unmounts and the classic login
        // screen (App's user:logout → /login) is visible immediately —
        // without this, shell + gate would cover it until a reload.
        applyFocusUi();
      },
      onAddAccount: () => {
        sessionStorage.setItem('noornote_add_account', 'true');
        Router.getInstance().navigate('/login');
      },
    });
    // Theme + account as label + element rows — the same
    // form__row--oneline pattern as the other ui-settings rows (label
    // left-aligned, control right-aligned). The font-size switcher
    // carries its own label; the rows wrap naturally when the width
    // runs out.
    const themeRow = document.createElement('div');
    themeRow.className = 'form__row form__row--oneline';
    themeRow.innerHTML = `<label>${_('Theme')}</label>`;
    themeRow.appendChild(themeSwitcher.getElement());

    const accountRow = document.createElement('div');
    accountRow.className = 'form__row form__row--oneline';
    accountRow.innerHTML = `<label>${_('Account')}</label>`;
    accountRow.appendChild(accountSwitcher.getElement());

    placed = [themeRow, fontSizeSwitcher.getElement(), accountRow];
    place(placed);
  };

  const user = AuthService.getInstance().getCurrentUser();
  if (user) mount(user.npub, user.pubkey);

  const destroySwitchers = (): void => {
    themeSwitcher?.destroy();
    fontSizeSwitcher?.destroy();
    accountSwitcher?.destroy();
    themeSwitcher = null;
    fontSizeSwitcher = null;
    accountSwitcher = null;
  };

  const loginSub = bus.on('user:login', data => {
    if (accountSwitcher) {
      accountSwitcher.updateUser({ npub: data.npub, pubkey: data.pubkey });
    } else {
      mount(data.npub, data.pubkey);
    }
  });
  const unplace = (): void => {
    destroySwitchers();
    for (const el of placed) el.remove();
    placed = [];
  };

  const logoutSub = bus.on('user:logout', () => {
    unplace();
    place([]);
  });

  return {
    destroy(): void {
      bus.off(loginSub);
      bus.off(logoutSub);
      unplace();
      place([]);
    },
  };
}

/** Mount the Focus Shell with the ED-b settings drawer. */
export function mountFocusShell(): void {
  if (document.getElementById(SHELL_ID)) return;
  // Focus UI switch mid-session: stop + remove the (about-to-be-hidden)
  // classic view — it would otherwise keep its orchestrator polling and
  // live subscriptions running under v2 (v1-silencing rule).
  ViewMountingService.getInstance().unmountCurrentView();
  const shell = document.createElement('div');
  shell.id = SHELL_ID;
  shell.className = 'focus-shell';

  // The v1 switch — lives in the settings sidebar's Interface section
  // (it used to sit in the SV top bar, before that was absorbed into the
  // sidebar; before THAT in the ED-t panel, whose tab covered the top
  // circles). Logic: the panel exists only under the new interface, so
  // the switch renders OFF — turning it ON switches to v1 (the shell
  // unmounts immediately, the ON state is never seen).
  const switchBack = new Switch({
    label: _('Switch to v1'),
    checked: false,
    onChange: checked => {
      if (!checked) return;
      setFocusUiEnabled(false);
      // Back to the classic home: navigate('/') re-mounts the timeline
      // view (the shell may have left the URL anywhere).
      Router.getInstance().navigate('/', true);
      // Restore the classic layout classes immediately.
      void LayoutService.getInstance().refresh();
      ToastService.show(_('Classic interface active'), 'success');
    },
  });
  // No wrapper: parse the render output, take the .switch-container root
  // (setupEventListeners queries within — the switch element itself).
  const switchBackParse = document.createElement('div');
  switchBackParse.innerHTML = switchBack.render();
  const switchBackEl = switchBackParse.firstElementChild as HTMLElement;
  switchBack.setupEventListeners(switchBackEl);

  // Data Saver — the v2 counterpart of the v1 sidebar switch. Android only
  // (the mode does not exist elsewhere); the tier half of the gate is CSS:
  // the row is hidden from the tablet breakpoint on (see _focus-shell.scss),
  // matching the service's effective-OFF above 768px. The stored flag stays
  // untouched while hidden, so every tier computes the state a reload would.
  let dataSaverGuest: HTMLElement | null = null;
  if (PlatformService.getInstance().isAndroid) {
    const dataSaverSwitch = new Switch({
      label: _('Data Saver'),
      checked: isDataSaverEnabled(),
      onChange: checked => setDataSaverEnabled(checked),
    });
    // Same parse-and-take-the-root pattern as the v1 switch above.
    const dataSaverParse = document.createElement('div');
    dataSaverParse.innerHTML = dataSaverSwitch.render();
    dataSaverGuest = dataSaverParse.firstElementChild as HTMLElement;
    dataSaverSwitch.setupEventListeners(dataSaverGuest);
    dataSaverGuest.classList.add('v2-data-saver-row');
  }

  // The stage: the free central surface area under the ED overlays —
  // the FS grid of primary domain circles lands here.
  const stageEl = document.createElement('div');
  stageEl.id = 'focus-stage';
  stageEl.className = 'focus-stage';
  shell.appendChild(stageEl);

  // Brand watermark: the logo sits huge and faint BEHIND the home grid —
  // a start-screen flourish. Once a domain is focused, the center column
  // covers it and it fades out entirely.
  const brand = document.createElement('div');
  brand.className = 'focus-shell__brand';
  brand.innerHTML = `
    <svg width="0" height="0" style="position:absolute" aria-hidden="true">
      <filter id="nn-engrave" x="-10%" y="-10%" width="120%" height="120%">
        <!-- Stamped-in look: crisp, barely blurred inner walls — dark wall
             on the inner top edge, sharp light catch on the inner bottom
             edge. Both rims are clipped to the mark's silhouette. -->
        <feOffset in="SourceAlpha" dx="0" dy="3" result="down"/>
        <feGaussianBlur in="down" stdDeviation="0.3" result="down-blur"/>
        <feComposite in="SourceAlpha" in2="down-blur" operator="out" result="top-rim"/>
        <feFlood flood-color="rgb(0 0 0 / 0.85)" result="dark"/>
        <feComposite in="dark" in2="top-rim" operator="in" result="dark-rim"/>
        <feOffset in="SourceAlpha" dx="0" dy="-3.5" result="up"/>
        <feGaussianBlur in="up" stdDeviation="0.3" result="up-blur"/>
        <feComposite in="SourceAlpha" in2="up-blur" operator="out" result="bot-rim"/>
        <feFlood flood-color="rgb(255 255 255 / 0.4)" result="light"/>
        <feComposite in="light" in2="bot-rim" operator="in" result="light-rim"/>
        <feMerge>
          <feMergeNode in="SourceGraphic"/>
          <feMergeNode in="dark-rim"/>
          <feMergeNode in="light-rim"/>
        </feMerge>
      </filter>
      <filter id="nn-engrave-icon" x="-20%" y="-20%" width="140%" height="140%">
        <!-- Same stamped-in look as #nn-engrave, tuned for the ~56px FS
             object icons (scaled offsets, boosted for small-size legibility). -->
        <feOffset in="SourceAlpha" dx="0" dy="1.3" result="down"/>
        <feGaussianBlur in="down" stdDeviation="0.25" result="down-blur"/>
        <feComposite in="SourceAlpha" in2="down-blur" operator="out" result="top-rim"/>
        <feFlood flood-color="rgb(0 0 0 / 0.9)" result="dark"/>
        <feComposite in="dark" in2="top-rim" operator="in" result="dark-rim"/>
        <feOffset in="SourceAlpha" dx="0" dy="-1.4" result="up"/>
        <feGaussianBlur in="up" stdDeviation="0.25" result="up-blur"/>
        <feComposite in="SourceAlpha" in2="up-blur" operator="out" result="bot-rim"/>
        <feFlood flood-color="rgb(255 255 255 / 0.7)" result="light"/>
        <feComposite in="light" in2="bot-rim" operator="in" result="light-rim"/>
        <feMerge>
          <feMergeNode in="SourceGraphic"/>
          <feMergeNode in="dark-rim"/>
          <feMergeNode in="light-rim"/>
        </feMerge>
      </filter>
    </svg>
    <svg class="focus-shell__brand-wheel" aria-hidden="true"><use href="#nn-logo"/></svg>`;
  stageEl.appendChild(brand);

  stage = new FocusStage(stageEl);
  stage.mount();

  const stageInstance = stage;

  // The switcher bar rides the ui-settings section, the v1 switch the
  // inspectors section — both handed to the stage for placement/riding.
  stageInstance.mountSettingsGuests('inspectors', [switchBackEl]);
  switchBar = mountSwitchBar(els =>
    // The Data Saver row joins the switcher bar's ui-settings guests — but
    // only when the bar actually places rows (logout places [] to clear).
    stageInstance.mountSettingsGuests(
      'ui-settings',
      dataSaverGuest && els.length > 0 ? [...els, dataSaverGuest] : els
    )
  );

  // Object settings drawer (ED-b, bottom) as overlay — heights live in
  // SCSS (--panel-h) and are read at mount; numbers here are fallbacks.
  const edB = new EdgeDrawer(
    'ed-b',
    300,
    // The closed tab advertises parked hidden features — the STORE is the
    // truth (the panel DOM is empty while closed, it mounts on open).
    () => loadHiddenObjectIds().length > 0
  );
  edB.mount(shell);

  // Object settings (gear action): the stage mounts the focused object's
  // settings panel into the ED-b panel and opens/closes the drawer.
  stage.bindSettingsDrawer(edB);

  document.getElementById('app')?.appendChild(shell);

  // The home grid IS '/'. A switch from a classic route (e.g. /settings/ui)
  // rewrites the URL in place — no view mounting, no history entry. A
  // boot/reload ON a shell-owned URL restores the mapped state: object
  // routes (e.g. /timeline) AND detail deep-links (/note/:nevent,
  // /profile/:npub, /profile/edit) — the address survives reloads.
  // Unmapped boot paths (classic-only routes) fall back to the grid.
  const bootPath = window.location.pathname;
  void stage.syncFromUrl(bootPath).then(restored => {
    if (!restored) Router.getInstance().replaceUrl('/');
  });

  // Focus navigation seam: while the shell lives, note/article clicks etc.
  // render inside the focused column — the stage routes view types across
  // objects (see focusStage.handleFocusNav).
  setFocusUiNavHandler(
    (viewType, param) => stage?.handleFocusNav(viewType, param) ?? false
  );
}

/** Remove the Focus Shell (idempotent); tears down the stage surfaces. */
export function unmountFocusShell(): void {
  setFocusUiNavHandler(null);
  switchBar?.destroy();
  switchBar = null;
  stage?.destroy();
  stage = null;
  document.getElementById(SHELL_ID)?.remove();
}
