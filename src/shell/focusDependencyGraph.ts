/**
 * Focus dependency graph (v2) — the SINGLE SOURCE OF TRUTH for object
 * dependencies.
 *
 * Consumers (each must read THIS module, never re-declare edges):
 * 1. Hidden objects (shell/hiddenObjectsStore.ts): the hide button is not
 *    rendered while a visible domain requires the object — docs/todos/
 *    hidden-objects.md.
 * 2. Dev load expectations (services/DevLoadExpectations.ts): hidden
 *    objects shrink the budgets/origins the guard measures; dependency
 *    edges explain WHY an object's machinery must stay loaded while its
 *    requirers are visible.
 *
 * Rule (user-approved 2026-11-18): an object is hideable only while NO
 * visible object requires it. `profile` is locked — as long as someone
 * logs into NoorNote, they have a profile. Notifications are dynamically
 * locked: every visible object whose content can be interacted with via
 * the ISL (like/repost/zap) needs them.
 *
 * PURE module — no imports beyond types, so unit tests run without the
 * surface graph. Callers pass the full registry id list (the store reads
 * it from FOCUS_DOMAINS); edge-less domains stay first-class citizens.
 * The human-readable mirror lives in docs/todos/dependency-graph.md:
 * change the graph HERE and in the SAME commit update that file.
 */

/** Domains that must never be hidden (id → reason). */
export const LOCKED_DOMAINS: Readonly<Record<string, string>> = {
  // Login/identity — every feature needs an account; a logged-in user
  // always has a profile.
  profile: 'Login/identity — every feature needs an account',
  // Legal — the About object carries the legal information (imprint,
  // privacy, licenses) every installation must be able to show.
  about: 'Legal — legal information must always be deliverable',
};

/**
 * Dependency edges: domain id → the ids it needs VISIBLE to function.
 * Domains not listed have no requirements beyond themselves.
 *
 * Edge rationale (full table: docs/todos/dependency-graph.md):
 * - interactive objects (ISL: like/repost/zap, stream comments) →
 *   notifications
 * - recipes cards morph to articles → articles
 * - social filter/list machinery → follows, muted
 * - tribes membership = follow lists → follows
 *
 * MANDATORY (not an edge — every domain needs it unconditionally):
 * profile. Login/identity is a precondition of the whole app, so profile
 * is LOCKED (never hideable) instead of being a graph edge — keeping it
 * out of the arrays documents that no hide decision ever depends on it.
 */
export const FOCUS_DOMAIN_REQUIRES: Readonly<
  Record<string, readonly string[]>
> = {
  social: ['notifications', 'follows', 'muted'],
  articles: ['notifications'],
  media: ['notifications'],
  recipes: ['notifications', 'articles'],
  tribes: ['follows'],
  marketplace: ['notifications'],
  // live-streams (with reservations): streams can be commented on and
  // those replies replied to (zap.stream behavior — client support
  // unverified). If stream replies prove to not exist in practice, the
  // edge can be dropped.
  'live-streams': ['notifications'],
  // Hashtag alerts: the Search button hands the hashtag to the search
  // object (/search — /hashtag-alerts' flow returns there on subscribe);
  // subscription notes arrive as notifications.
  'hashtag-subscriptions': ['search', 'notifications'],
  // Remaining addon objects (custom-emojis, note-taking, scheduled-posts,
  // analytics, badges, feedback-board, bulk-delete, majlis,
  // follower-notification, group-chats, wallet-balance, word-filter,
  // faces): no edges — solo objects.
};

/** Pure: the ids currently visible = registry minus hidden (locked ids
 *  can never be hidden — sanitized upstream). */
export function visibleDomainIds(
  allDomainIds: readonly string[],
  hiddenIds: readonly string[]
): string[] {
  return allDomainIds.filter(id => !hiddenIds.includes(id));
}

/**
 * Why an object can't be hidden RIGHT NOW — the tooltip contract of the
 * circles' disabled hide affordance. Locked ids carry their fixed
 * reason, everything else lists the currently visible requirers. Null
 * = hideable.
 */
export type HideBlockReason =
  | { kind: 'locked'; reason: string }
  | { kind: 'required'; requirers: string[] };

export function hideBlockReason(
  id: string,
  allDomainIds: readonly string[],
  hiddenIds: readonly string[]
): HideBlockReason | null {
  if (id in LOCKED_DOMAINS) {
    return { kind: 'locked', reason: LOCKED_DOMAINS[id] as string };
  }
  const requirers = visibleDomainIds(allDomainIds, hiddenIds).filter(visible =>
    FOCUS_DOMAIN_REQUIRES[visible]?.includes(id)
  );
  return requirers.length > 0 ? { kind: 'required', requirers } : null;
}

/**
 * Pure: the domain's hide affordance visibility for a given hidden set —
 * not rendered (false) while a visible domain requires the object or the
 * object is locked/already hidden.
 */
export function canHideObject(
  id: string,
  allDomainIds: readonly string[],
  hiddenIds: readonly string[]
): boolean {
  return (
    hideBlockReason(id, allDomainIds, hiddenIds) === null &&
    !hiddenIds.includes(id)
  );
}

/**
 * Pure: validate a stored hidden set — unknown ids dropped, locked
 * domains dropped, ids required by a visible object dropped (stale
 * storage can never create an invalid visible/hidden combination; the UI
 * prevents it, this enforces it).
 */
export function sanitizeHiddenIds(
  allDomainIds: readonly string[],
  stored: unknown
): string[] {
  if (!Array.isArray(stored)) return [];
  const hidden = stored.filter(
    (id): id is string =>
      typeof id === 'string' &&
      allDomainIds.includes(id) &&
      !(id in LOCKED_DOMAINS)
  );
  // Iterate: dropping a hidden id may free another one (its requirer just
  // became hidden) — the set must converge to a valid state.
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of [...hidden]) {
      const blockedBy = visibleDomainIds(allDomainIds, hidden).find(visible =>
        FOCUS_DOMAIN_REQUIRES[visible]?.includes(id)
      );
      if (blockedBy) {
        hidden.splice(hidden.indexOf(id), 1);
        changed = true;
      }
    }
  }
  return hidden;
}

// ============================================================================
// Hide-Impact-Registry (soft dependencies)
// ============================================================================
// The ONE place that answers "what happens when I hide object X?" — no
// grep across the code. Hard edges live in FOCUS_DOMAIN_REQUIRES above
// (hide-blocking); THIS table documents the soft dependencies: affordances
// that vanish and machinery that stops when a domain is hidden, even
// though hiding stays allowed.
//
// Consumers stay dumb: they gate through the sanctioned seam
// (helpers/focusUiSetting.ts — isFocusDomainHidden / the addonUiGate
// wrappers). This table does NOT drive them (no double bookkeeping) —
// it documents them and is enforced by unit tests (every domainId must
// exist in the registry, every row unique). The human-readable mirror
// lives in docs/todos/dependency-graph.md — change BOTH in the same
// commit.

export type FocusHideEffectKind =
  // UI affordance disappears (icon, menu item, section)
  | 'affordance'
  // Background machinery stops (fetches, toasts, services)
  | 'machinery';

export interface FocusHideEffect {
  /** The hidden object whose loss triggers the effect. */
  domainId: string;
  /** Who consumes it (component/service short name). */
  consumer: string;
  /** Human-readable: what happens when domainId is hidden. */
  effect: string;
  kind: FocusHideEffectKind;
  /** Where the gate lives (file + function — the doc mirror's anchor). */
  gate: string;
}

export const FOCUS_HIDE_EFFECTS: readonly FocusHideEffect[] = [
  // — bookmarks —
  {
    domainId: 'bookmarks',
    consumer: 'InteractionStatusLine',
    effect: 'Bookmark action (ISL) disappears',
    kind: 'affordance',
    gate: 'helpers/focusUiSetting: isBookmarksUiActive',
  },
  {
    domainId: 'bookmarks',
    consumer: 'NoteMenu',
    effect: 'Bookmark menu items disappear',
    kind: 'affordance',
    gate: 'helpers/focusUiSetting: isBookmarksUiActive',
  },
  {
    domainId: 'bookmarks',
    consumer: 'BookmarkReadStateService',
    effect: 'Read-state machinery pauses (unread counters stop updating)',
    kind: 'machinery',
    gate: 'BookmarkReadStateService: isFocusDomainHidden probe',
  },
  {
    domainId: 'bookmarks',
    consumer: 'ProfileView',
    effect: 'Portfolio section (mounted bookmark folders) does not mount',
    kind: 'affordance',
    gate: 'ProfileView: isBookmarksUiActive (dynamic import)',
  },
  // — tribes —
  {
    domainId: 'tribes',
    consumer: 'NoteMenu',
    effect: '"Add to Tribe" disappears',
    kind: 'affordance',
    gate: 'helpers/focusUiSetting: isTribesUiActive',
  },
  // — custom-emojis —
  {
    domainId: 'custom-emojis',
    consumer: 'PostEditorToolbar + NewNoteView',
    effect: 'Emoji picker affordance disappears (on-demand load gate)',
    kind: 'affordance',
    gate: 'isFocusDomainHidden probes (PET/NewNoteView)',
  },
  {
    domainId: 'custom-emojis',
    consumer: 'LikeManager + ZapsList',
    effect:
      'Reaction/zap emoji pickers load no pack — no Custom tab, no relay sync',
    kind: 'machinery',
    gate: 'helpers/focusUiSetting: isCustomEmojisUiActive',
  },
  // — scheduled-posts —
  {
    domainId: 'scheduled-posts',
    consumer: 'NewNoteView',
    effect: 'Schedule icon disappears',
    kind: 'affordance',
    gate: 'NewNoteView: isFocusDomainHidden probe',
  },
  // — messages —
  {
    domainId: 'messages',
    consumer: 'App (DMToastNotifier)',
    effect: 'DM toasts do not boot / stop live on hide',
    kind: 'machinery',
    gate: 'App: boot gate + focus:objects-hidden-changed handler',
  },
  {
    domainId: 'messages',
    consumer: 'RelaySettingsSection',
    effect: 'NIP-17 DM affordance in relay settings disappears',
    kind: 'affordance',
    gate: 'RelaySettingsSection: isFocusDomainHidden probe',
  },
  {
    domainId: 'messages',
    consumer: 'PostLoginService',
    effect: 'DM fetch pauses (login sync)',
    kind: 'machinery',
    gate: 'PostLoginService: isFocusDomainHidden probe',
  },
  // — notifications —
  {
    domainId: 'notifications',
    consumer: 'PostLoginService',
    effect: 'Notification fetch pauses (login sync)',
    kind: 'machinery',
    gate: 'PostLoginService: isFocusDomainHidden probe',
  },
  // — search —
  {
    domainId: 'search',
    consumer: 'ProfileView',
    effect: '"Search in this user\'s timeline" icon disappears',
    kind: 'affordance',
    gate: 'ProfileView: syncSearchComponent (setupObjectsHiddenListener)',
  },
];

/** PURE: the complete answer to "what happens when I hide id?" —
 * hardBlocked (hide not offered / possible) plus every documented soft
 * effect. The Hidden-Features panel and the dependency-graph doc read
 * THIS — no code archaeology. */
export function hideImpact(
  id: string,
  allDomainIds: readonly string[],
  hiddenIds: readonly string[]
): { hardBlocked: boolean; effects: readonly FocusHideEffect[] } {
  return {
    hardBlocked:
      !hiddenIds.includes(id) && !canHideObject(id, allDomainIds, hiddenIds),
    effects: FOCUS_HIDE_EFFECTS.filter(e => e.domainId === id),
  };
}
