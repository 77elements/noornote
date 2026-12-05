/**
 * Focus object sets (v2) — named bundles of visible objects.
 *
 * The settings-sidebar dropdown lists these; picking one applies it in ONE step:
 * every registry id not listed `visible` is hidden (the same machinery
 * as the per-object hide button — one save → one event → addon shutdown
 * diff + grid update + ED-b chips rebuild). The catalog is code-defined
 * (curated, meaningful bundles); the current state is never stored
 * separately — the dropdown derives "active" by exact match against the
 * live hidden set.
 */

import { FOCUS_DOMAINS } from './focusDomains';
import { loadHiddenObjectIds, saveHiddenObjectIds } from './hiddenObjectsStore';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';
import { sanitizeHiddenIds } from './focusDependencyGraph';
import { _ } from '../i18n';
import { diagLog } from '../services/DiagnosticLogger';

export interface FocusObjectSet {
  id: string;
  /** Translated label — getter (see FOCUS_DOMAINS.label: module loads
   * before the i18n catalog applies, eager strings freeze in English). */
  label: string;
  /** Registry ids that stay visible — everything else is hidden. */
  visible: string[];
}

/** The Social min. core — Social max. builds on it (shared list, one
 * source: the max. set is min. + extras by definition). `about` rides in
 * every set: it carries the legal information (locked domain). */
const SOCIAL_MIN_VISIBLE = [
  'social',
  'follows',
  'notifications',
  'muted',
  'profile',
  'about',
];

/** Social max. = the min. core + the read/browse extras (user-picked
 * list) — everything else stays hidden. */
const SOCIAL_MAX_VISIBLE = [
  ...SOCIAL_MIN_VISIBLE,
  'bookmarks',
  'tribes',
  'search',
  'custom-emojis',
  'follow-packs',
  'media',
  'scheduled-posts',
  'analytics',
  'badges',
  'follower-notification',
  'word-filter',
];

export const FOCUS_OBJECT_SETS: FocusObjectSet[] = [
  {
    id: 'social-minimal',
    get label() {
      return _('Social min.');
    },
    visible: SOCIAL_MIN_VISIBLE,
  },
  {
    id: 'social-max',
    get label() {
      return _('Social max.');
    },
    visible: SOCIAL_MAX_VISIBLE,
  },
  {
    id: 'other-stuff',
    get label() {
      return _('Other Stuff');
    },
    // Nostr backronym: "Notes and other stuff transmitted by relays" —
    // this workspace is the other stuff: the STRICT complement of Social
    // max. (no social objects at all, computed so a future non-social
    // domain lands here automatically), plus the two the dependency graph
    // forces in: notifications (articles/marketplace/live-streams require
    // it) and profile (locked).
    visible: [
      ...FOCUS_DOMAINS.map(d => d.id).filter(
        id => !SOCIAL_MAX_VISIBLE.includes(id)
      ),
      'notifications',
      'profile',
      'about', // locked — the complement alone would drop it
    ],
  },
  {
    id: 'everything',
    get label() {
      return _('Everything');
    },
    // Full registry, computed — a future domain is included automatically.
    visible: FOCUS_DOMAINS.map(d => d.id),
  },
];

/** Hidden ids for a set: every registry id not listed visible. Locked
 * domains are filtered out by the store's sanitizer on save. */
export function hiddenIdsForSet(set: FocusObjectSet): string[] {
  const all = FOCUS_DOMAINS.map(d => d.id);
  return all.filter(id => !set.visible.includes(id));
}

/** The full registry id list — the graph module stays pure. */
const ALL_DOMAIN_IDS = FOCUS_DOMAINS.map(d => d.id);

// ── Custom object sets (user-saved workspaces) ──────────────────────

export interface CustomObjectSet {
  id: string;
  /** User-chosen label, max 10 chars. */
  name: string;
  /** Persisted hidden ids — the complement of the visible set. */
  hidden: string[];
}

/** Upper bound for user-saved workspaces (product decision). */
export const MAX_CUSTOM_OBJECT_SETS = 3;

/** The persisted custom sets, validated against the registry (stale ids
 * dropped by the same sanitizer the hidden store uses). */
export function loadCustomObjectSets(): CustomObjectSet[] {
  const stored = PerAccountLocalStorage.getInstance().get<unknown>(
    StorageKeys.FOCUS_UI_CUSTOM_SETS,
    []
  );
  if (!Array.isArray(stored)) return [];
  const sets: CustomObjectSet[] = [];
  for (const raw of stored) {
    if (typeof raw !== 'object' || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.name !== 'string') continue;
    if (!Array.isArray(r.hidden)) continue;
    sets.push({
      id: r.id,
      name: r.name.slice(0, 10),
      hidden: sanitizeHiddenIds(ALL_DOMAIN_IDS, r.hidden),
    });
  }
  return sets.slice(0, MAX_CUSTOM_OBJECT_SETS);
}

function persistCustomObjectSets(sets: CustomObjectSet[]): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.FOCUS_UI_CUSTOM_SETS,
    sets
  );
}

/** Save the CURRENT hidden state as a named custom set. Returns null
 * when all slots are taken (caller toasts). */
export function saveCustomObjectSet(name: string): CustomObjectSet | null {
  const trimmed = name.trim().slice(0, 10);
  if (!trimmed) return null;
  const sets = loadCustomObjectSets();
  if (sets.length >= MAX_CUSTOM_OBJECT_SETS) return null;
  const set: CustomObjectSet = {
    id: `custom-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 6)}`,
    name: trimmed,
    hidden: loadHiddenObjectIds(),
  };
  persistCustomObjectSets([...sets, set]);
  diagLog('system', 'custom_object_set_saved', {
    id: set.id,
    hiddenCount: set.hidden.length,
  });
  return set;
}

/** In-place rename (max 10 chars, empty names keep the old one). */
export function renameCustomObjectSet(id: string, name: string): void {
  const trimmed = name.trim().slice(0, 10);
  if (!trimmed) return;
  const sets = loadCustomObjectSets();
  persistCustomObjectSets(
    sets.map(s => (s.id === id ? { ...s, name: trimmed } : s))
  );
  diagLog('system', 'custom_object_set_renamed', { id });
}

/** Irrevocable — the hidden state itself is untouched (the user keeps
 * the current workspace, it just loses the named slot). */
export function deleteCustomObjectSet(id: string): void {
  const sets = loadCustomObjectSets().filter(s => s.id !== id);
  persistCustomObjectSets(sets);
  diagLog('system', 'custom_object_set_deleted', { id });
}

/** Apply a custom set by id: hidden ids come from the stored set. */
export function applyCustomObjectSet(id: string): string[] {
  const set = loadCustomObjectSets().find(s => s.id === id);
  if (!set) return loadHiddenObjectIds();
  const hidden = saveHiddenObjectIds(set.hidden);
  diagLog('system', 'focus_object_set_applied', {
    setId: id,
    hiddenCount: hidden.length,
  });
  return hidden;
}

/** The id of the set (predefined first, then custom) whose application
 * exactly equals the given hidden state — null = a Custom state. */
export function matchingObjectSetId(hidden: readonly string[]): string | null {
  const key = [...hidden].sort().join(',');
  for (const set of FOCUS_OBJECT_SETS) {
    if ([...hiddenIdsForSet(set)].sort().join(',') === key) return set.id;
  }
  for (const set of loadCustomObjectSets()) {
    if ([...set.hidden].sort().join(',') === key) return set.id;
  }
  return null;
}

/** Apply a set: hide everything not in its visible list. Idempotent. */
export function applyObjectSet(setId: string): string[] {
  const set = FOCUS_OBJECT_SETS.find(s => s.id === setId);
  if (!set) return loadHiddenObjectIds();
  const hidden = saveHiddenObjectIds(hiddenIdsForSet(set));
  diagLog('system', 'focus_object_set_applied', {
    setId,
    hiddenCount: hidden.length,
  });
  return hidden;
}
