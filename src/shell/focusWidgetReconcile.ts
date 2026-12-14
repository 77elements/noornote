/**
 * focusWidgetReconcile — the widget decision core (Inventory Principle).
 *
 * Pure logic, no DOM, no NDK: which sidebar widgets are entitled to exist
 * (visibility rules) and how live hosts reconcile against freshly resolved
 * widget instances. `focusStage.ts` owns the DOM and the ensure-load side
 * effect; this module owns the decisions so the Inventory Principle is
 * unit-testable (docs/todos/v2/inventory-principle-enforcement.md).
 */

/** Structural widget contract for the FV side-stack slots (v2). */
export interface FocusWidgetLike {
  setFocusHost(host: HTMLElement | null): void;
}

/**
 * Widget ids (FV side-stack widgets) mounted into the sidebar. Only ids
 * listed here get a slot; the widget instance comes from the addon runtime
 * (structural contract, see FocusWidgetLike) — except the core chrome
 * widgets (web-update: service-backed reload card; whats-new: a locked
 * static page has no addon runtime) — the stage provides those instances
 * directly. DOM order in the widgets section = the persisted
 * FOCUS_WIDGET_ORDER (defaults to this array's order — web-update rides
 * FIRST, top of the stack).
 */
export const WIDGET_IDS = [
  'web-update',
  'whats-new',
  'wallet-balance',
  'btc-price',
  'nostr-majlis',
  'nostr-majlis-quran',
  'live-streams',
  'live-streams-mini-player',
  'trending',
] as const;

/**
 * Widget ids contributed by a domain — hiding the domain removes its
 * widgets (RAM principle); the gate additionally refuses entitlement for
 * hidden domains so their runtimes are never ensure-loaded by a widget
 * miss.
 */
export const WIDGETS_BY_DOMAIN: Readonly<Record<string, readonly string[]>> = {
  'whats-new': ['whats-new'],
  'live-streams': ['live-streams', 'live-streams-mini-player'],
  majlis: ['nostr-majlis', 'nostr-majlis-quran'],
  'btc-price': ['btc-price'],
  'wallet-balance': ['wallet-balance'],
  trending: ['trending'],
};

/** The domain a widget id belongs to — undefined for unknown ids. */
export function domainOfWidget(id: string): string | undefined {
  for (const [domainId, widgetIds] of Object.entries(WIDGETS_BY_DOMAIN)) {
    if (widgetIds.includes(id)) return domainId;
  }
  return undefined;
}

/** Live flag snapshot the gate decides from (stage reads the real stores). */
export interface WidgetGateDeps {
  /** Currently hidden object ids (ED-b panel) — hidden = no widget. */
  hidden: readonly string[];
  liveStreams: {
    enabled: boolean;
    sidebarWidget: boolean;
    backgroundPin: boolean;
  };
  nostrMajlis: { sidebarWidget: boolean; quranDaily: boolean };
  btcPrice: { enabled: boolean; sidebarWidget: boolean };
  trending: { enabled: boolean; sidebarWidget: boolean };
  walletBalance: { connected: boolean };
  /** web-update reload card: core chrome, entitled by the service's
   * sticky detection state alone (no addon flag, no hidden domain). */
  webUpdate: { available: boolean };
  /** whats-new hint: version-scoped, per-account dismissal (X button).
   * Not an object flag — the LOCKED domain stays visible regardless. */
  whatsNew: { dismissed: boolean };
}

/**
 * Is this widget entitled to exist right now? The Inventory Principle in
 * one function: SV inventory (sidebar widgets) exists by VISIBILITY —
 * addon enabled + widget switch ON + domain not hidden — never by focus.
 * A false answer also blocks the ensure-load (no zombie runtime whose
 * widget would never render).
 */
export function widgetAllowed(id: string, deps: WidgetGateDeps): boolean {
  const domainId = domainOfWidget(id);
  if (domainId && deps.hidden.includes(domainId)) return false;
  switch (id) {
    case 'live-streams':
      return deps.liveStreams.enabled && deps.liveStreams.sidebarWidget;
    case 'live-streams-mini-player':
      // Shows only while a background stream is pinned — independent of
      // the sidebar-widget setting.
      return deps.liveStreams.backgroundPin;
    case 'nostr-majlis':
      return deps.nostrMajlis.sidebarWidget;
    case 'nostr-majlis-quran':
      return deps.nostrMajlis.quranDaily;
    case 'btc-price':
      return deps.btcPrice.enabled && deps.btcPrice.sidebarWidget;
    case 'trending':
      return deps.trending.enabled && deps.trending.sidebarWidget;
    case 'wallet-balance':
      // Exactly two criteria (user spec): a live NWC connection AND the
      // object visible in the SV (unhidden — the generic domain check at
      // the top of this function). No addon-flag condition here: the flag
      // gates the RUNTIME (AddonLoader), not the widget slot.
      return deps.walletBalance.connected;
    case 'web-update':
      // Core chrome — the reload card shows exactly while the service
      // holds a detected newer deployment (sticky, single-shot per tab).
      return deps.webUpdate.available;
    case 'whats-new':
      // Core chrome on a LOCKED domain — entitled by visibility alone;
      // the X-dismiss is version-scoped (returns next release), not an
      // object off-switch.
      return !deps.whatsNew.dismissed;
    default:
      return false;
  }
}

/** One reconciliation decision per widget id. */
export type WidgetAction =
  | { kind: 'mount'; id: string; widget: FocusWidgetLike }
  | { kind: 'rebind'; id: string; widget: FocusWidgetLike }
  | { kind: 'drop'; id: string };

/**
 * Reconcile the stored widget hosts against freshly resolved widget
 * instances: `mount` (runtime came up, no host yet), `rebind` (the
 * runtime re-init replaced the instance — account switch), `drop` (the
 * widget is gone — flag off, domain hidden, runtime destroyed). The
 * session-boundary re-arm feeds dead runtimes in and gets `drop` +
 * ensure-load side effects from the stage's resolver — the 2026-11-30
 * widget-loss fix.
 */
export function reconcileWidgetHosts(
  ids: readonly string[],
  resolved: ReadonlyMap<string, FocusWidgetLike | null>,
  stored: ReadonlyMap<string, FocusWidgetLike>
): WidgetAction[] {
  const actions: WidgetAction[] = [];
  for (const id of ids) {
    const current = resolved.get(id) ?? null;
    const existing = stored.get(id);
    if (current && !existing) {
      actions.push({ kind: 'mount', id, widget: current });
    } else if (current && existing && current !== existing) {
      actions.push({ kind: 'rebind', id, widget: current });
    } else if (!current && existing) {
      actions.push({ kind: 'drop', id });
    }
  }
  return actions;
}
