/**
 * Relay Configuration Service
 * Manages user's relay settings and preferences
 * Fetches user's relay list (NIP-65) on login
 *
 * Storage: Per-account via PerAccountLocalStorage
 * - On login: Load from cache first, fetch from relays if no cache
 * - On logout: Clear memory, keep cache for next login
 * - Emits 'relays:loaded' after loading (for UI updates)
 */

import { TypedEventBus } from '../core/TypedEventBus';
import { AuthService } from './AuthService';
import { SystemLogger } from './SystemLogger';
import { UserProfileService } from './UserProfileService';
import { RelayListOrchestrator } from './orchestration/RelayListOrchestrator';
import { PerAccountLocalStorage, StorageKeys } from './PerAccountLocalStorage';
import { isDataSaverEnabled } from './DataSaverService';
import { RelayRateLimitGuard } from './transport/RelayRateLimitGuard';
import { PlatformService } from './PlatformService';
import { diagLog } from './DiagnosticLogger';
import { BROWSER_MAX_READ_RELAYS, capReadRelays } from './relayReadCap';
import {
  dedupeRelaysByNormalizedUrl,
  relayKindDiffers,
  unionRelayKind,
} from './relayListDiff';
import { normalizeRelayUrl } from '../helpers/normalizeRelayUrl';
import type { RelayConsentPayload } from '../core/events';

export type RelayType = 'read' | 'write' | 'inbox';

/**
 * Browser environments share a global WebSocket budget across ALL tabs
 * (~255 in Chromium, ~200 in Firefox) — see `relayReadCap.ts`. Re-exported
 * here so relay consumers (e.g. the settings UI) need only RelayConfig.
 */
export { BROWSER_MAX_READ_RELAYS, capReadRelays } from './relayReadCap';

export interface RelayInfo {
  url: string;
  name?: string;
  types: RelayType[];
  isPaid: boolean;
  requiresAuth: boolean;
  isActive: boolean;
  lastConnected?: Date;
  errorCount?: number;
}

export class RelayConfig {
  private static instance: RelayConfig;
  private relays: Map<string, RelayInfo> = new Map();
  private eventBus: TypedEventBus;
  private systemLogger: SystemLogger;
  private perAccountStorage: PerAccountLocalStorage;
  /** Logged-in pubkey (null = logged out) — drives the re-sync schedule. */
  private currentPubkey: string | null = null;
  /** One-shot "settled" re-check shortly after login. */
  private resyncTimeout: ReturnType<typeof setTimeout> | null = null;
  /** Periodic divergence check (30 min). */
  private resyncInterval: ReturnType<typeof setInterval> | null = null;
  /** Newest remote lists awaiting the user's consent decision. */
  /** Relay-list sync armed for the current session? (focus-scoped: arms
   * on the FIRST focus-enter, not at login — silent SV.) */
  private relaySyncArmed = false;
  private pendingConsent: RelayConsentPayload | null = null;
  /** What the NETWORK last said is published for us (kind 10002 write
   * count / kind 10050 inbox count) — the Relay-Redundancy Guard's
   * reachability signal. Undefined = never seen a list for that kind. */
  private lastRemotePublishedCounts: {
    write?: number;
    inbox?: number;
  } = {};

  private constructor() {
    this.eventBus = TypedEventBus.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.perAccountStorage = PerAccountLocalStorage.getInstance();

    this.setupLoginListener();
    this.adoptRestoredSession();
  }

  /**
   * Session-restore boots emit 'user:login' from AuthService's
   * fire-and-forget initializeSession — potentially BEFORE this
   * singleton is constructed (the first getInstance() comes lazily
   * via NostrTransport), so the login listener above never hears it
   * and the relay-list sync would never run. Adopt the restored
   * session explicitly once auth init settles; an explicit login that
   * already won the race is a no-op (currentPubkey set).
   */
  private adoptRestoredSession(): void {
    // Optional call: thin AuthService mocks in unit tests lack the method.
    const auth = AuthService.getInstance();
    void auth
      .waitForInitialization?.()
      .then(() => {
        if (this.currentPubkey) return;
        const user = AuthService.getInstance().getCurrentUser();
        if (!user) return;
        this.currentPubkey = user.pubkey;
        // Focus-scoped: no boot fetch/schedule here either — the focus
        // driver's event below arms the relay sync on first use. The
        // cached list still loads (see the login listener — Settings on
        // the SV must show the real list).
        this.relaySyncArmed = false;
        if (this.loadCachedRelayList()) {
          this.eventBus.emit('relays:loaded');
        }
      })
      .catch(() => {
        // Auth init failure: no session, nothing to adopt
      });
    // Arm the relay-list sync on the FIRST focus-enter (per session).
    this.eventBus.on('focus:domain-focused', data => {
      if (!data?.id || this.relaySyncArmed || !this.currentPubkey) return;
      this.relaySyncArmed = true;
      this.startResyncSchedule();
      void this.loadRelayListForUser(this.currentPubkey);
    });
  }

  public static getInstance(): RelayConfig {
    if (!RelayConfig.instance) {
      RelayConfig.instance = new RelayConfig();
    }
    return RelayConfig.instance;
  }

  /**
   * The user's relay map holds ONLY relays the user chose (published kind
   * -10002 / added in Settings / adopted via consent). The aggregator
   * fallback layer stays program-internal: getAggregatorRelays() feeds
   * getReadRelays()/getMetadataRelays() directly and must never enter
   * this map — it would leak into the published NIP-65 list and into
   * every device that adopts it.
   */

  /**
   * Get relays filtered by type
   */
  public getRelaysByType(type: RelayType): RelayInfo[] {
    return Array.from(this.relays.values())
      .filter(relay => relay.isActive && relay.types.includes(type))
      .sort((a, b) => {
        if (a.isPaid === b.isPaid) return 0;
        return a.isPaid ? 1 : -1;
      });
  }

  /**
   * Get read relays for timeline loading
   *
   * Relays currently in rate-limit backoff (RelayRateLimitGuard — relay
   * complained via NOTICE/CLOSED, or a reconnect storm) are excluded, so
   * every scheduled poll and fetch skips them until the backoff expires.
   */
  public getReadRelays(): string[] {
    const readRelays = this.getRelaysByType('read').map(relay => relay.url);

    const localRelaySettings = this.loadLocalRelaySettings();
    if (localRelaySettings.enabled) {
      if (!readRelays.includes(localRelaySettings.url)) {
        readRelays.push(localRelaySettings.url);
      }
    }

    const aggregatorRelays = this.getAggregatorRelays();
    for (const aggregator of aggregatorRelays) {
      if (!readRelays.includes(aggregator)) {
        readRelays.push(aggregator);
      }
    }

    // Backoff first, then the browser-connection cap — a relay going into
    // backoff frees its slot for the next in line.
    const withoutBackoff = this.filterBackedOff(readRelays);
    const cap = this.readRelayCap();
    const capped = capReadRelays(withoutBackoff, cap);
    if (capped.length < withoutBackoff.length) {
      diagLog('relays', 'Read relays capped for browser socket budget', {
        configured: withoutBackoff.length,
        connected: capped.length,
        cap,
      });
    }
    return capped;
  }

  /**
   * Browser connection cap, or null on Electron (single window, no shared
   * browser socket budget — the full configured set connects).
   */
  private readRelayCap(): number | null {
    const platform = PlatformService.getInstance();
    return platform.isElectron ? null : BROWSER_MAX_READ_RELAYS;
  }

  /**
   * Drop rate-limit-backoff relays from a set. No import cycle: the guard
   * only pulls DiagnosticLogger + SystemLogger, never RelayConfig.
   */
  private filterBackedOff(urls: string[]): string[] {
    if (urls.length === 0) return urls;
    return RelayRateLimitGuard.getInstance().filter(urls);
  }

  /**
   * Load local relay settings from localStorage
   */
  public loadLocalRelaySettings(): {
    enabled: boolean;
    url: string;
    mode: string;
  } {
    try {
      const stored = localStorage.getItem('noornote_local_relay');
      if (stored) {
        // LocalRelaySettings persisted shape (own storage format)
        return JSON.parse(stored) as {
          enabled: boolean;
          url: string;
          mode: string;
        };
      }
    } catch (error) {
      // Failed to load local relay settings
    }

    return {
      enabled: false,
      mode: 'test',
      url: 'ws://localhost:7777',
    };
  }

  /**
   * Get write relays for publishing
   */
  public getWriteRelays(): string[] {
    return this.getRelaysByType('write').map(relay => relay.url);
  }

  /**
   * Get inbox relays for DMs
   */
  public getInboxRelays(): string[] {
    return this.getRelaysByType('inbox').map(relay => relay.url);
  }

  /**
   * Add or update a relay
   */
  public addRelay(
    relayInfo: Omit<RelayInfo, 'errorCount' | 'lastConnected'>
  ): void {
    // Canonical form (no trailing slash) — the map is keyed by exact url,
    // so an un-normalized url would become a SECOND entry for the same
    // relay (2026-12-09 split-entry lesson).
    const url = normalizeRelayUrl(relayInfo.url);
    const existing = this.relays.get(url);
    const relay: RelayInfo = {
      ...relayInfo,
      url,
      errorCount: existing?.errorCount || 0,
    };
    if (existing?.lastConnected) {
      relay.lastConnected = existing.lastConnected;
    }

    this.relays.set(url, relay);
    this.saveToCache();
  }

  /**
   * Remove a relay
   */
  public removeRelay(rawUrl: string): void {
    // Same key convention as addRelay — slash variants are one relay.
    this.relays.delete(normalizeRelayUrl(rawUrl));
    this.saveToCache();
  }

  /**
   * Update relay connection status
   */
  public updateRelayStatus(
    url: string,
    connected: boolean,
    error?: boolean
  ): void {
    const relay = this.relays.get(url);
    if (relay) {
      if (connected) {
        relay.lastConnected = new Date();
        relay.errorCount = 0;
      } else if (error) {
        relay.errorCount = (relay.errorCount || 0) + 1;
      }
      this.saveToCache();
    }
  }

  /**
   * Get all relays for management UI
   */
  public getAllRelays(): RelayInfo[] {
    return Array.from(this.relays.values());
  }

  /**
   * Background fallback layer for content lookups and broad-reach
   * broadcasts. Includes both mainstream content-relays (damus, snort,
   * nos.lol, primal, offchain-via-NoteService's read-set union) AND
   * the canonical profile-indexer (purplepag.es).
   *
   * Used by:
   *   - `publishEverywhere` (kind:0 / kind:10002 / kind:10050) — so
   *     identity + relay-list metadata is broadly findable.
   *   - `NoteService.fetchFromRelays` (bookmark resolution, quoted
   *     notes, deep-link by event-id) — events whose author we don't
   *     pre-know need a broad fetch surface.
   *   - `BroadcastDeleteService` — kind:5 deletions need maximum reach.
   *   - `ZapStatsService`, `FollowerCountService` — broad stats fetches.
   *   - `StarterFeedOrchestrator`, `PublicTimelineComponent` —
   *     onboarding paths where the user has no relay-setup yet.
   *   - `NotificationsOrchestrator`, `ReactionsOrchestrator` — broad
   *     coverage for reactor-pubkeys we don't know in advance.
   *
   * Yes, these relays overlap with what the wizard suggests as the
   * user's default content-relay set (damus / nos.lol / primal /
   * offchain). The overlap is intentional structural redundancy:
   * multiple code paths can independently reach the same relay,
   * NDK pools a single WebSocket per URL, so there is no double-
   * connection cost. A previous attempt (66c1e727) to trim this set
   * down to purplepag-only broke bookmark resolution, zap stats,
   * broadcast-delete reach and onboarding feed coverage — reverted.
   */
  public getAggregatorRelays(forceFull = false): string[] {
    // `forceFull` lets a feature that has explicit informed consent (e.g. the
    // Follower Notification addon's baseline sweep) bypass the Data Saver
    // reduction, so its coverage isn't silently halved on mobile.
    const set =
      isDataSaverEnabled() && !forceFull
        ? [
            // 'wss://nostr.mom', // disabled: near-duplicate dataset of relay.mostr.pub
            'wss://nos.lol',
            // 'wss://relay.ditto.pub', // disabled: +2 exclusive followers and never sends EOSE (times out every fetch)
            'wss://relay.primal.net',
            'wss://nostr21.com',
            'wss://noornode.nostr1.com/',
          ]
        : [
            // 'wss://nostr.mom', // disabled: near-duplicate dataset of relay.mostr.pub
            'wss://relay.snort.social',
            'wss://nos.lol',
            // 'wss://relay.ditto.pub', // disabled: +2 exclusive followers and never sends EOSE (times out every fetch)
            'wss://relay.primal.net',
            'wss://purplepag.es',
            'wss://relay.mostr.pub',
            'wss://relay.zapstore.dev',
            'wss://nostr21.com',
            'wss://noornode.nostr1.com/',
          ];
    // Rate-limit-backoff relays (e.g. nos.lol told us to slow down) sit out
    // until their backoff expires.
    return this.filterBackedOff(set);
  }

  /**
   * Discovery + dedicated metadata indexers. Used for `publishEverywhere`
   * broadcasts of identity events (kind:0 / kind:10002 / kind:10050) so
   * other clients can find the user's relay-list and profile regardless
   * of which relays they happen to query.
   */
  public getMetadataRelays(): string[] {
    if (isDataSaverEnabled()) {
      return [...this.getAggregatorRelays(), 'wss://purplepag.es'];
    }
    return [
      ...this.getAggregatorRelays(),
      'wss://index.hzrd149.com/',
      'wss://indexer.coracle.social/',
      'wss://user.kindpag.es/',
    ];
  }

  /**
   * Get user-configured read relays (excludes aggregator relays)
   */
  public getUserReadRelays(): string[] {
    const readRelays = this.getRelaysByType('read').map(relay => relay.url);

    const localRelaySettings = this.loadLocalRelaySettings();
    if (
      localRelaySettings.enabled &&
      !readRelays.includes(localRelaySettings.url)
    ) {
      readRelays.push(localRelaySettings.url);
    }

    return readRelays;
  }

  /**
   * Load relay list from per-account cache
   * Returns true if cache was loaded, false if empty
   */
  private loadFromCache(): boolean {
    try {
      const cached = this.perAccountStorage.get<RelayInfo[]>(
        StorageKeys.RELAY_LIST,
        []
      );
      if (cached.length > 0) {
        this.relays.clear();
        // Repair pass (2026-12-09): lists that grew slash-variant
        // duplicates before the normalization convention (e.g.
        // bitcoinmajlis as a (r/w) no-slash entry AND a (i) slashed one)
        // merge into one canonical entry on load. Persisted directly —
        // NOT via saveToCache, which advances the consent timestamps and
        // would silently swallow a pending consent decision.
        const { merged, changed } = dedupeRelaysByNormalizedUrl(cached);
        merged.forEach(relay => {
          this.relays.set(relay.url, relay);
        });
        if (changed) {
          this.perAccountStorage.set(StorageKeys.RELAY_LIST, merged);
          this.systemLogger.info(
            'RelayConfig',
            `Relay list repaired: merged duplicate slash variants (${cached.length} → ${merged.length})`
          );
        }
        return true;
      }
    } catch (error) {
      // Failed to load from cache
    }
    return false;
  }

  /**
   * Save relay list to per-account cache.
   * Advances both timestamps (for local UI changes via addRelay/removeRelay).
   */
  private saveToCache(): void {
    try {
      const now = Math.floor(Date.now() / 1000);
      const relayArray = Array.from(this.relays.values());
      this.perAccountStorage.set(StorageKeys.RELAY_LIST, relayArray);
      this.perAccountStorage.set(StorageKeys.RELAY_LIST_TIMESTAMP, now);
      this.perAccountStorage.set(StorageKeys.INBOX_RELAY_LIST_TIMESTAMP, now);
    } catch (error) {
      // Failed to save to cache
    }
  }

  /**
   * Get cached relay list timestamp (created_at of last Kind 10002)
   */
  private getCacheTimestamp(): number {
    return this.perAccountStorage.get<number>(
      StorageKeys.RELAY_LIST_TIMESTAMP,
      0
    );
  }

  /**
   * Get cached inbox relay list timestamp (created_at of last Kind 10050)
   */
  private getInboxCacheTimestamp(): number {
    return this.perAccountStorage.get<number>(
      StorageKeys.INBOX_RELAY_LIST_TIMESTAMP,
      0
    );
  }

  /**
   * Clear the user's relay list (memory only — logged-out state owns no
   * relays; reads keep working via the program-internal aggregator layer).
   */
  public resetToDefaults(): void {
    this.relays.clear();
  }

  /**
   * Clear all relays from memory (no re-init of defaults)
   */
  public clearRelays(): void {
    this.relays.clear();
  }

  /**
   * Setup listener for user login/logout
   */
  private setupLoginListener(): void {
    this.eventBus.on(
      'user:login',
      async (data: { npub: string; pubkey: string }) => {
        this.currentPubkey = data.pubkey;
        // Focus-scoped machinery (2026-11-30): NO relay fetch, NO resync
        // schedule at login — the SV is absolutely silent. The relay-list
        // sync arms when the FIRST focus enters (relays are about to be
        // used); the once-per-session flag keeps later focus switches
        // from re-fetching.
        this.relaySyncArmed = false;
        // The CACHED list still loads at login (sync localStorage read,
        // zero network): Settings → Relays opens from the SV and must
        // show the user's actual list, not a false "No relays
        // configured" (the pre-focus cache-load was masked by the
        // aggregator injection — after its removal the gap surfaced).
        if (this.loadCachedRelayList()) {
          this.eventBus.emit('relays:loaded');
        }
      }
    );

    this.eventBus.on('user:logout', () => {
      this.systemLogger.info(
        'RelayConfig',
        'User logged out, clearing the relay list'
      );
      this.currentPubkey = null;
      this.pendingConsent = null;
      this.relaySyncArmed = false;
      this.stopResyncSchedule();
      this.resetToDefaults();
      this.eventBus.emit('relays:updated');
      this.eventBus.emit('relays:loaded');
    });
  }

  /**
   * Load the per-account cached relay list into the map (no network).
   * Returns whether a cached list was applied.
   */
  private loadCachedRelayList(): boolean {
    return this.loadFromCache();
  }

  /**
   * Re-sync schedule: one settled re-check ~15s after login (late relay
   * answers miss the login sync) and a periodic check every 30 min. All
   * runs go through the SAME consent-gated sync — whenever the other
   * side (another client/device) changed the list, the dialog asks.
   */
  private startResyncSchedule(): void {
    this.stopResyncSchedule();
    this.resyncTimeout = setTimeout(() => {
      this.resyncTimeout = null;
      if (this.currentPubkey)
        void this.syncFromRelays(this.currentPubkey, true);
    }, 15_000);
    this.resyncInterval = setInterval(
      () => {
        if (this.currentPubkey)
          void this.syncFromRelays(this.currentPubkey, true);
      },
      30 * 60 * 1000
    );
  }

  private stopResyncSchedule(): void {
    if (this.resyncTimeout) {
      clearTimeout(this.resyncTimeout);
      this.resyncTimeout = null;
    }
    if (this.resyncInterval) {
      clearInterval(this.resyncInterval);
      this.resyncInterval = null;
    }
  }

  /**
   * Load relay list for user: cache first for instant UI, then background-sync
   * from relays to pick up changes made on other instances.
   * Emits 'relays:loaded' when cache is ready, 'relays:updated' if relay data is newer.
   */
  private async loadRelayListForUser(pubkey: string): Promise<void> {
    const hadCache = this.loadFromCache();

    if (hadCache) {
      this.systemLogger.info(
        'RelayConfig',
        `Loaded ${this.relays.size} relays from cache`
      );
      this.eventBus.emit('relays:loaded');

      // Background-sync: check relays for newer list (don't block UI)
      void this.syncFromRelays(pubkey, hadCache);
      return;
    }

    // No cache — must fetch before UI can proceed
    await this.syncFromRelays(pubkey, hadCache);
    this.eventBus.emit('relays:loaded');
  }

  /**
   * Merge a fetched relay kind into the relay map, replacing old entries of that type
   * category while preserving other types. Returns summary parts for logging.
   */
  private mergeRelayKind(
    result: { relays: RelayInfo[]; timestamp: number },
    typesToReplace: RelayType[],
    label: string
  ): string[] {
    const replaceSet = new Set(typesToReplace);
    const parts: string[] = [];

    // Compute old URLs that have any of the types being replaced (keys
    // normalized — slash variants are the same relay, 2026-12-09).
    const oldUrls = new Set(
      [...this.relays.values()]
        .filter(r => r.types.some(t => replaceSet.has(t)))
        .map(r => normalizeRelayUrl(r.url))
    );
    const newUrls = new Set(result.relays.map(r => normalizeRelayUrl(r.url)));

    const added = [...newUrls].filter(url => !oldUrls.has(url)).length;
    const removed = [...oldUrls].filter(url => !newUrls.has(url)).length;

    // Strip replaced types from all relays, remove those with no types left
    for (const [url, relay] of this.relays) {
      relay.types = relay.types.filter(t => !replaceSet.has(t));
      if (relay.types.length === 0) this.relays.delete(url);
    }

    // Merge new relays, preserving existing types from other kinds
    for (const relay of result.relays) {
      const url = normalizeRelayUrl(relay.url);
      const existing = this.relays.get(url);
      if (existing) {
        existing.types = [...new Set([...existing.types, ...relay.types])];
      } else {
        this.relays.set(url, { ...relay, url });
      }
    }

    if (added > 0) parts.push(`${added} new ${label}${added > 1 ? 's' : ''}`);
    if (removed > 0)
      parts.push(`${removed} ${label}${removed > 1 ? 's' : ''} removed`);
    return parts;
  }

  /**
   * Fetch relay lists from relays (Kind 10002 + Kind 10050) and update if newer.
   * Called on first login (blocking) and as background-sync (non-blocking).
   */
  private async syncFromRelays(
    pubkey: string,
    requireConsent = false
  ): Promise<void> {
    const orchestrator = RelayListOrchestrator.getInstance();
    const profileService = UserProfileService.getInstance();
    const username =
      profileService.getUsername(pubkey) || `${pubkey.slice(0, 8)}...`;

    this.systemLogger.info('RelayConfig', `Syncing ${username}'s relay list`);

    try {
      // A consent decision is still open — re-offer the stash on every
      // scheduled run (a dialog displaced by another modal or closed
      // undecided must come back) instead of re-fetching.
      if (this.pendingConsent) {
        this.eventBus.emit('relays:consent-required', this.pendingConsent);
        return;
      }

      const bootstrapRelays = this.getBootstrapRelays();

      // Fetch Kind 10002 (read/write) and Kind 10050 (inbox) in parallel
      const [relayResult, inboxResult] = await Promise.all([
        orchestrator.fetchRelayList(pubkey, bootstrapRelays),
        orchestrator.fetchDMRelayList(pubkey, bootstrapRelays),
      ]);

      // Record what the NETWORK says is published (the Relay-Redundancy
      // Guard's reachability signal — others resolve us via these lists,
      // regardless of what this device has configured).
      if (relayResult || inboxResult) {
        if (relayResult) {
          this.lastRemotePublishedCounts.write = relayResult.relays.filter(
            relay => relay.types.includes('write')
          ).length;
        }
        if (inboxResult) {
          this.lastRemotePublishedCounts.inbox = inboxResult.relays.length;
        }
      }

      const parts: string[] = [];
      let newRelayTimestamp: number | undefined;
      let newInboxTimestamp: number | undefined;
      const consent: RelayConsentPayload = {};

      // --- Kind 10002: read/write relays ---
      if (
        relayResult &&
        relayResult.relays.length > 0 &&
        relayResult.timestamp > this.getCacheTimestamp()
      ) {
        // Consent gate: a local list exists AND the remote one really
        // differs → the user decides (adopt / keep / merge). Identical
        // content stays a silent timestamp adopt; first login (no cache)
        // adopts without asking.
        if (
          requireConsent &&
          relayKindDiffers(
            Array.from(this.relays.values()),
            relayResult.relays,
            ['read', 'write']
          )
        ) {
          consent.relayList = {
            relays: relayResult.relays,
            timestamp: relayResult.timestamp,
          };
        } else {
          parts.push(
            ...this.mergeRelayKind(relayResult, ['read', 'write'], 'relay')
          );
          newRelayTimestamp = relayResult.timestamp;
        }
      }

      // --- Kind 10050: inbox relays ---
      if (
        inboxResult &&
        inboxResult.relays.length > 0 &&
        inboxResult.timestamp > this.getInboxCacheTimestamp()
      ) {
        if (
          requireConsent &&
          relayKindDiffers(
            Array.from(this.relays.values()),
            inboxResult.relays,
            ['inbox']
          )
        ) {
          consent.inboxList = {
            relays: inboxResult.relays,
            timestamp: inboxResult.timestamp,
          };
        } else {
          parts.push(
            ...this.mergeRelayKind(inboxResult, ['inbox'], 'inbox relay')
          );
          newInboxTimestamp = inboxResult.timestamp;
        }
      }

      // Divergence: hand the decision to the user (modal), keep the local
      // list untouched until they choose.
      if (consent.relayList || consent.inboxList) {
        this.pendingConsent = consent;
        this.systemLogger.info(
          'RelayConfig',
          'Published relay list is newer and differs, awaiting your decision'
        );
        this.eventBus.emit('relays:consent-required', consent);
        return;
      }

      const changed =
        newRelayTimestamp !== undefined || newInboxTimestamp !== undefined;

      if (changed) {
        try {
          const relayArray = Array.from(this.relays.values());
          this.perAccountStorage.set(StorageKeys.RELAY_LIST, relayArray);
          if (newRelayTimestamp)
            this.perAccountStorage.set(
              StorageKeys.RELAY_LIST_TIMESTAMP,
              newRelayTimestamp
            );
          if (newInboxTimestamp)
            this.perAccountStorage.set(
              StorageKeys.INBOX_RELAY_LIST_TIMESTAMP,
              newInboxTimestamp
            );
        } catch {
          // Failed to save to cache
        }

        if (parts.length === 0) parts.push('relay settings updated');
        this.systemLogger.success(
          'RelayConfig',
          `Relay sync: ${parts.join(', ')}`
        );
        this.eventBus.emit('relays:updated');
      } else {
        const noData =
          (!relayResult || relayResult.relays.length === 0) &&
          (!inboxResult || inboxResult.relays.length === 0);
        if (noData) {
          this.systemLogger.info(
            'RelayConfig',
            'No relay list found on relays, using defaults'
          );
        } else {
          this.systemLogger.info('RelayConfig', 'Relay list is up to date');
        }
      }
    } catch (error) {
      console.debug('[RelayConfig] Background sync failed:', error);
    } finally {
      // One sync pass done (merged, consent-stashed, no-data or failed) —
      // the Relay-Redundancy Guard re-evaluates here; its freshest picture
      // of config + remote state.
      this.eventBus.emit('relays:sync-settled');
    }
  }

  // ========== Relay-List-Consent (no silent overwrite) ==========

  /** Last remote-published counts seen by syncFromRelays (guard signal). */
  public getPublishedRelayCounts(): { write?: number; inbox?: number } {
    return this.lastRemotePublishedCounts;
  }

  /** Stashed newest remote lists awaiting the user's decision. */
  public getPendingRelayConsent(): RelayConsentPayload | null {
    return this.pendingConsent;
  }

  /**
   * Record that our own publish went out (Republish path): the network
   * now serves these counts — keeps the guard's published-count signal
   * from re-prompting on stale numbers.
   */
  public markLocalListsPublished(write: number, inbox: number): void {
    this.lastRemotePublishedCounts.write = write;
    this.lastRemotePublishedCounts.inbox = inbox;
  }

  public clearPendingRelayConsent(): void {
    this.pendingConsent = null;
  }

  /**
   * Adopt the stashed remote lists as-is (dialog: adopt). The remote
   * timestamps become the cache timestamps so the same event never
   * re-asks.
   */
  public applyRemoteRelayLists(): void {
    const consent = this.pendingConsent;
    if (!consent) return;
    const parts: string[] = [];
    if (consent.relayList) {
      parts.push(
        ...this.mergeRelayKind(consent.relayList, ['read', 'write'], 'relay')
      );
    }
    if (consent.inboxList) {
      parts.push(
        ...this.mergeRelayKind(consent.inboxList, ['inbox'], 'inbox relay')
      );
    }
    this.pendingConsent = null;
    this.saveToCache();
    if (consent.relayList) {
      this.perAccountStorage.set(
        StorageKeys.RELAY_LIST_TIMESTAMP,
        consent.relayList.timestamp
      );
    }
    if (consent.inboxList) {
      this.perAccountStorage.set(
        StorageKeys.INBOX_RELAY_LIST_TIMESTAMP,
        consent.inboxList.timestamp
      );
    }
    this.systemLogger.success(
      'RelayConfig',
      `Relay list adopted: ${parts.join(', ')}`
    );
    this.eventBus.emit('relays:updated');
  }

  /**
   * Apply the union of local + stashed remote lists (dialog: merge) and
   * return the merged slices for the caller to publish. Timestamps move
   * to now, so the stale remote events no longer win the next sync.
   */
  public applyMergedRelayLists(): {
    relayInfos: RelayInfo[];
    inboxInfos: RelayInfo[];
  } {
    const consent = this.pendingConsent;
    if (!consent) {
      throw new Error('No pending relay consent');
    }
    const local = Array.from(this.relays.values());
    const now = Math.floor(Date.now() / 1000);
    if (consent.relayList) {
      const union = unionRelayKind(local, consent.relayList.relays, [
        'read',
        'write',
      ]);
      this.mergeRelayKind(
        { relays: union, timestamp: now },
        ['read', 'write'],
        'relay'
      );
    }
    if (consent.inboxList) {
      const union = unionRelayKind(local, consent.inboxList.relays, ['inbox']);
      this.mergeRelayKind(
        { relays: union, timestamp: now },
        ['inbox'],
        'inbox relay'
      );
    }
    this.pendingConsent = null;
    this.saveToCache();
    this.systemLogger.success('RelayConfig', 'Relay lists merged');
    this.eventBus.emit('relays:updated');
    const all = Array.from(this.relays.values());
    return {
      relayInfos: all.filter(r => r.types.some(t => t !== 'inbox')),
      inboxInfos: all.filter(r => r.types.includes('inbox')),
    };
  }

  /**
   * Keep-local decision: nothing is published (user decision). Advancing
   * the cache timestamps makes the stale remote events lose every future
   * sync comparison — until a REAL newer change appears on the relays.
   */
  public markLocalRelayListPublished(): void {
    this.pendingConsent = null;
    this.saveToCache();
  }

  /**
   * Get bootstrap relays for fetching user's NIP-65 relay list at login
   */
  private getBootstrapRelays(): string[] {
    return this.getAggregatorRelays();
  }
}
