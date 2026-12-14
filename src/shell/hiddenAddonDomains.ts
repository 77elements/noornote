/**
 * Focus addon-domain id map (v2, hidden objects) — PURE leaf module, no
 * imports. The domain → addon registry id pairs (only where they differ
 * from the domain id do they carry information; the full map keeps the
 * load-guard and the shutdown code in lockstep):
 *
 * - DevLoadExpectations.resolveExpectationsForHiddenState (load guard,
 *   dev-only, node env): budgets reduce per hidden addon domain — it must
 *   NOT import the setter map (domainShutdown.ts pulls 17 addon index
 *   files → classic components → src/lists, which breaks the node test
 *   env).
 * - domainShutdown.ts (browser): the same keys with the setter functions.
 *   The DEV consistency guard in domainShutdown.ts fails loud on drift.
 *
 * bookmarks + tribes joined 2026-11-23 (user decision): Hide = the SAME
 * semantics as every addon domain — the master enabled flag flips (v1
 * addon switch reads the same flag), the runtime unloads. mutes stays
 * absent: no addon exists (no flag), and `social` requires `muted` so
 * the object is practically locked anyway.
 *
 * faces joined 2026-11-24 (user decision): the profile-recognition addon
 * as a focus object — Group-Chats pattern (hide is the only switch,
 * settings live in the view). Its v1 flag is the recognition WINDOW
 * (number, 0 = disabled), not a boolean.
 */
export const HIDDEN_ADDON_DOMAINS: Readonly<Record<string, string>> =
  Object.freeze({
    analytics: 'analytics',
    badges: 'badges',
    bookmarks: 'bookmarks',
    'bulk-delete': 'bulk-delete',
    calendar: 'calendar',
    'word-filter': 'wordfilter',
    'custom-emojis': 'custom-emojis',
    'feedback-board': 'feedback-board',
    'follow-packs': 'follow-packs',
    'follower-notification': 'follower-notification',
    faces: 'profile-recognition',
    'group-chats': 'group-chats',
    'hashtag-subscriptions': 'hashtag-subscriptions',
    'live-streams': 'live-streams',
    marketplace: 'marketplace',
    majlis: 'nostr-majlis',
    'note-taking': 'note-taking',
    'scheduled-posts': 'scheduled-posts',
    tribes: 'tribes',
    'wallet-balance': 'wallet-balance',
    'btc-price': 'btc-price',
    trending: 'trending',
  });
