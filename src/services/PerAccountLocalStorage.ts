/**
 * PerAccountLocalStorage
 * Stores per-user data as Maps in localStorage (Jumble Pattern)
 *
 * Architecture:
 * - One localStorage key per setting type
 * - Value is JSON Map: { pubkey: value, pubkey2: value2 }
 * - Synchronous read/write - no async, no data loss
 *
 * @service PerAccountLocalStorage
 * @purpose Isolate user-specific state during account switches
 */

import { AuthService } from './AuthService';
import { TypedEventBus } from '../core/TypedEventBus';

export const StorageKeys = {
  // Existing keys
  NOTIFICATIONS_LAST_SEEN: 'noornote_notifications_seen_map',
  // Self-heal consumption markers — Record<healStepId, completedAtSec>.
  // One-shot per account: a heal step runs once, then never again
  // (SelfHealService, consumed at every login / session restore).
  SELF_HEAL_COMPLETED: 'noornote_self_heal_completed_map',
  NOTIFICATIONS_CACHE: 'noornote_notifications_cache_map',
  USER_EVENT_IDS: 'noornote_user_event_ids_map',
  USER_EVENT_ANCESTRY: 'noornote_user_event_ancestry_map',
  ZAP_DEFAULTS: 'noornote_zap_defaults_map',

  // List storage (per-account)
  BOOKMARKS: 'noornote_bookmarks_map',
  BOOKMARK_FOLDERS: 'noornote_bookmark_folders_map',
  BOOKMARK_FOLDER_ASSIGNMENTS: 'noornote_bookmark_folder_assignments_map',
  BOOKMARK_ROOT_ORDER: 'noornote_bookmark_root_order_map',
  // Client-side tombstones — Record<folderName, deletionTimestampSec>.
  // Set when the user deletes a folder, cleared when a folder of the same name
  // is re-created. Honored by fetch/apply/publish paths to filter out any
  // resurrection events that slip through the NIP-09 created_at check.
  BOOKMARK_TOMBSTONES: 'noornote_bookmark_tombstones_map',
  /** Read-markers for bookmarks (id → readAt) — unread counter + optional NIP-78 sync. */
  BOOKMARKS_READ: 'noornote_bookmarks_read_map',
  /** Gelesen-Sync über Relays (NIP-78) — Default aus; gate für das Unread-Feature. */
  BOOKMARKS_READ_SYNC_ENABLED: 'noornote_bookmarks_read_sync_enabled_map',
  /** Sync-Frequenz (marketplace levels: rare/moderate/frequent/more-frequent/realtime). */
  BOOKMARKS_READ_SYNC_FREQUENCY: 'noornote_bookmarks_read_sync_frequency_map',
  FOLLOWS: 'noornote_follows_map',
  MUTES: 'noornote_mutes_map',
  // Soft mutes — notification-only suppression. Record<pubkey, { addedAt }>.
  // Local-only preference (no NIP-51 mute list) persisted via kind:30078
  // NIP-44-encrypted blob (see SoftMuteService). Distinct from full Mutes so
  // the two systems never entangle in list-sync logic.
  SOFT_MUTED_PUBKEYS: 'noornote_soft_muted_pubkeys_map',
  // Sus-spam registry — authors auto-classified as spam bots (0 follows).
  // Record shape { sus: Record<pubkey, { mutedAt }>, whitelist: string[] }.
  // Local fast-read mirror, synced via kind:30078 NIP-44-encrypted blob
  // (see SusSpamService). NOT a NIP-51 mute list — real mutes happen only
  // via "Delete all".
  SUS_SPAM_REGISTRY: 'noornote_sus_spam_registry',
  // Offline publish queue (M6.1): signed events that failed on ALL target
  // relays, retried on reconnect/login/startup. Per-account isolation is
  // mandatory — a queued note must only ever be delivered by its author.
  PUBLISH_QUEUE: 'noornote_publish_queue_map',
  TRIBES: 'noornote_tribes_map',
  TRIBE_FOLDERS: 'noornote_tribe_folders_map',
  TRIBE_MEMBER_ASSIGNMENTS: 'noornote_tribe_member_assignments_map',
  TRIBE_ROOT_ORDER: 'noornote_tribe_root_order_map',
  // Client-side tombstones for tribes — Record<tribeName, deletionTimestampSec>.
  // Tribe names are stored WITHOUT the "tribes/" d-tag prefix; the publish/fetch
  // paths strip the prefix before the tombstone check.
  TRIBE_TOMBSTONES: 'noornote_tribe_tombstones_map',

  // Notification subscriptions (per-account)
  HASHTAG_SUBSCRIPTIONS: 'noornote_hashtag_subscriptions_map',

  // Profile recognition (per-account)
  PROFILE_ENCOUNTERS: 'noornote_profile_encounters_map',

  // Calendar system preference (per-account)
  CALENDAR_SYSTEM: 'noornote_calendar_system_map',

  // UI language (per-account) — i18n catalog selection, see src/i18n/
  LANGUAGE: 'noornote_language_map',

  // UI preferences (per-account)
  // LEGACY (inverted): old semantics true = truncation OFF. Migration
  // source only — see getPostTruncationEnabled().
  DISABLE_POST_TRUNCATION: 'noornote_disable_post_truncation_map',
  ENABLE_POST_TRUNCATION: 'noornote_enable_post_truncation', // boolean: truncate long posts behind a "Show More" button (default off — posts always in full)
  HIDE_SELF_REPOSTS: 'noornote_hide_self_reposts_map', // boolean: drop kind:6/16 reposts where the reposter is the original author
  HIDE_SELF_REPOSTS_GAP: 'noornote_hide_self_reposts_gap_map', // SelfRepostGap: hide a self-repost when repost↔original gap is below this ('all' = always)
  // Storage key STRINGS keep the legacy "ext_quotes" slug — renaming them
  // would orphan existing users' settings. Feature is named "Highlights" in UI.
  HIDE_HIGHLIGHTS: 'noornote_hide_ext_quotes_map', // boolean: drop kind:9802 highlights whose source is an external web URL (others' posts only)
  HIDE_HIGHLIGHTS_USERS: 'noornote_hide_ext_quotes_users_map', // Record<authorPubkey, true>: per-user override — hide that author's highlights
  SHOW_EXPIRY_NOTICE: 'noornote_show_expiry_notice', // boolean: show "Post expires on …" line under NIP-40 expiring notes (default off)
  SHOW_REACTIONS: 'noornote_show_reactions', // boolean: show followed users' kind:7 reactions as feed entries in the TV
  OBJECT_ANIMATIONS: 'noornote_object_animations', // boolean: play the v2 hide/unhide object flights (default on)
  // "Search only in local caches" (per-account): true = the Search object's
  // search runs ONLY against the local MiniSearch indexes (NoteService LRU +
  // DMStore plaintext) — no relay/Primal request leaves the device (private).
  // Same storage binding as the retired Spotlight's toggle (never rename).
  LOCAL_SEARCH_ONLY: 'noornote_local_search_only',
  SHOW_REACTIONS_USERS: 'noornote_show_reactions_users_map', // Record<authorPubkey, true>: per-user override — show that author's reactions in the TV
  SCC_ARTICLE_EXCERPT_LIMIT: 'noornote_scc_article_excerpt_limit_map',
  // FOAF degree (1, 2, or 3) used to source each article feed surface.
  // 1 = direct follows only; 2 = friends-of-friends; 3 = friends-of-friends-of-friends.
  ARTICLE_FEED_FOAF_DEGREE_MAIN: 'noornote_article_feed_foaf_degree_main_map',
  ARTICLE_FEED_FOAF_DEGREE_SCC: 'noornote_article_feed_foaf_degree_scc_map',
  // Focus UI (per-account): user-defined order of the FS grid circles —
  // array of domain ids; unknown ids append in registry order, stale ones
  // are dropped (focusStage.loadOrder). Set by drag & drop on the circles'
  // move handles; drop on another circle SWAPS the two positions.
  FOCUS_UI_ORDER: 'noornote_focus_ui_object_order_map',
  FOCUS_WIDGET_ORDER: 'noornote_focus_widget_order_map',
  // Focus UI (per-account): circle arrangement in the FOCUSED layout (FV)
  // only — { left: string[], right: string[] } domain-id lists, explicit
  // per-column positions. null (default) = alternating distribution
  // Focus UI (per-account): hidden FS grid objects — array of domain ids the
  // user hid from the SV (validated on load: unknown ids dropped, locked
  // domains (profile) dropped, ids required by a visible object dropped).
  // Hidden = circle gone AND code fully unloaded (RAM principle). Restore
  // via the ED-b "Hidden Features" panel. See shell/hiddenObjects.ts.
  FOCUS_UI_HIDDEN_OBJECTS: 'noornote_focus_ui_hidden_objects_map',
  // Focus UI (per-account): user-saved custom workspaces — up to 3 named
  // { id, name, hidden } sets the Workspace dropdown applies in one step.
  // See shell/focusObjectSets.ts.
  FOCUS_UI_CUSTOM_SETS: 'noornote_focus_ui_custom_object_sets',
  // One-time v1 → v2 addon migration: marker set after the v1 addon
  // flags were mapped into FOCUS_UI_HIDDEN_OBJECTS (see
  // shell/domainShutdown.ts migrateV1AddonsToHiddenStore).
  FOCUS_UI_ADDON_MIGRATION_DONE: 'noornote_focus_ui_addon_migration_done_map',
  // SV hint bubble ("don't show again"): how to move/hide the circles
  // (long-press on touch tiers, hover on desktop). Per-account flag.
  FOCUS_UI_SV_HINT_DONT_SHOW: 'noornote_focus_ui_sv_hint_dont_show_map',
  // FV side stacks rendered as compact chips instead of full circles
  // (the top-bar tools' compact toggle). Per-account view preference.
  FOCUS_UI_STACK_COMPACT: 'noornote_focus_ui_stack_compact_map',
  // Which side the sidebar occupies — ONE synced preference for every
  // sidebar surface: the FV wide grid columns, the phone FV drawer edge
  // and the SV slide-in edge ('right' default — content first, sidebar
  // right of it; 'left' mirrors all of them, e.g. for left-handed use on
  // mobile). Applied via the .is-sidebar-left class on the stage root;
  // the switch lives in section.ui-settings (rides SV ↔ FV).
  FOCUS_UI_STACK_SIDE: 'noornote_focus_ui_stack_side_map',

  // Privacy (per-account)
  CLIENT_TAG_ENABLED: 'noornote_client_tag_enabled_map', // boolean opt-in: add a `client` tag to signed events

  // NWC storage preference (per-account)
  // NWC encrypted-blob mirror (per-account). The AES-GCM ciphertext (never the
  // plaintext) is mirrored out of the KeychainStorage IndexedDB so it survives
  // WebView IndexedDB eviction; the device key lives in native Filesystem, so this
  // mirror is ciphertext-only and useless without it. See docs/todos/indexeddb-eviction-nwc-dm.md.
  NWC_BLOB_MIRROR: 'noornote_nwc_blob_mirror_map',

  // Relay list cache (per-account) - NIP-65 kind:10002 + NIP-17 kind:10050
  RELAY_LIST: 'noornote_relay_list_map',
  RELAY_LIST_TIMESTAMP: 'noornote_relay_list_timestamp_map',
  INBOX_RELAY_LIST_TIMESTAMP: 'noornote_inbox_relay_list_timestamp_map',

  // Relay-Redundancy-Guard (per-account): user declined the redundancy
  // modal — { declinedAt, baseline: { write, inbox }, version }. Re-prompt
  // ONLY when the current state is strictly worse than the baseline.
  RELAY_REDUNDANCY_DECLINED: 'noornote_relay_redundancy_declined_map',

  // Relay-Redundancy-Guard live check (per-account): Map<relayUrl,
  // { days, lastDay }> — consecutive verified-unreachable days (first
  // sighting = day 1); a reachable check resets the entry. See
  // relayRedundancy/reachability.ts.
  RELAY_UNREACHABLE_DAYS: 'noornote_relay_unreachable_days_map',

  // Relay-Redundancy-Guard live check (per-account): user toggle,
  // default ON. Checked every 30 min that the configured write/inbox
  // relays are reachable.
  RELAY_LIVE_CHECK_ENABLED: 'noornote_relay_live_check_enabled_map',

  // Relay-Redundancy-Guard live check (per-account): user declined the
  // replace prompt for a 7-day-dead relay — Map<relayUrl, declinedAt>.
  // Cleared when the relay answers again or the set changes manually.
  RELAY_REDUNDANCY_LIVE_DECLINED: 'noornote_relay_live_declined_map',

  // DM recipient inbox relays cache (NIP-17 kind:10050 per recipient)
  // Map<recipientPubkey, { relays: string[]; fetchedAt: number }>
  // 0xchat model: fetch once, trust until publish fails → invalidate entry.
  DM_INBOX_RELAYS_CACHE: 'noornote_dm_inbox_relays_cache_map',

  // DM incremental sync checkpoint (per-account) — wall-clock seconds of the
  // last successful historical sync. On next launch we fetch only DMs newer
  // than this (minus a backdate safety margin), instead of the full history.
  DM_LAST_SYNCED_AT: 'noornote_dm_last_synced_at_map',
  // DM backward paging cursor (per-account) — oldest OUTER gift-wrap created_at
  // fetched so far. Used by "load older messages" to page history on demand.
  DM_BACKWARD_CURSOR: 'noornote_dm_backward_cursor_map',
  // DM read anchors (per-account) — a { partnerPubkey → lastReadAt } map mirrored
  // out of the DMStore IndexedDB. localStorage survives WebView IndexedDB eviction
  // (see docs/todos/indexeddb-eviction-nwc-dm.md), so on a wiped/fresh DB the read
  // anchors rehydrate from here instead of every conversation re-counting as unread.
  DM_READ_ANCHORS: 'noornote_dm_read_anchors_map',
  // DM disappearing-messages setting (per-account) — a { partnerPubkey → seconds }
  // map mirrored out of the DMStore IndexedDB. Same eviction-survival rationale
  // as DM_READ_ANCHORS: if the IndexedDB is wiped, the per-conversation setting
  // (off / 7d / 30d / 1y) rehydrates and outgoing messages stay correctly tagged.
  // Value semantics: undefined/missing = undecided, 0 = off, >0 = seconds.
  DM_DISAPPEARING_SETTINGS: 'noornote_dm_disappearing_settings_map',
  // Spam-attack shield (per-account) — wall-clock ms timestamp until which
  // DMToastNotifier suppresses "new message from unknown sender" toasts.
  // 0 / missing = off. Auto-expires after 24 h (see DMToastNotifier).
  DM_SPAM_MODE_UNTIL: 'noornote_dm_spam_mode_until_map',
  // DM purge tombstones (per-account) — a { senderPubkey → purgedAt } map
  // mirrored from the IndexedDB `tombstones` store. Same eviction-survival
  // rationale as DM_READ_ANCHORS: if the WebView wipes IndexedDB, purged spam
  // senders stay blocked because DMStore rehydrates tombstones from here.
  DM_TOMBSTONES: 'noornote_dm_tombstones_map',

  // Notification priority settings (per-account)
  NOTIFICATION_PRIORITIES: 'noornote_notification_priorities_map',

  // Sidebar addon order — array of addon ids (per-account)
  ADDON_ORDER: 'noornote_addon_order_map',

  // Main timeline feed mode — 'latest' | 'latest-replies' (per-account)
  TIMELINE_VIEW: 'noornote_timeline_view_map',

  // Onboarding wizard (per-account)
  NEEDS_PROFILE_SETUP: 'noornote_needs_profile_setup_map',
  WIZARD_PROGRESS: 'noornote_wizard_progress_map',

  // Mutual change detection (per-account)
  MUTUAL_SNAPSHOT: 'noornote_mutual_snapshot_map',
  MUTUAL_PENDING_SNAPSHOT: 'noornote_mutual_pending_snapshot_map',
  MUTUAL_LAST_CHECK: 'noornote_mutual_last_check_map',
  MUTUAL_UNSEEN_CHANGES: 'noornote_mutual_unseen_changes_map',
  MUTUAL_CHANGES: 'noornote_mutual_changes_map',

  // Follower change detection — "who newly followed me" (per-account)
  // NOTE: the `_map` suffix is required. Without it this per-account key collides with the raw
  // global fallback key in follower-notification/index.ts ('noornote_follower_notification_enabled'),
  // and the global setItem("true") clobbers the per-account map — every later set() then throws
  // "Cannot create property … on boolean true", silently breaking the enable/disable toggle.
  // Feedback Board addon (per-account enable flag, same _map rule as above)
  FEEDBACK_BOARD_ENABLED: 'noornote_feedback_board_enabled_map',
  // Newest seen board activity (unix seconds) — doubles as the watcher's
  // notification cursor and the board-open read marker (per-account).
  FEEDBACK_LAST_SEEN_TS: 'noornote_feedback_last_seen_ts_map',
  // Unread board activity exists (diode state, survives reload).
  FEEDBACK_UNREAD: 'noornote_feedback_unread_map',
  // Persisted synthetic feedback notifications (survive reload; cleared
  // when the board is seen).
  FEEDBACK_NOTIFS: 'noornote_feedback_notifs_map',
  FOLLOWER_NOTIFICATION_ENABLED: 'noornote_follower_notification_enabled_map',
  FOLLOWER_SNAPSHOT: 'noornote_follower_snapshot_map',
  FOLLOWER_PENDING_SNAPSHOT: 'noornote_follower_pending_snapshot_map',
  FOLLOWER_LAST_CHECK: 'noornote_follower_last_check_map',
  FOLLOWER_UNSEEN_CHANGES: 'noornote_follower_unseen_changes_map',
  FOLLOWER_CHANGES: 'noornote_follower_changes_map',
  // True once the baseline is seeded (set by the single seed sweep); gates the "Calibrating" UI state.
  FOLLOWER_WARMUP_DONE: 'noornote_follower_warmup_done_map',
  FOLLOWER_RECENCY_DAYS: 'noornote_follower_recency_days_map',
  FOLLOWER_LAST_SWEEP_AT: 'noornote_follower_last_sweep_at_map',

  // GroupChats — NIP-29 group activity notifications (per-account)
  // NOTE: the `_map` suffix is required (see the FOLLOWER_NOTIFICATION_ENABLED note above) — the
  // raw global fallback key in group-chats/index.ts must never collide with this per-account map.
  GROUP_CHATS_ENABLED: 'noornote_group_chats_enabled_map',
  GROUP_CHATS_POLL_INTERVAL: 'noornote_group_chats_poll_interval_map',
  GROUP_CHATS_LAST_CHECK: 'noornote_group_chats_last_check_map',
  GROUP_CHATS_NOTIFY_OWN_POSTS: 'noornote_group_chats_notify_own_posts_map',

  // Armada — Concord encrypted-community activity notifications (per-account)
  // Same `_map` suffix convention as GROUP_CHATS_* above. Sprint 1 only stores
  // the master toggle; Sprint 2 adds the community registry (tracked invites).
  ARMADA_ENABLED: 'noornote_armada_enabled_map',
  ARMADA_LAST_CHECK: 'noornote_armada_last_check_map',
  ARMADA_COMMUNITIES: 'noornote_armada_communities_map',

  // Analytics addon master toggle (per-account)
  // Same `_map` suffix convention — the raw global fallback key in
  // addons/analytics/index.ts must never collide with this per-account map.
  ANALYTICS_ENABLED: 'noornote_analytics_enabled_map',

  // Quick Zap toggle (per-account)
  QUICK_ZAP_ENABLED: 'noornote_quick_zap_enabled_map',

  // Font size preference (per-account)
  FONT_SIZE_SCALE: 'noornote_font_size_scale_map',

  // EPUB reading progress (per-account): Record<bookHash, { cfi, fraction, updatedAt }>
  EPUB_READER_POSITIONS: 'noornote_epub_reader_positions_map',

  // EPUB monochrome reading mode (per-account accessibility setting):
  // 'off' | 'bw' (black on white) | 'wb' (white on black)
  EPUB_READER_MONO_MODE: 'noornote_epub_reader_mono_map',

  // Addon feature flags (per-account)
  FOLLOW_PACKS_ENABLED: 'noornote_follow_packs_enabled_map',
  MARKETPLACE_ENABLED: 'noornote_marketplace_enabled_map',
  MARKETPLACE_TIMELINE_ENABLED: 'noornote_marketplace_timeline_enabled_map',
  MARKETPLACE_TIMELINE_FREQUENCY: 'noornote_marketplace_timeline_frequency_map',
  MARKETPLACE_PROFILE_LISTINGS_ENABLED:
    'noornote_marketplace_profile_listings_enabled_map',
  HASHTAG_SUBSCRIPTIONS_ENABLED: 'noornote_hashtag_subscriptions_enabled_map',
  PROFILE_RECOGNITION_WINDOW: 'noornote_profile_recognition_window_map',
  LIST_SETTINGS_ENABLED: 'noornote_list_settings_enabled_map',
  CONTENT_WORD_FILTER_ENABLED: 'noornote_content_word_filter_enabled_map',
  CONTENT_WORD_FILTER_WORDS: 'noornote_content_word_filter_words_map',
  CUSTOM_EMOJIS_ENABLED: 'noornote_custom_emojis_enabled_map',
  BOOKMARKS_ADDON_ENABLED: 'noornote_bookmarks_addon_enabled_map',
  TRIBES_ADDON_ENABLED: 'noornote_tribes_addon_enabled_map',
  WALLET_BALANCE_ADDON_ENABLED: 'noornote_wallet_balance_addon_enabled_map',
  BTC_PRICE_ENABLED: 'noornote_btc_price_enabled_map',
  BTC_PRICE_SIDEBAR_WIDGET: 'noornote_btc_price_sidebar_widget_map',
  TRENDING_ENABLED: 'noornote_trending_enabled_map',
  TRENDING_SIDEBAR_WIDGET: 'noornote_trending_sidebar_widget_map',
  TRENDING_GM_FILTER: 'noornote_trending_gm_filter_map',
  TRENDING_GM_WIDGET_FILTER: 'noornote_trending_gm_widget_filter_map',
  // Live Streams addon: new key since the 2026-11 rename; the old
  // LIVE_STREAMS_PLAYER_ENABLED key is kept as a migration fallback (see
  // src/addons/live-streams/index.ts) — never delete it.
  LIVE_STREAMS_ENABLED: 'noornote_live_streams_enabled_map',
  LIVE_STREAMS_PLAYER_ENABLED: 'noornote_live_streams_player_enabled_map',
  LIVE_STREAMS_SIDEBAR_WIDGET: 'noornote_live_streams_sidebar_widget_map',
  LIVE_STREAMS_PINNED: 'noornote_live_streams_pinned_map',
  // What's New sidebar widget: dismissed version string ("1.10.0") — the
  // widget reappears automatically when the app version changes.
  WHATS_NEW_DISMISSED: 'noornote_whats_new_dismissed_map',
  BADGES_ENABLED: 'noornote_badges_enabled_map',
  BULK_DELETE_ENABLED: 'noornote_bulk_delete_enabled_map',
  NOTE_TAKING_ENABLED: 'noornote_note_taking_enabled_map',
  CALENDAR_ENABLED: 'noornote_calendar_enabled_map',
  // Calendar addon cache — { version, events, collections } (NIP-52 own data).
  CALENDAR_CACHE: 'noornote_calendar_cache_map',
  // Calendar invites (3b): wrap event ids dismissed locally (deletion may be
  // impossible without the wrap's signing key).
  CALENDAR_DISMISSED_INVITES: 'noornote_calendar_dismissed_invites_map',
  // Calendar addon (phase 2.5): subscribed public collections (kind 31924
  // coordinates `31924:<pubkey>:<dTag>`) — live references, never copies.
  CALENDAR_SUBSCRIBED_COLLECTIONS:
    'noornote_calendar_subscribed_collections_map',
  // Calendar addon: single saved public events (coordinates
  // `<kind>:<pubkey>:<dTag>`) imported into the grid via "Add to my cal".
  CALENDAR_SAVED_EVENTS: 'noornote_calendar_saved_events_map',
  // Calendar reminder default lead time in minutes (0 = never).
  CALENDAR_REMINDER_LEAD: 'noornote_calendar_reminder_lead_map',
  // Per-event lead override — Record<coordinate, minutes> (0 = never).
  CALENDAR_EVENT_LEADS: 'noornote_calendar_event_leads_map',
  // Calendar reminders acknowledged with "Ok" — keys `coordinate@occStartMs`.
  // Persistent so a dismissed reminder stays dismissed across restarts.
  CALENDAR_REMINDER_ACKED: 'noornote_calendar_reminder_acked_map',
  // Note taking deletion tombstones — Record<noteUuid, deletionTimestampSec>.
  // Prevents a GC'd kind:5 from resurrecting a deleted note on next fetch.
  NOTE_TAKING_TOMBSTONES: 'noornote_note_taking_tombstones_map',
  // Note taking reminder mirror — the LATEST reminder timestamp (unix sec)
  // across all non-deleted, non-trashed notes (0 = none). Written by
  // NoteTakingService on every mutation and by the reminder scan. The
  // always-on check `max > now` self-expires as time passes, so the flag
  // needs no scheduler: a past reminder stops keeping the runtime alive
  // by itself (v2 on-demand always-on reason, see isNoteTakingAutoLoaded).
  NOTE_TAKING_MAX_REMINDER_AT: 'noornote_note_taking_max_reminder_at_map',
  NOSTR_MAJLIS_ENABLED: 'noornote_nostr_majlis_enabled_map',
  NOSTR_MAJLIS_SETTINGS: 'noornote_nostr_majlis_settings_map',
  // Persistent Diyanet prayer-time cache — Record<ilceId, DiyanetDayTimes[]>.
  // The API only serves a rolling ~30 days; the "Fetch Prayer Times" button appends
  // the next window so the times survive reloads and work offline until they run out.
  NOSTR_MAJLIS_DIYANET_CACHE: 'noornote_nostr_majlis_diyanet_cache_map',
  // Acknowledged holiday reminders — string[] of `${holidayDate}:${key}` dedup
  // keys. Set when the user clicks "Ok" on a holiday alert bar so it never
  // re-shows for that occurrence across reloads/restarts. Pruned of past dates.
  NOSTR_MAJLIS_HOLIDAYS_ACK: 'noornote_nostr_majlis_holidays_ack_map',
  // Acknowledged prayer reminders — string[] of `${yyyy-m-d}:${prayerKey}` dedup
  // keys. Set when the user clicks "Ok" on a prayer alert bar so it never re-shows
  // for that prayer today across reloads/restarts. Pruned to today's date only.
  NOSTR_MAJLIS_PRAYERS_ACK: 'noornote_nostr_majlis_prayers_ack_map',
  // Daily Quran ayah cache — `{ dateKey, ayah }`. Holds the ayah fetched for
  // `dateKey` (local day); on fetch failure the stored ayah is shown regardless
  // of its date so the widget section never goes blank.
  NOSTR_MAJLIS_QURAN_DAILY_CACHE: 'noornote_nostr_majlis_quran_daily_cache_map',
  PETNAMES: 'noornote_petnames_map',
  DATA_SAVER_ENABLED: 'noornote_data_saver_enabled_map',

  // List privacy flags (per-account)
  PRIVATE_TRIBES_ENABLED: 'noornote_private_tribes_enabled_map',
  PRIVATE_FOLLOWS_ENABLED: 'noornote_private_follows_enabled_map',
  FOLLOWS_FILE_MIGRATION: 'noornote_follows_file_migration_map',
  PRIVATE_BOOKMARKS_ENABLED: 'noornote_private_bookmarks_enabled_map',
  PRIVATE_MUTES_ENABLED: 'noornote_private_mutes_enabled_map',
  PRIVATE_PETNAMES_ENABLED: 'noornote_private_petnames_enabled_map',
  MUTE_ENCRYPTION_METHOD: 'noornote_mute_encryption_method_map',

  // Media & display (per-account)
  MEDIA_SERVER: 'noornote_media_server_map',
  MEDIA_COMPRESSION: 'noornote_media_compression_map',
  SENSITIVE_MEDIA: 'noornote_sensitive_media_map',
  WALLET_BALANCE_VISIBLE: 'noornote_wallet_balance_visible_map',
  WALLET_BALANCE_LAST_MSATS: 'noornote_wallet_balance_last_msats_map',
  BOOKING_MY_BOOKINGS: 'noornote_booking_my_bookings_map',
  /** Booking page switch — persists IMMEDIATELY on toggle (the app-wide
   *  switch contract); "Save & publish slots" publishes the config and
   *  the slot events, the flag is this device's instant truth. */
  BOOKING_PAGE_ENABLED: 'noornote_booking_page_enabled_map',
  SCHEDULED_POSTS_ENABLED: 'noornote_scheduled_posts_enabled_map',

  // Service data (per-account)
  PROFILE_MOUNTS: 'noornote_profile_mounts_map',
  LIST_SYNC_MODE: 'noornote_list_sync_mode_map',
  /** Persisted follows mutual-verdict cache (FollowsExtendedFeatures). */
  FOLLOWS_MUTUAL_CACHE: 'noornote_follows_mutual_cache_map',
  EMOJI_FREQUENTLY_USED: 'noornote_emoji_frequently_used_map',
  /** Picked-GIF metadata (url → imeta fields) for publish-time NIP-92 tags. */
  GIF_META_CACHE: 'noornote_gif_meta_cache_map',
  PERSONAL_EMOJI_PACK: 'noornote_personal_emoji_pack_map',
  ARTICLE_NOTIFICATIONS: 'noornote_article_notifications_map',
  NOTIFICATIONS_CACHE_VERSION: 'noornote_notifications_cache_version_map',
  NOTIFICATIONS_CACHE_LIMIT: 'noornote_notifications_cache_limit_map',
  SUBMITTED_REPORTS: 'noornote_submitted_reports_map',
  FIAT_CURRENCY: 'noornote_fiat_currency_map',
  USER_ZAPS: 'noornote_user_zaps_map',
  OWN_ANON_ZAP_INVOICES: 'noornote_own_anon_zap_invoices_map',
  /** Own interactions (kind 7/6/16) removed via NIP-09 — never resurrect. */
  DELETED_INTERACTIONS: 'noornote_deleted_interactions_map',

  // SCC default content preference (per-account)
  SCC_DEFAULT_CONTENT: 'noornote_scc_default_content_map',

  // Composer drafts (per-account) — manual "Save draft" entries + failed posts.
  // One NoteDraft[] list shared by the New Note and Reply composers.
  NOTE_DRAFTS: 'noornote_note_drafts_map',

  // Follow Pack snapshots (per-account) — for diffing 39089 updates in TV/PV
  FOLLOW_PACK_SNAPSHOTS: 'noornote_follow_pack_snapshots_map',

  // Emoji Pack snapshots (per-account) — for diffing 30030 updates in TV/PV
  EMOJI_PACK_SNAPSHOTS: 'noornote_emoji_pack_snapshots_map',

  // List sync timestamps (Easy Mode timestamp-based sync)
  LIST_LAST_MODIFIED_FOLLOWS: 'noornote_list_lm_follows_map',
  LIST_LAST_MODIFIED_BOOKMARKS: 'noornote_list_lm_bookmarks_map',
  LIST_LAST_MODIFIED_MUTES: 'noornote_list_lm_mutes_map',
  LIST_LAST_MODIFIED_TRIBES: 'noornote_list_lm_tribes_map',
} as const;

export type StorageKey = (typeof StorageKeys)[keyof typeof StorageKeys];

export type FontSizeScale = 'small' | 'default' | 'large' | 'x-large';

// Notification priority: 1 = highest (pulsing), 2 = medium (solid), 3 = lowest (hollow)
export type NotificationPriority = 1 | 2 | 3;

// Maps notification type to priority
export type NotificationPriorityMap = Record<string, NotificationPriority>;

export class PerAccountLocalStorage {
  private static instance: PerAccountLocalStorage;

  private constructor() {}

  public static getInstance(): PerAccountLocalStorage {
    if (!PerAccountLocalStorage.instance) {
      PerAccountLocalStorage.instance = new PerAccountLocalStorage();
    }
    return PerAccountLocalStorage.instance;
  }

  /**
   * Get current user's pubkey
   */
  private getCurrentPubkey(): string | null {
    const authService = AuthService.getInstance();
    const user = authService.getCurrentUser();
    return user?.pubkey || null;
  }

  /**
   * Get value for current user
   */
  public get<T>(key: StorageKey, defaultValue: T): T {
    const pubkey = this.getCurrentPubkey();
    if (!pubkey) return defaultValue;

    return this.getForPubkey(key, pubkey, defaultValue);
  }

  /**
   * Get the post truncation preference (true = truncate long posts behind
   * a "Show More" button, false = always show posts in full) with
   * automatic migration from the legacy inverted DISABLE_POST_TRUNCATION
   * key: legacy true (truncation off) maps to false, legacy false
   * (truncation on) maps to true. Only the DEFAULT flipped — legacy unset
   * reads false (posts in full), the intended default change.
   */
  public getPostTruncationEnabled(): boolean {
    const pubkey = this.getCurrentPubkey();
    if (!pubkey) return false;

    const stored = this.getForPubkey<boolean | null>(
      StorageKeys.ENABLE_POST_TRUNCATION,
      pubkey,
      null
    );
    if (stored !== null) return stored;

    // Legacy read + one-time migrate: invert the stored disable flag,
    // then drop the legacy key. Unset stays unmigrated — the default
    // (false) reads identically either way.
    const legacyDisabled = this.getForPubkey<boolean | null>(
      StorageKeys.DISABLE_POST_TRUNCATION,
      pubkey,
      null
    );
    if (legacyDisabled === null) return false;

    const migrated = !legacyDisabled;
    this.setForPubkey(StorageKeys.ENABLE_POST_TRUNCATION, pubkey, migrated);
    this.removeForPubkey(StorageKeys.DISABLE_POST_TRUNCATION, pubkey);
    return migrated;
  }

  /**
   * Set the post truncation preference for the current user.
   */
  public setPostTruncationEnabled(enabled: boolean): void {
    this.set(StorageKeys.ENABLE_POST_TRUNCATION, enabled);
  }

  /**
   * Get value for specific pubkey
   */
  public getForPubkey<T>(key: StorageKey, pubkey: string, defaultValue: T): T {
    try {
      const mapStr = localStorage.getItem(key);
      if (!mapStr) return defaultValue;

      const map = JSON.parse(mapStr) as Record<string, T>;
      return map[pubkey] ?? defaultValue;
    } catch {
      return defaultValue;
    }
  }

  /**
   * Set value for current user (SYNC - no data loss!)
   */
  public set<T>(key: StorageKey, value: T): void {
    const pubkey = this.getCurrentPubkey();
    if (!pubkey) return;

    this.setForPubkey(key, pubkey, value);
  }

  /**
   * Set value for specific pubkey
   * @throws QuotaExceededError if localStorage is full (caller must handle!)
   */
  public setForPubkey<T>(key: StorageKey, pubkey: string, value: T): void {
    const mapStr = localStorage.getItem(key);
    let map: Record<string, T> = {};
    if (mapStr) {
      try {
        map = JSON.parse(mapStr) as Record<string, T>;
      } catch (e) {
        // Corrupt stored JSON (e.g. torn write from a second tab racing the
        // read-modify-write): the map is unrecoverable — start fresh instead
        // of throwing on EVERY subsequent write for this key. The new value
        // overwrites the corrupt entry, so this self-heals on the first set.
        console.error(
          `PerAccountLocalStorage: corrupt JSON for ${key}, resetting map`,
          e
        );
        map = {};
      }
    }
    map[pubkey] = value;
    localStorage.setItem(key, JSON.stringify(map));
    this.notifyWrite(key);
  }

  /**
   * Remove value for current user
   */
  public remove(key: StorageKey): void {
    const pubkey = this.getCurrentPubkey();
    if (!pubkey) return;

    this.removeForPubkey(key, pubkey);
  }

  /**
   * Remove value for specific pubkey
   */
  public removeForPubkey(key: StorageKey, pubkey: string): void {
    try {
      const mapStr = localStorage.getItem(key);
      if (!mapStr) return;

      const map = JSON.parse(mapStr) as Record<string, unknown>;
      delete map[pubkey];
      localStorage.setItem(key, JSON.stringify(map));
      this.notifyWrite(key);
    } catch (e) {
      console.error('PerAccountLocalStorage.remove failed:', e);
    }
  }

  /**
   * Sound-events layer 2 (docs/todos/sound-events.md): one tick per
   * successful per-account write. Browser-only (node-env tests exercise
   * the storage logic without a browser runtime); the listener side
   * (SoundEventsService) owns the rate limiting and the OFF no-op.
   */
  private notifyWrite(key: string): void {
    if (typeof window === 'undefined') return;
    TypedEventBus.getInstance().emit('storage:written', { key });
  }

  /**
   * Get entire map (for debugging/migration)
   */
  public getMap<T>(key: StorageKey): Record<string, T> {
    try {
      const mapStr = localStorage.getItem(key);
      if (!mapStr) return {};
      return JSON.parse(mapStr) as Record<string, T>;
    } catch {
      return {};
    }
  }
}
