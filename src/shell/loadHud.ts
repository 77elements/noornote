/**
 * Load HUD (v2) — the typed-trigger proof widget ("loadmon" on any
 * non-input surface): a small terminal-style panel, bottom right, that
 * shows LIVE what the load promise delivers — relay/addon/hidden counts
 * plus a human-readable event feed narrated by diffing the live state
 * every second: "Live Streams object unloaded · 23 KB of code unloaded
 * · Relay activity stopped". Code sizes are real build-measured numbers
 * (scripts/addon-code-sizes.ts → src/generated/addonCodeSizes.ts), not
 * estimates. Built for DEMO: hand the machine to someone, hide an
 * object, the widget narrates the shutdown as it happens. Nothing here
 * is dev-gated — the whole point is proving it to non-developers — but
 * it is strictly opt-in (typed trigger, session only, no persistence,
 * no menu entry, no i18n).
 *
 * Mounts on <body> (portalled out of the shell DOM) so it survives focus
 * navigation, object opens and hide/unhide re-renders. Self-contained
 * 1 s poll; destroy contract clears the interval + detaches.
 */

import { NostrTransport } from '../services/transport/NostrTransport';
import { AddonLoader } from '../addons/AddonLoader';
import { loadHiddenObjectIds } from './hiddenObjectsStore';
import { HIDDEN_ADDON_DOMAINS } from './hiddenAddonDomains';
import { FOCUS_DOMAINS } from './focusDomains';

/** Newest-first event blocks, capped (each block = 1..n lines). */
const MAX_EVENTS = 8;

/**
 * Known fixed live-subscription ids → the v2 object that owns them.
 * Any id NOT in this table cannot come from the v2 shell's object
 * machinery (these six are all of it) — it is classic (v1-path) code
 * and gets its raw id + "(v1)" so a v1 remnant can never hide behind
 * a friendly label. Interaction-subs from classic view code (e.g.
 * live-stats-<noteId> while a note is open) land in that bucket too —
 * legit when view-driven, but visibly sourced.
 */
const SUB_OWNERS: Readonly<Record<string, string>> = Object.freeze({
  'dm-subscription': 'DMs (v2)',
  'notifications-ptag': 'Notifications (v2)',
  'notifications-etag': 'Notifications (v2)',
  'nostr-majlis-dhikr-rounds': 'Nostr Majlis (v2)',
  'nostr-majlis-dhikr-commits': 'Nostr Majlis (v2)',
  'nostr-majlis-dhikr-moderation': 'Nostr Majlis (v2)',
});

/**
 * "Notifications (v2) ×2, DMs (v2)" — grouped owners of the live subs.
 * Unknown ids show as their raw (truncated) id + "(v1)" so nothing is
 * invisible and the v1-still-legit claim stays checkable at a glance.
 */
function subsBy(subs: string[]): string {
  const counts = new Map<string, number>();
  for (const id of subs) {
    const known = SUB_OWNERS[id];
    const label =
      known ?? `${id.length > 20 ? `${id.slice(0, 19)}…` : id} (v1)`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([label, n]) =>
    n > 1 ? `${label} ×${n}` : label
  );
  const joined = parts.join(', ');
  return joined.length > 110 ? `${joined.slice(0, 109)}…` : joined;
}

/** Transport fetch caller strings → readable labels (raw string fallback). */
const FETCH_OWNERS: Readonly<Record<string, string>> = Object.freeze({
  FeedOrch: 'Timeline',
  'FeedOrch-PV': 'Timeline (PV)',
  ThreadOrch: 'Thread',
  search: 'Search',
  dhikr: 'Majlis',
  unlabeled: 'unlabeled (no caller tag)',
});

/** Grouped caller labels of the live fetches — analog to subsBy(). */
function fetchesBy(callers: string[]): string {
  const counts = new Map<string, number>();
  for (const raw of callers) {
    const known = FETCH_OWNERS[raw];
    const label = known ?? (raw.length > 20 ? `${raw.slice(0, 19)}…` : raw);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([label, n]) =>
    n > 1 ? `${label} ×${n}` : label
  );
  const joined = parts.join(', ');
  return joined.length > 110 ? `${joined.slice(0, 109)}…` : joined;
}

let hudEl: HTMLElement | null = null;
let pollTimer: number | null = null;
let events: string[][] = [];
let lastSubs: Set<string> | null = null;
let lastAddons: Set<string> | null = null;
let lastHidden: Set<string> | null = null;
/** Last rendered rows HTML — identical output is not re-written, so a
 * text selection the user is making inside the HUD survives the 1 s poll. */
let lastRowsHtml: string | null = null;
/** Baseline sub count at HUD-open — the "saved" row shows the live delta. */
let baselineSubs = 0;
/** Baseline object set at HUD-open — the objects row shows "+N new". */
let baselineAddons: Set<string> = new Set();

function domainLabel(id: string): string {
  return FOCUS_DOMAINS.find(d => d.id === id)?.label ?? id;
}

/** Focus-domain label for an addon registry id (fallback: humanized id). */
function addonLabel(addonId: string): string {
  for (const [domainId, mapped] of Object.entries(HIDDEN_ADDON_DOMAINS)) {
    if (mapped === addonId) return domainLabel(domainId);
  }
  return addonId
    .split('-')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function pushEvent(lines: string[]): void {
  events.unshift(lines);
  if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
}

/**
 * Diff the fresh snapshot against the last one and narrate the deltas
 * as demo-readable event blocks. First call only sets the baseline —
 * the widget never invents events for state that predates opening it.
 */
function collectEvents(
  subs: Set<string>,
  addons: Set<string>,
  hidden: Set<string>
): void {
  const first = lastHidden === null;
  const prevHidden = lastHidden ?? new Set<string>();
  const prevAddons = lastAddons ?? new Set<string>();
  const prevSubCount = lastSubs === null ? subs.size : lastSubs.size;
  lastHidden = hidden;
  lastAddons = addons;
  lastSubs = subs;
  if (first) {
    baselineSubs = subs.size;
    baselineAddons = addons;
    return;
  }

  let subsDropped = subs.size < prevSubCount;
  for (const id of hidden) {
    if (!prevHidden.has(id)) pushEvent([`${domainLabel(id)} hidden`]);
  }
  for (const id of prevHidden) {
    if (!hidden.has(id)) pushEvent([`${domainLabel(id)} unhidden`]);
  }
  for (const addonId of prevAddons) {
    if (addons.has(addonId)) continue;
    const lines = [`${addonLabel(addonId)} object unloaded`];
    if (subsDropped) {
      lines.push('Relay activity stopped');
      subsDropped = false;
    }
    pushEvent(lines);
  }
  let subsAdded = subs.size > prevSubCount;
  for (const addonId of addons) {
    if (prevAddons.has(addonId)) continue;
    subsAdded = false; // the load block already narrates the resume
    pushEvent([
      `${addonLabel(addonId)} object loaded`,
      'Relay activity resumed',
    ]);
  }
  // Subscriptions closed without an addon unload (e.g. a hidden
  // list-backed domain or the messages/notifications services shed
  // their live subs): still worth narrating.
  if (subsDropped) pushEvent(['Relay activity stopped']);
  // Subscriptions opened without an addon load (e.g. an unhidden
  // messages/notifications service fresh-starts its live subs).
  if (subsAdded) pushEvent(['Relay activity resumed']);
}

function render(): void {
  const rows = hudEl?.querySelector('[data-load-hud-rows]');
  if (!rows) return;
  const subs = NostrTransport.getInstance().getLiveSubscriptionSnapshot();
  const addons = AddonLoader.getInstance()
    .listLoadState()
    .filter(a => a.loaded)
    .map(a => a.id);
  const hidden = loadHiddenObjectIds();
  const addonSet = new Set(addons);
  collectEvents(new Set(subs.map(s => s.subId)), addonSet, new Set(hidden));
  const evHtml =
    events
      .map(
        block =>
          `<div class="load-hud__ev">${block
            .map(l => `<div class="load-hud__ev-line">${esc(l)}</div>`)
            .join('')}</div>`
      )
      .join('') ||
    '<div class="load-hud__ev"><div class="load-hud__ev-line">watching — hide an object</div></div>';
  // The "saved" row: live delta vs the baseline captured at HUD-open —
  // exactly "how much do I save right now" for the demo (subs only —
  // code bytes are browser-invisible, MB-level numbers live in DevTools).
  const savedSubs = baselineSubs - subs.length;
  const savedRow =
    savedSubs !== 0
      ? `<div class="load-hud__row load-hud__row--head">saved ${savedSubs} sub${savedSubs === 1 ? '' : 's'}</div>`
      : '';
  const byText = subsBy(subs.map(s => s.subId));
  const fetches = NostrTransport.getInstance().getFetchActivitySnapshot();
  const newObjects = addons.filter(id => !baselineAddons.has(id)).length;
  const objectsText =
    newObjects > 0
      ? `objects ${baselineAddons.size} + ${newObjects} new`
      : `objects ${addons.length}`;
  const html = `
    <div class="load-hud__row load-hud__row--head">relay subs ${subs.length}</div>
    ${byText ? `<div class="load-hud__row load-hud__row--sub">by: ${esc(byText)}</div>` : ''}
    <div class="load-hud__row load-hud__row--head">relay fetches ${fetches.active} live · peak ${fetches.peak} · ${fetches.last60s}/60s</div>
    ${fetches.callers.length ? `<div class="load-hud__row load-hud__row--sub">by: ${esc(fetchesBy(fetches.callers))}</div>` : ''}
    <div class="load-hud__row load-hud__row--head">${esc(objectsText)}</div>
    <div class="load-hud__row load-hud__row--head">hidden ${hidden.length}</div>
    ${savedRow}
    <div class="load-hud__row load-hud__row--head">events</div>
    ${evHtml}
  `;
  // Skip the DOM write when nothing changed — re-writing innerHTML
  // every second would destroy any text selection the user is making.
  if (html !== lastRowsHtml) {
    rows.innerHTML = html;
    lastRowsHtml = html;
  }
}

function tick(): void {
  try {
    render();
  } catch {
    /* a torn-down service mid-poll — next tick retries */
  }
}

/** Open (or refresh) the HUD. Idempotent — the trigger word re-opens it. */
export function openLoadHud(): void {
  if (hudEl) {
    tick();
    return;
  }
  events = [];
  lastSubs = null;
  lastAddons = null;
  lastHidden = null;
  lastRowsHtml = null;
  hudEl = document.createElement('div');
  hudEl.className = 'load-hud';
  hudEl.dataset.loadHud = '';
  hudEl.innerHTML = `
    <div class="load-hud__head">
      <span class="load-hud__title">load monitor</span>
      <button type="button" class="load-hud__close" data-load-hud-close aria-label="close">×</button>
    </div>
    <div class="load-hud__rows" data-load-hud-rows></div>
  `;
  hudEl
    .querySelector('[data-load-hud-close]')
    ?.addEventListener('click', closeLoadHud);
  document.body.appendChild(hudEl);
  render();
  pollTimer = window.setInterval(tick, 1000);
}

/** Destroy contract: interval cleared, element detached, state dropped. */
export function closeLoadHud(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  hudEl?.remove();
  hudEl = null;
  events = [];
  lastSubs = null;
  lastAddons = null;
  lastHidden = null;
  lastRowsHtml = null;
}
