/**
 * Focus URL → state mapper (v2).
 *
 * The focus shell drives its surfaces from the focus navigation seam, and
 * every seam navigation now records a REAL history step (Router.pushUrl).
 * Back/forward (Global Back button, browser buttons, hardware back) walk
 * the Router's custom history stack — the shell must turn the resulting
 * path back into shell state: which object to focus and which state
 * (list / detail / secondary) to restore on its surface.
 *
 * Pure parsing — no DOM, no services — so the table is unit-testable.
 * The /note/:nevent detail route is shared by the social and the
 * notifications domain; the caller resolves that ambiguity with the
 * currently active object (stay in the object the note was opened from).
 */

/** A shell state a parsed URL maps to. */
export interface FocusUrlState {
  /** FocusDomainDef.id of the owning object. */
  defId: string;
  /** list = object root, detail = param detail, secondary = param-less detail. */
  kind: 'list' | 'detail' | 'secondary';
  /** Detail param (npub / nevent / naddr / pubkey) — detail states only. */
  param?: string;
  /**
   * Detail variant: the reply composer replaces the detail view (the
   * /reply suffix on the detail URL, e.g. /note/:ref/reply — the parent
   * shows in a window above the composer field).
   */
  reply?: boolean;
  /**
   * Detail variant: the notes timeline replaces the detail view (the
   * /notes suffix, e.g. /follow-pack/:naddr/notes — the pack-notes feed).
   */
  notes?: boolean;
}

/**
 * Detail variant flags passed through the navigation seam into the
 * surface's detail factory (the same shape FocusUrlState.reply carries —
 * the URL state is its source).
 */
export interface FocusDetailVariant {
  reply?: boolean;
  notes?: boolean;
}

/** Detail routes shared by more than one domain — resolve via activeId. */
const SHARED_DETAIL_ROUTES: Record<string, string[]> = {
  // nevent detail: social owns it primarily, notifications reuses it.
  note: ['social', 'notifications'],
};

/**
 * Addon objects' list routes. The SHORT one-segment URLs are canonical
 * (v2 pushes them); the classic /addons/:slug forms stay as aliases so
 * every widget click / deep link / old bookmark targeting an addon view
 * still lands on the owning FV object.
 */
const ADDON_LIST_ROUTES: Record<string, string> = {
  'custom-emojis': 'custom-emojis',
  'follow-packs': 'follow-packs',
  calendar: 'calendar',
  'note-taking': 'note-taking',
  'scheduled-posts': 'scheduled-posts',
  analytics: 'analytics',
  badges: 'badges',
  'feedback-board': 'feedback-board',
  'hashtag-subscriptions': 'hashtag-subscriptions',
  'bulk-delete': 'bulk-delete',
  'nostr-majlis': 'majlis',
  'follower-notification': 'follower-notification',
  'group-chats': 'group-chats',
  faces: 'faces',
  'wallet-balance': 'wallet-balance',
  'btc-price': 'btc-price',
  trending: 'trending',
  // v1 slug has no hyphen — keep it as the canonical URL.
  wordfilter: 'word-filter',
  // /addons/live-streams is a classic alias of the canonical /live-streams.
  'live-streams': 'live-streams',
};

/**
 * Canonical SHORT URLs (focusDomains routes — what the stage pushes)
 * whose slug differs from the defId. The one-segment branch resolves
 * them back to the owning object; identity slugs need no entry (the
 * ADDON_LIST_ROUTES identity keys already answer). Missing/unknown
 * one-segment slugs stay unresolvable.
 */
const ADDON_SHORT_SLUG_TO_DEF: Record<string, string> = {
  'hashtag-alerts': 'hashtag-subscriptions',
  'follower-alerts': 'follower-notification',
};

/**
 * Parse a pathname into a focus shell state. Returns null for paths the
 * shell does not own (classic routes like /settings, addon objects
 * without routes, unknown) — the caller leaves those alone.
 */
export function parseFocusUrl(
  path: string,
  activeDefId?: string | null
): FocusUrlState | null {
  const segments = path.split('/').filter(Boolean);

  // Two-segment param routes first (exact second segments below).
  if (segments.length === 2) {
    const [head, tail] = segments as [string, string];
    switch (head) {
      case 'note': {
        const defId = resolveShared('note', activeDefId);
        return { defId, kind: 'detail', param: tail };
      }
      case 'article':
        return { defId: 'articles', kind: 'detail', param: tail };
      case 'listing':
        return { defId: 'marketplace', kind: 'detail', param: tail };
      case 'marketplace':
        // '/marketplace/post' is the listing composer (secondary detail).
        if (tail === 'post') {
          return { defId: 'marketplace', kind: 'secondary' };
        }
        return null;
      case 'articles':
        // '/articles/post' is the article composer (secondary detail);
        // no other two-segment articles route exists.
        if (tail === 'post') {
          return { defId: 'articles', kind: 'secondary' };
        }
        return null;
      case 'messages':
        // '/messages/new-message' is the DM composer (secondary detail);
        // every other second segment is a conversation param (pubkey).
        if (tail === 'new-message') {
          return { defId: 'messages', kind: 'secondary' };
        }
        return { defId: 'messages', kind: 'detail', param: tail };
      case 'timeline':
        // '/timeline/new-note' is the note composer (secondary detail);
        // every other second segment is unknown.
        if (tail === 'new-note') {
          return { defId: 'social', kind: 'secondary' };
        }
        return null;
      case 'profile':
        // '/profile/edit' is the composer-style edit view; every other
        // second segment is a profile param (npub).
        if (tail === 'edit') {
          return { defId: 'profile', kind: 'secondary' };
        }
        return { defId: 'profile', kind: 'detail', param: tail };
      case 'media':
        // '/media/post' is the video composer (secondary detail); the
        // media surface has no param detail (notes morph to social).
        if (tail === 'post') {
          return { defId: 'media', kind: 'secondary' };
        }
        return null;
      case 'addons': {
        // Addon objects' list states (/addons/<slug> — classic aliases
        // of the canonical short routes).
        const defId = ADDON_LIST_ROUTES[tail];
        return defId ? { defId, kind: 'list' } : null;
      }
      case 'lists':
        // '/lists/<list>' — the four lists own their subpaths. The bare
        // /lists path opens nothing (start view); the legacy one-segment
        // slugs below keep parsing old links.
        switch (tail) {
          case 'bookmarks':
            return { defId: 'bookmarks', kind: 'list' };
          case 'tribes':
            return { defId: 'tribes', kind: 'list' };
          case 'follows':
            return { defId: 'follows', kind: 'list' };
          case 'muted':
            return { defId: 'muted', kind: 'list' };
          default:
            return null;
        }
      case 'follow-pack':
        // '/follow-pack/:naddr' is a follow pack detail (FollowPacks).
        return { defId: 'follow-packs', kind: 'detail', param: tail };
      case 'follow-packs':
        // '/follow-packs/new' is the pack composer (secondary detail);
        // every other second segment is unknown.
        if (tail === 'new') {
          return { defId: 'follow-packs', kind: 'secondary' };
        }
        return null;
      case 'nostr-majlis':
        // '/nostr-majlis/:tab' deep-links a majlis tab (canonical short
        // form of /addons/nostr-majlis/:tab).
        return { defId: 'majlis', kind: 'detail', param: tail };
      case 'feedback-board':
        // '/feedback-board/:naddr' opens a ticket (canonical short form).
        return { defId: 'feedback-board', kind: 'detail', param: tail };
      case 'calendar':
        // '/calendar/booking' deep-links the booking tab.
        if (tail === 'booking') {
          return { defId: 'calendar', kind: 'detail', param: tail };
        }
        return null;
      case 'analytics':
        // '/analytics/top-posts' + '/analytics/diagrams' deep-link the
        // analytics tabs (canonical short forms; overview = bare route).
        if (tail === 'top-posts' || tail === 'diagrams') {
          return { defId: 'analytics', kind: 'detail', param: tail };
        }
        return null;
      default:
        return null;
    }
  }

  // Three-segment param routes (composer edit flows + stream detail).
  if (segments.length === 3) {
    const [head, tail, param] = segments as [string, string, string];
    // '/note/:ref/reply' opens the reply composer as the note detail's
    // variant — a shared route, resolved like the detail itself.
    if (head === 'note' && param === 'reply') {
      return {
        defId: resolveShared('note', activeDefId),
        kind: 'detail',
        param: tail,
        reply: true,
      };
    }
    // '/article/:naddr/reply' — the reply composer on the Articles object.
    if (head === 'article' && param === 'reply') {
      return { defId: 'articles', kind: 'detail', param: tail, reply: true };
    }
    // '/articles/edit/:naddr' — the article composer in edit mode
    // (secondary with param; mirrors /marketplace/edit/:naddr).
    if (head === 'articles' && tail === 'edit') {
      return { defId: 'articles', kind: 'secondary', param };
    }
    if (head === 'marketplace' && tail === 'edit') {
      return { defId: 'marketplace', kind: 'secondary', param };
    }
    // '/follow-pack/:naddr/notes' — the pack-notes timeline (detail
    // variant; mirrors the /reply suffix on the note detail).
    if (head === 'follow-pack' && param === 'notes') {
      return {
        defId: 'follow-packs',
        kind: 'detail',
        param: tail,
        notes: true,
      };
    }
    // '/follow-pack/:naddr/edit' — the pack composer in edit mode
    // (secondary with param; mirrors /marketplace/edit/:naddr).
    if (head === 'follow-pack' && param === 'edit') {
      return { defId: 'follow-packs', kind: 'secondary', param: tail };
    }
    // '/live-streams/stream/:naddr' is a stream detail (inline player).
    if (head === 'live-streams' && tail === 'stream') {
      return { defId: 'live-streams', kind: 'detail', param };
    }
    // '/addons/nostr-majlis/:tab' deep-links a majlis tab (dhikr
    // notification, "Show tafsir" quran widget link — classic alias of
    // the canonical /nostr-majlis/:tab).
    if (head === 'addons' && tail === 'nostr-majlis') {
      return { defId: 'majlis', kind: 'detail', param };
    }
    // '/addons/calendar/booking' deep-links the booking tab.
    if (head === 'addons' && tail === 'calendar' && param === 'booking') {
      return { defId: 'calendar', kind: 'detail', param };
    }
    // '/addons/feedback-board/:naddr' opens a ticket (deep link).
    if (head === 'addons' && tail === 'feedback-board') {
      return { defId: 'feedback-board', kind: 'detail', param };
    }
    return null;
  }

  // Four-segment param routes (classic aliases).
  if (segments.length === 4) {
    const [head, slug, tail, param] = segments as [
      string,
      string,
      string,
      string,
    ];
    if (head === 'addons' && slug === 'live-streams' && tail === 'stream') {
      return { defId: 'live-streams', kind: 'detail', param };
    }
    return null;
  }

  // One-segment routes: the objects' list states. Addon objects use
  // their short canonical slugs (the /addons/<slug> aliases above).
  if (segments.length === 1) {
    const [slug] = segments as [string];
    const addonDefId = ADDON_SHORT_SLUG_TO_DEF[slug] ?? ADDON_LIST_ROUTES[slug];
    if (addonDefId) return { defId: addonDefId, kind: 'list' };
    switch (slug) {
      case 'timeline':
        return { defId: 'social', kind: 'list' };
      case 'articles':
        return { defId: 'articles', kind: 'list' };
      case 'notifications':
        return { defId: 'notifications', kind: 'list' };
      case 'messages':
        return { defId: 'messages', kind: 'list' };
      case 'tribes':
        // Legacy alias of /lists/tribes (parse-only, old links).
        return { defId: 'tribes', kind: 'list' };
      case 'follow-list':
        // Legacy alias of /lists/follows (parse-only, old links).
        return { defId: 'follows', kind: 'list' };
      case 'media':
        return { defId: 'media', kind: 'list' };
      case 'muted':
        // Legacy alias of /lists/muted (parse-only, old links).
        return { defId: 'muted', kind: 'list' };
      case 'marketplace':
        return { defId: 'marketplace', kind: 'list' };
      case 'profile':
        return { defId: 'profile', kind: 'list' };
      case 'search':
        // The Search object (v2): its own circle in the SV.
        return { defId: 'search', kind: 'list' };
      case 'recipes':
        // The Recipes object (v2): the scc recipes tab as its own circle.
        return { defId: 'recipes', kind: 'list' };
      case 'about':
        // The About object (v2): the classic AboutView hosted by the shell.
        return { defId: 'about', kind: 'list' };
      case 'whats-new':
        // The What's New object (v2): release notes hosted by the shell.
        return { defId: 'whats-new', kind: 'list' };
      case 'my-listings':
        // '/my-listings' is the marketplace dashboard (detail of the
        // marketplace object — the surface swaps the manager view in).
        return { defId: 'marketplace', kind: 'detail', param: 'my-listings' };
      default:
        return null;
    }
  }

  return null;
}

/**
 * Detached-detail routes (v2) — classic DETAILS that own no focus object
 * (zapstore app, epub reader, booking page, relay browser; feature docs:
 * zapstore-integration.md, epub-reader.md, booking-calendar.md,
 * relay-browser.md). They render detached in the active column (see
 * DETACHED_DETAILS); their deep links must therefore survive the shell's
 * syncFromUrl, which cannot derive them from a FocusUrlState (no owning
 * def). Pure parsing — unit-testable. Returns null for paths that are
 * not detached-detail routes.
 */
export interface DetachedUrlState {
  /** DETACHED_DETAILS key (seam view type). */
  viewType: string;
  /** Decoded detail param (naddr / url / npub / relay url). */
  param?: string | undefined;
}

export function parseDetachedUrl(path: string): DetachedUrlState | null {
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 2) {
    const [head, tail] = segments as [string, string];
    switch (head) {
      case 'zapstore':
        return { viewType: 'zapstore', param: tail };
      case 'reader':
        // The classic route callback decodes the encoded URL the same way.
        return { viewType: 'epub-reader', param: decodeURIComponent(tail) };
      case 'relay':
        return {
          viewType: 'relay-browser',
          param: decodeURIComponent(tail),
        };
      default:
        return null;
    }
  }
  // '/profile/:npub/book' — the public booking page deep link.
  if (
    segments.length === 3 &&
    segments[0] === 'profile' &&
    segments[2] === 'book'
  ) {
    return { viewType: 'profile-booking', param: segments[1] };
  }
  return null;
}

/**
 * Strip the v1 `scc` query param from a shell URL write. The scc param
 * addresses the v1 right-pane tab; the shell's states live in its own
 * routes. A carried-over scc would re-apply a stale right-pane tab on
 * every object switch (the observed "looping" bug) — shell-written URLs
 * are therefore always scc-free. Any other query params survive.
 */
export function stripSccQueryParam(path: string): string {
  const qIndex = path.indexOf('?');
  if (qIndex === -1) return path;
  const params = new URLSearchParams(path.slice(qIndex + 1));
  if (!params.has('scc')) return path;
  params.delete('scc');
  const query = params.toString();
  const base = path.slice(0, qIndex);
  return query ? `${base}?${query}` : base;
}

/** Resolve a shared detail route to a domain: prefer the active object. */
function resolveShared(key: string, activeDefId?: string | null): string {
  const owners = SHARED_DETAIL_ROUTES[key] ?? [];
  if (activeDefId && owners.includes(activeDefId)) return activeDefId;
  return owners[0] ?? 'social';
}
