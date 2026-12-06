/**
 * Focus surface base: list ↔ detail (v2).
 *
 * The shared behavior behind every focus domain whose content is "a
 * cached list view; clicking an entry swaps a detail view into the
 * column; back returns to the list" (articles, social — future domains
 * follow the field-tested shape: videos, recipes, …). A domain surface
 * only provides config: view factories, the navigation seam's view
 * type, and the URL routes.
 *
 * Element lifecycle is owned by the FocusSurfaceFrame — views' destroy()
 * methods do not detach their elements, so the frame is the single place
 * that guarantees exactly one content element in the stage's column slot
 * (a leftover detail would push the list down → phantom gap above the
 * first card).
 */

import type {
  FocusDomainSurface,
  FocusDomainSurfaceView,
  FocusSettingsView,
} from './focusDomains';
import type { FocusDetailVariant, FocusUrlState } from './focusUrlState';
import {
  createFocusSurfaceFrame,
  type FocusSurfaceFrame,
} from './focusSurfaceFrame';
import { pushFocusUrl, replaceFocusUrl } from './focusHistorySync';
import {
  applyScrollState,
  captureScrollState,
  type ScrollSnapshot,
} from '../helpers/scrollMemory';

/** Minimal shape every surface view already fulfills. */
export interface SurfaceViewHandle {
  getElement(): HTMLElement;
  destroy(): void;
  /**
   * Pull-to-refresh (v2, Android): re-run the view's own data fetch —
   * the cheap internal path (no view rebuild). Optional: surfaces fall
   * back to destroy + recreate when the view offers none.
   */
  refresh?: () => Promise<void> | void;
  /**
   * Tabbed views notify their surface when the user switches a tab, so the
   * surface can sync the URL (focusTabbedObjectSurface wires this).
   */
  onTabChange?: (tabId: string) => void;
}

export interface FocusListDetailSurfaceConfig {
  /**
   * View type this surface owns in the focus navigation seam. Optional:
   * a list+composer surface without its own detail (e.g. media — note
   * clicks morph to the social object) omits navViewType/detailRoute/
   * createDetail and carries only a secondary.
   */
  navViewType?: string;
  /** URL route while the list is shown. */
  listRoute: string;
  /** URL route while a detail is shown (variant appends its suffix). */
  detailRoute?: (param: string, variant?: FocusDetailVariant) => string;
  /** Create the cached list view (called once, lazily). */
  createList: () => Promise<SurfaceViewHandle>;
  /** Create the detail view for a focus-navigation param (variant-aware). */
  createDetail?: (
    param: string,
    variant?: FocusDetailVariant
  ) => Promise<SurfaceViewHandle>;
  /**
   * Reply-variant seam: when the stage routes this view type (the reply
   * composer on a note/article detail), the surface opens its detail in
   * reply mode — the composer replaces the detail view and the URL gets
   * the /reply suffix (e.g. /note/:ref/reply).
   */
  replyNavViewType?: string;
  /**
   * Notes-variant seam (the reply mechanism, another detail variant):
   * e.g. the follow-packs object routes this view type to its pack-notes
   * timeline — the timeline replaces the pack detail and the URL gets
   * the /notes suffix (/follow-pack/:naddr/notes).
   */
  notesNavViewType?: string;
  /**
   * Optional composer detail this surface answers to in the focus
   * navigation seam (e.g. the social composer at /timeline/new-note).
   * Opened via handleFocusNav for its view type. A param-aware composer
   * (e.g. the marketplace edit-listing flow) additionally carries
   * `paramRoute` — openSecondaryDetail(param) then pushes the param URL
   * and the factory receives it (edit mode).
   */
  secondary?: {
    /**
     * View type(s) this secondary detail answers to (e.g. the marketplace
     * composer answers to both write-listing and edit-listing).
     */
    navViewType: string | string[];
    /** URL route while the secondary detail is shown (param-less). */
    route: string;
    /** URL route for a param-carrying open (edit flows). */
    paramRoute?: (param: string) => string;
    /** Create the secondary detail view (param = edit mode when set). */
    createDetail: (param?: string) => Promise<SurfaceViewHandle>;
    /**
     * Per-object settings for the ED-b while THIS secondary detail is
     * shown (the gear swaps its panel content). Dynamic import so the
     * shell never statically references addon code. Null/omitted → the
     * stage falls back to def.createSettings().
     */
    settings?: () => Promise<FocusSettingsView>;
  };
}

export class FocusListDetailSurface implements FocusDomainSurfaceView {
  protected frame: FocusSurfaceFrame;
  private list: SurfaceViewHandle | null = null;
  /** The constructor's pending list creation (awaited by openDetail). */
  private listPromise: Promise<void> | null = null;
  private detail: SurfaceViewHandle | null = null;
  /** The param of the detail currently shown (null = list state). */
  private detailParam: string | null = null;
  /** True while the secondary (composer) detail is shown. */
  private detailIsSecondary = false;
  /** True while the detail shows in its reply variant (composer). */
  private detailIsReply = false;
  /** True while the detail shows in its notes variant (timeline). */
  private detailIsNotes = false;
  /** The param of the composer (edit mode), null = param-less open. */
  private secondaryParam: string | null = null;
  /**
   * The list's scroll state at the moment the detail opened (column slot
   * + every internal scroller) — restored on back / list return. One
   * mechanism for every list shape: column-scrolled views and
   * internal-scroller views alike (helpers/scrollMemory).
   */
  private listScrollSnapshot: ScrollSnapshot = { entries: [] };

  /** The focus column's scroll container (the stage's surface slot). */
  protected get scrollSlot(): HTMLElement | null {
    return this.frame.slot;
  }

  /**
   * Snapshot the list's scroll state BEFORE the swap detaches the list
   * (a detached scroller reads 0). Only while the list is actually
   * showing — a detail opened on top of an open detail must not
   * overwrite the snapshot with the detached offsets; the list hasn't
   * been seen since its last capture.
   */
  private captureListScroll(): void {
    if (!this.detail) {
      this.listScrollSnapshot = captureScrollState(this.scrollSlot);
    }
  }

  /**
  /**
   * Pause/resume the list's background work around the detail swap —
   * the same contract the classic Router runs via ViewLifecycleManager
   * (unmount → save + pause, mount → restore + resume). Without the
   * pause the timeline's poller keeps inserting new notes into the
   * DETACHED list element (no IO compensation there) — every back would
   * land off by whatever arrived while reading the detail.
   */
  private pauseList(): void {
    (this.list as { pause?: () => void } | null)?.pause?.();
  }

  private resumeList(): void {
    (this.list as { resume?: () => void } | null)?.resume?.();
  }

  constructor(private readonly config: FocusListDetailSurfaceConfig) {
    this.frame = createFocusSurfaceFrame();
    // List mounts immediately — the surface IS the domain's content.
    this.listPromise = config.createList().then(list => {
      this.list = list;
      this.frame.swapToList(list.getElement());
      // The list may resolve AFTER the stage built the fv-header (the
      // action cell asked while this.list was still null → empty lead).
      // One rebuild request once the element exists.
      this.frame.requestHeaderRebuild();
    });
  }

  /** The surface contract: this object doubles as the view handle. */
  asSurface(): FocusDomainSurface {
    return {
      attach: slot => this.frame.attach(slot),
      detach: () => this.frame.detach(),
      view: this,
    };
  }

  /**
   * Pull-to-refresh (Android): destroy + recreate the list view — the
   * v1 re-navigate equivalent (fresh fetch, list rebuilt at top). No-op
   * while a detail is open (the list is detached; the detail stays
   * untouched) and while the initial creation is still in flight.
   */
  async refresh(): Promise<void> {
    if (this.detail || !this.list) return;
    const old = this.list;
    this.list = null;
    old.destroy();
    const list = await this.config.createList();
    this.list = list;
    this.frame.swapToList(list.getElement());
    if (this.scrollSlot) this.scrollSlot.scrollTop = 0;
  }

  /**
   * Focus navigation seam: render a detail in-column. Returns false for
   * view types this surface does not own (falls through to the classic
   * navigation).
   */
  handleFocusNav(viewType: string, param?: string): boolean {
    if (
      this.config.replyNavViewType &&
      this.config.createDetail &&
      this.config.detailRoute &&
      viewType === this.config.replyNavViewType &&
      param
    ) {
      void this.openDetail(param, { reply: true });
      return true;
    }
    if (
      this.config.notesNavViewType &&
      this.config.createDetail &&
      this.config.detailRoute &&
      viewType === this.config.notesNavViewType &&
      param
    ) {
      void this.openDetail(param, { notes: true });
      return true;
    }
    if (
      this.config.navViewType &&
      this.config.createDetail &&
      viewType === this.config.navViewType &&
      param
    ) {
      void this.openDetail(param);
      return true;
    }
    if (
      this.config.secondary &&
      (Array.isArray(this.config.secondary.navViewType)
        ? this.config.secondary.navViewType
        : [this.config.secondary.navViewType]
      ).includes(viewType)
    ) {
      void this.openSecondaryDetail(param);
      return true;
    }
    return false;
  }

  /**
   * Open a detail view in the column (also the entry for list-view click
   * callbacks wired in the config's createList factory). A param-less
   * call routes to the secondary detail (e.g. the composer) when one is
   * configured — that is also how the stage's cross-object handoff
   * (openDetail(param?) with no param) lands on the right view.
   */
  async openDetail(
    param?: string,
    variant?: FocusDetailVariant
  ): Promise<void> {
    if (!param) {
      if (this.config.secondary) {
        await this.openSecondaryDetail();
        return;
      }
      return;
    }
    if (!this.config.createDetail || !this.config.detailRoute) return;
    // A cross-object handoff can open a detail right after the surface
    // was created — await the constructor's pending list creation so the
    // list is never created twice and its late swapToList cannot clobber
    // the detail swap below.
    if (this.listPromise) await this.listPromise;
    if (!this.list) this.list = await this.config.createList();
    // v1 unmount order: save → pause. The snapshot covers the column
    // scroll AND the list's internal scrollers (one mechanism, see
    // captureListScroll); the pause stops polling (new notes go to the
    // refresh pill instead of shifting the detached list's content).
    this.captureListScroll();
    this.pauseList();
    this.detail?.destroy();
    // Set the detail URL BEFORE creating the detail view: a view like the
    // SNV canonicalizes the address (/note/<hex> → /note/<nevent>) after
    // its fetch resolves — with a cache hit that happens in the same
    // microtask cascade, i.e. before any URL set HERE would run. The
    // canonical form then wins, exactly like the classic Router flow.
    // PUSH (not replace): every detail open is a real history step — the
    // Global Back button / browser back walk the Router's custom stack
    // and the stage re-derives this state from the URL (restoreState).
    pushFocusUrl(this.config.detailRoute(param, variant));
    this.detail = await this.config.createDetail(param, variant);
    this.detailParam = param;
    this.detailIsSecondary = false;
    this.detailIsReply = !!variant?.reply;
    this.detailIsNotes = !!variant?.notes;
    this.frame.swapToDetail(this.detail.getElement());
    // The detail starts at the top of the column.
    if (this.scrollSlot) this.scrollSlot.scrollTop = 0;
    this.frame.setBackVisible(true);
  }

  /**
   * Per-object settings override for the gear's ED-b: while the secondary
   * detail is shown and it carries a settings factory, return its panel —
   * otherwise null (the stage falls back to the domain's default panel).
   */
  async getSettingsForCurrentState(): Promise<FocusSettingsView | null> {
    if (!this.detailIsSecondary || !this.config.secondary?.settings) {
      return null;
    }
    return this.config.secondary.settings();
  }

  /** True while a detail (primary or secondary) replaces the list. */
  isDetailOpen(): boolean {
    return this.detail !== null;
  }

  /** True while the SECONDARY (composer) detail replaces the list. */
  isSecondaryOpen(): boolean {
    return this.detail !== null && this.detailIsSecondary;
  }

  /**
   * True while a DERIVED detail state replaces the list (the composer
   * secondary or a URL-variant detail like the notes timeline) — states
   * whose history chain a deep link destroys. The stage's objectBack
   * unwinds them deterministically into the object's list when the
   * stack step below does not belong to this object.
   */
  isDerivedDetailOpen(): boolean {
    return (
      this.detail !== null && (this.detailIsSecondary || this.detailIsNotes)
    );
  }

  /**
   * The active state's fv-header lead: the LIST's lead while the list
   * state is shown (e.g. Messages' quill + options dots), the detail's
   * lead otherwise (e.g. the composer's tab selector pill). Structural
   * cast — the hook is optional on views.
   */
  headerLead(): HTMLElement | null {
    const active = (this.detail ?? this.list) as {
      headerLead?: () => HTMLElement | null;
    } | null;
    return active?.headerLead?.() ?? null;
  }

  /** Open the configured secondary (composer) detail in the column. */
  async openSecondaryDetail(param?: string): Promise<void> {
    const secondary = this.config.secondary;
    if (!secondary) return;
    // Same list-creation guarantee as openDetail (see above).
    if (this.listPromise) await this.listPromise;
    if (!this.list) this.list = await this.config.createList();
    // Same save → pause order as openDetail (see there).
    this.captureListScroll();
    this.pauseList();
    this.detail?.destroy();
    this.detail = await secondary.createDetail(param);
    this.detailIsSecondary = true;
    this.detailIsReply = false;
    this.detailIsNotes = false;
    this.secondaryParam = param ?? null;
    this.frame.swapToDetail(this.detail.getElement());
    // The composer starts at the top of the column.
    if (this.scrollSlot) this.scrollSlot.scrollTop = 0;
    this.frame.setBackVisible(true);
    pushFocusUrl(
      param && secondary.paramRoute
        ? secondary.paramRoute(param)
        : secondary.route
    );
  }

  private showList(): void {
    if (!this.list) return;
    this.detail?.destroy();
    this.detail = null;
    this.detailParam = null;
    this.detailIsSecondary = false;
    this.detailIsReply = false;
    this.detailIsNotes = false;
    this.secondaryParam = null;
    this.frame.swapToList(this.list.getElement());
    // v1 mount order: restore → resume.
    applyScrollState(this.listScrollSnapshot);
    this.resumeList();
    this.frame.setBackVisible(false);
    replaceFocusUrl(this.config.listRoute);
  }

  /** Return to the list state when the surface is detached from its column. */
  reset(): void {
    if (!this.detail) return;
    this.detail.destroy();
    this.detail = null;
    this.detailParam = null;
    this.detailIsSecondary = false;
    this.detailIsReply = false;
    this.detailIsNotes = false;
    this.secondaryParam = null;
    if (this.list) {
      this.frame.swapToList(this.list.getElement());
      applyScrollState(this.listScrollSnapshot);
      this.resumeList();
    }
    this.frame.setBackVisible(false);
  }

  back(): void {
    // Optional veto: a detail can confirm before leaving (e.g. the
    // composer's unsaved-content guard defers the back via a dialog).
    if (
      (
        this.detail as { confirmBack?: () => boolean } | null
      )?.confirmBack?.() === false
    ) {
      return;
    }
    this.showList();
  }

  /** Sync the URL with the current state (a preserved detail keeps its route).
   *  PUSH: a (re)mount is a real navigation step — the same-path guard in
   *  Router.pushUrl makes boot/restores no-ops. */
  syncUrl(): void {
    if (this.detail && this.detailIsSecondary && this.config.secondary) {
      pushFocusUrl(
        this.secondaryParam && this.config.secondary.paramRoute
          ? this.config.secondary.paramRoute(this.secondaryParam)
          : this.config.secondary.route
      );
      return;
    }
    pushFocusUrl(
      this.detail && this.detailParam && this.config.detailRoute
        ? this.config.detailRoute(
            this.detailParam,
            this.detailIsReply
              ? { reply: true }
              : this.detailIsNotes
                ? { notes: true }
                : undefined
          )
        : this.config.listRoute
    );
  }

  /**
   * History-restore (back/forward/deep-link): the URL is already correct.
   * No-op when the surface already shows the target state — a re-open of
   * the SAME detail would re-fetch and clobber a preserved scroll.
   */
  async restoreState(state: FocusUrlState): Promise<void> {
    // Leave-intent veto: a state that REPLACES the current detail (e.g.
    // the browser-back unwind from the composer route to the list, or a
    // deep link to a note while the composer is open) goes through the
    // detail's guard — the deferred dialog resumes THIS restore via
    // onDecided (the detail's closing flag then waves it through).
    if (
      this.detail &&
      this.restoreReplacesDetail(state) &&
      (
        this.detail as {
          confirmClose?: (cb: () => void) => boolean;
        } | null
      )?.confirmClose?.(() => void this.restoreState(state)) === false
    ) {
      return;
    }
    if (state.kind === 'list') {
      if (this.detail) this.showList();
      return;
    }
    if (state.kind === 'secondary') {
      if (
        this.detail &&
        this.detailIsSecondary &&
        this.secondaryParam === (state.param ?? null)
      ) {
        return;
      }
      await this.openSecondaryDetail(state.param);
      return;
    }
    if (
      this.detail &&
      !this.detailIsSecondary &&
      this.detailParam === state.param &&
      this.detailIsReply === !!state.reply &&
      this.detailIsNotes === !!state.notes
    ) {
      return;
    }
    await this.openDetail(
      state.param,
      state.reply ? { reply: true } : state.notes ? { notes: true } : undefined
    );
  }

  /** True when the URL state describes a DIFFERENT state than the one
   *  currently shown — i.e. applying it would dismiss the detail. */
  private restoreReplacesDetail(state: FocusUrlState): boolean {
    if (state.kind === 'list') return true;
    if (state.kind === 'secondary') {
      return !(
        this.detailIsSecondary && this.secondaryParam === (state.param ?? null)
      );
    }
    return (
      this.detailIsSecondary ||
      this.detailParam !== state.param ||
      this.detailIsReply !== !!state.reply ||
      this.detailIsNotes !== !!state.notes
    );
  }

  /**
   * Back-veto passthrough: the CURRENT detail decides (e.g. the composer's
   * unsaved-content guard). No detail → no veto.
   */
  confirmBack(): boolean {
    return (
      (
        this.detail as { confirmBack?: () => boolean } | null
      )?.confirmBack?.() !== false
    );
  }

  /**
   * Close-intent veto passthrough: same guard as confirmBack, but the
   * completion is the CALLER's leave action (stage close / object
   * switch) — the detail must not land on its own Back-intent default.
   */
  confirmClose(onDecided: () => void): boolean {
    return (
      (
        this.detail as {
          confirmClose?: (cb: () => void) => boolean;
        } | null
      )?.confirmClose?.(onDecided) !== false
    );
  }

  pause(): void {
    (this.list as { pause?: () => void } | null)?.pause?.();
  }

  resume(): void {
    (this.list as { resume?: () => void } | null)?.resume?.();
  }

  destroy(): void {
    this.list?.destroy();
    this.list = null;
    this.detail?.destroy();
    this.detail = null;
    this.frame.destroy();
  }
}
