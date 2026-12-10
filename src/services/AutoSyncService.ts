/**
 * AutoSyncService
 * Coordinates automatic list synchronization in Easy Mode
 *
 * @purpose Automatically sync lists when changes occur (Easy Mode)
 * @architecture
 *   - Listens to list update events (follow:updated, bookmark:updated, mute:updated, tribe:updated)
 *   - On change: Publish to relays (debounced). Desktop: also save to file immediately.
 *   - On startup: Sync from relays 10 seconds after login
 *   - Periodic sync: Every 5 minutes from relays
 *   - v2 first publish: A fresh account's lists (follows, mutes, tribes,
 *     bookmarks) are published once no write relay holds the list yet
 *     (focus side tasks, one-shot per session)
 *   - Offline-aware: Pauses relay sync when offline, resumes when back online
 *   - Web/Phone: No file operations (only relay sync)
 */

import type { NDKFilter } from '@nostr-dev-kit/ndk';
import { TypedEventBus } from '../core/TypedEventBus';
import {
  getListLastModified,
  setListLastModified,
  type ListType as StorageListType,
} from '../lists/storage';
import { getTransport, getWriteRelays } from '../lists/relays';
import { AuthService } from './AuthService';
import { ConnectivityService } from './ConnectivityService';
import { PlatformService } from './PlatformService';
import { SystemLogger } from './SystemLogger';
import { isEasyMode } from '../helpers/ListSyncMode';
import { diagLog } from './DiagnosticLogger';

import {
  saveToFile as saveFollowsToFile,
  publishToRelays as publishFollowsToRelays,
  getFollowItems,
  FollowStorageAdapter,
  type FollowItem,
} from '../lists/follows';

import {
  saveBookmarksToFile,
  publishBookmarksToRelays,
  BookmarkStorageAdapter,
  applyRelayFetchResult as applyBookmarkRelayResult,
  getBookmarkFolderService,
  readBrowserBookmarks,
  type BookmarkItem,
} from '../lists/bookmarks';
import { isBookmarksEnabled } from '../addons/bookmarks/index';
import { isTribesEnabled } from '../addons/tribes/index';
import { isDataSaverEnabled } from './DataSaverService';

import {
  saveToFile as saveMutesToFile,
  publishToRelays as publishMutesToRelays,
  getMuteItems,
  MuteStorageAdapter,
} from '../lists/mutes';

import {
  saveToFile as saveTribesToFile,
  publishToRelays as publishTribesToRelays,
  getMembers,
  getFolders,
  TribeStorageAdapter,
  applyRelayFetchResult as applyTribeRelayResult,
  type TribeMember,
} from '../lists/tribes';

type ListType = 'follows' | 'bookmarks' | 'mutes' | 'tribes';

/** One write relay's answer to a list's first-publish check. */
interface FirstPublishRelayAnswer {
  relay: string;
  timedOut: boolean;
  hasKind3: boolean;
}

export class AutoSyncService {
  private static instance: AutoSyncService;

  private eventBus: TypedEventBus;
  private authService: AuthService;
  private connectivityService: ConnectivityService;
  private systemLogger: SystemLogger;
  // UserProfileService removed — no longer needed for Easy Mode (no modal)

  // Adapters for each list type
  private followAdapter: FollowStorageAdapter;
  private bookmarkAdapter: BookmarkStorageAdapter;
  private muteAdapter: MuteStorageAdapter;
  private tribeAdapter: TribeStorageAdapter;

  // Debounce timers for relay sync
  private relaySyncTimers: Map<ListType, ReturnType<typeof setTimeout>> =
    new Map();
  private readonly RELAY_SYNC_DELAY = 2500; // 2.5 seconds

  // Periodic sync interval (5 minutes)
  private periodicSyncInterval: ReturnType<typeof setInterval> | null = null;
  // Data Saver trades sync cadence — read live: a flip (switch or tier
  // crossing) restarts a running periodic sync to the reload value.
  private get periodicSyncIntervalMs(): number {
    return isDataSaverEnabled() ? 15 * 60 * 1000 : 5 * 60 * 1000;
  }

  // Startup sync delay (10 seconds after login)
  private startupSyncTimeout: ReturnType<typeof setTimeout> | null = null;
  private readonly STARTUP_SYNC_DELAY = 10 * 1000; // 10 seconds

  // Flag to prevent sync loops
  private isSyncing: Set<ListType> = new Set();

  // Set while a relay state is being applied (applyOverwrite → setBrowserItems
  // fires the list's update event SYNCHRONOUSLY while isSyncing is held). The
  // BLOCKED branch in handleListChange must not treat those emissions as user
  // changes — they are the loop-safety case, not a divergence risk.
  private relayApplyState: Set<ListType> = new Set();

  // A push whose debounce timer fired while a sync held the list is re-armed
  // (bounded) instead of being silently dropped — see scheduleRelaySync.
  private readonly MAX_PUSH_REARMS = 10;
  private pushRearmAttempts: Map<ListType, number> = new Map();

  // Focus UI (v2) pause — see pauseForFocusUi.
  private focusUiPaused = false;

  // Bumped on every focus change. The transport aborts in-flight one-shot
  // fetches then and settles them with whatever arrived, so an empty answer
  // that spans a bump proves nothing (see publishListIfAbsent).
  private focusEpoch = 0;

  // First publish of a list (publishListIfAbsent): one REQ per write relay,
  // repeated at most this often when a focus change interrupts the absence
  // check.
  private readonly FIRST_PUBLISH_RELAY_TIMEOUT_MS = 10_000;
  private readonly FIRST_PUBLISH_MAX_ROUNDS = 3;
  // At most this many single-relay checks at once, whatever the relay list
  // size: the load guard's shared `fetchCore` cap (DevLoadExpectations) has
  // to keep room for the open surface's own fetches.
  private readonly FIRST_PUBLISH_CONCURRENCY = 4;

  /** The relay kinds that count as "the relays hold this list": the list's
   * own kind, plus kind 5 for the folder-based lists — deletion events
   * without a list event still mean the account HAS relay-side history, so
   * they block the first publish just the same (conservative: never
   * republish over an unknown deletion state). */
  private readonly FIRST_PUBLISH_KINDS: Readonly<
    Record<ListType, readonly number[]>
  > = Object.freeze({
    follows: [3],
    mutes: [10000],
    tribes: [30000, 5],
    bookmarks: [30003, 5],
  });

  private constructor() {
    this.eventBus = TypedEventBus.getInstance();
    this.authService = AuthService.getInstance();
    // Data Saver flip: restart a running periodic sync so the live cadence
    // matches a reload at the new state (start() re-checks its own guards).
    this.eventBus.on('data-saver:changed', () => {
      if (!this.periodicSyncInterval) return;
      this.stopPeriodicSync();
      this.startPeriodicSync();
    });
    this.connectivityService = ConnectivityService.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    // UserProfileService no longer needed (no modal in Easy Mode)

    // Initialize adapters
    this.followAdapter = new FollowStorageAdapter();
    this.bookmarkAdapter = new BookmarkStorageAdapter();
    this.muteAdapter = new MuteStorageAdapter();
    this.tribeAdapter = new TribeStorageAdapter();

    this.setupEventListeners();
    this.systemLogger.info('ListAutoSync', 'initialized');

    // Direct check: if user already logged in and easy mode, start immediately
    if (this.authService.getCurrentUser() && isEasyMode()) {
      this.systemLogger.info(
        'ListAutoSync',
        'User already logged in, starting sync'
      );
      this.scheduleStartupSync();
    }
  }

  public static getInstance(): AutoSyncService {
    if (!AutoSyncService.instance) {
      AutoSyncService.instance = new AutoSyncService();
    }
    return AutoSyncService.instance;
  }

  /**
   * Focus UI (v2) pause: the v1 list auto-sync BACKGROUND FETCH machinery
   * (startup fetch, 5-minute poller, back-online catch-up) is v1 machinery —
   * a v2 user carries only the diode trio (notifications/DMs/bookmarks), not
   * the background follows/mutes/tribes traffic. The EVENT-DRIVEN PUSH is
   * deliberately NOT paused: user-initiated list changes must always reach
   * the relays (they belong to the profile, 2026-12-06 first-publish lesson).
   * Idempotent; the switch bridge (PostLoginService.syncBackgroundFetchGate)
   * resumes it on v2→v1. Explicit "Sync to Relays"/"Save to File" actions in
   * the list objects still work (user-triggered, not background).
   */
  public pauseForFocusUi(): void {
    this.focusUiPaused = true;
    this.clearAllTimers();
    this.stopPeriodicSync();
    this.cancelStartupSync();
  }

  /**
   * Setup event listeners for list updates
   */
  private setupEventListeners(): void {
    this.eventBus.on('focus:domain-focused', () => {
      this.focusEpoch++;
    });

    // Listen to list update events
    this.eventBus.on('follow:updated', () => {
      this.systemLogger.info('ListAutoSync', 'follow:updated triggered');
      void this.handleListChange('follows');
    });

    this.eventBus.on('bookmark:updated', () => {
      this.systemLogger.info('ListAutoSync', 'bookmark:updated triggered');
      void this.handleListChange('bookmarks');
    });

    this.eventBus.on('bookmark:order-changed', () => {
      this.systemLogger.info(
        'ListAutoSync',
        'bookmark:order-changed triggered'
      );
      void this.handleListChange('bookmarks');
    });

    this.eventBus.on('mute:updated', () => {
      this.systemLogger.info('ListAutoSync', 'mute:updated triggered');
      void this.handleListChange('mutes');
    });

    this.eventBus.on('mute:thread:updated', () => {
      this.systemLogger.info('ListAutoSync', 'mute:thread:updated triggered');
      void this.handleListChange('mutes');
    });

    this.eventBus.on('tribe:updated', () => {
      this.systemLogger.info('ListAutoSync', 'tribe:updated triggered');
      void this.handleListChange('tribes');
    });

    // Reset on logout
    this.eventBus.on('user:logout', () => {
      this.clearAllTimers();
      this.stopPeriodicSync();
      this.cancelStartupSync();
    });

    // Start sync on login
    this.eventBus.on('user:login', () => {
      this.clearAllTimers();
      if (isEasyMode()) {
        this.scheduleStartupSync();
      }
    });

    // Listen for mode changes
    this.eventBus.on('list-sync-mode:changed', ({ mode }: { mode: string }) => {
      if (mode === 'easy') {
        this.scheduleStartupSync();
      } else {
        this.stopPeriodicSync();
        this.cancelStartupSync();
      }
    });

    // Listen for connectivity changes
    this.eventBus.on(
      'connectivity:status',
      ({ online }: { online: boolean }) => {
        if (online) {
          this.handleBackOnline();
        } else {
          this.handleWentOffline();
        }
      }
    );

    // Start sync if already logged in and in Easy Mode
    // Use delayed check because user:login may have fired before this service initialized
    setTimeout(() => {
      if (
        this.authService.getCurrentUser() &&
        isEasyMode() &&
        !this.authService.isBunkerAuth() &&
        !this.startupSyncTimeout &&
        !this.periodicSyncInterval
      ) {
        this.systemLogger.info(
          'ListAutoSync',
          'Delayed init: user is logged in, scheduling startup sync'
        );
        this.scheduleStartupSync();
      }
    }, 2000);
  }

  /**
   * Schedule startup sync (10 seconds after login)
   */
  private scheduleStartupSync(): void {
    if (this.focusUiPaused) return;
    if (this.authService.isBunkerAuth()) return;
    this.cancelStartupSync();
    this.systemLogger.info(
      'ListAutoSync',
      'Startup sync scheduled in 10 seconds'
    );

    this.startupSyncTimeout = setTimeout(async () => {
      this.systemLogger.info('ListAutoSync', 'Running startup sync');
      await this.syncFromRelaysAll();
      this.startPeriodicSync();

      // ProfileMounts sync.
      try {
        const { ProfileMountsOrchestrator } = await import(
          './orchestration/ProfileMountsOrchestrator'
        );
        await ProfileMountsOrchestrator.getInstance().syncFromRelays();
      } catch {
        // ProfileMounts sync failed silently
      }
    }, this.STARTUP_SYNC_DELAY);
  }

  /**
   * Cancel scheduled startup sync
   */
  private cancelStartupSync(): void {
    if (this.startupSyncTimeout) {
      clearTimeout(this.startupSyncTimeout);
      this.startupSyncTimeout = null;
    }
  }

  /**
   * Handle went offline
   */
  private handleWentOffline(): void {
    this.stopPeriodicSync();
    this.systemLogger.info(
      'ListAutoSync',
      'Offline detected - periodic relay sync paused'
    );
  }

  /**
   * Handle back online
   */
  private handleBackOnline(): void {
    if (this.focusUiPaused) return;
    if (isEasyMode() && this.authService.getCurrentUser()) {
      this.startPeriodicSync();
      this.systemLogger.info(
        'ListAutoSync',
        'Back online - resuming periodic sync and catching up'
      );
      void this.syncFromRelaysAll();
    }
  }

  /**
   * Handle list change event
   * Only acts if Easy Mode is enabled
   */
  private async handleListChange(listType: ListType): Promise<void> {
    // Focus UI (v2): the event-driven PUSH stays ACTIVE. A list change is a
    // consequence of a user action, and the user's lists belong to their
    // profile — they must ALWAYS reach the relays (follows, mutes, tribes,
    // bookmarks alike). Only the background FETCH machinery (startup sync,
    // periodic poller, back-online catch-up) stays paused via focusUiPaused.
    // apply-emitted events (relay → local apply) are loop-safe: the running
    // sync holds isSyncing for the list, so the re-entry is blocked below.
    if (!isEasyMode()) return;
    if (!this.authService.getCurrentUser()) return;
    // Skip sync for disabled addons (data stays in localStorage, just no sync)
    if (listType === 'bookmarks' && !isBookmarksEnabled()) return;
    if (listType === 'tribes' && !isTribesEnabled()) return;
    if (this.isSyncing.has(listType)) {
      // Apply-emitted event (relay → local apply fires the update event
      // synchronously during applyOverwrite): loop safety — leave it alone.
      if (this.relayApplyState.has(listType)) {
        diagLog(
          'lists',
          `handleListChange(${listType}): BLOCKED by isSyncing (apply-emitted, ignored)`,
          {
            currentlySyncing: [...this.isSyncing],
          }
        );
        return;
      }
      // A genuine change landed during an in-flight sync (on-open pull, a
      // running push). Silently dropping it was THE divergence killer: with
      // no fresh timestamp the running sync's compare reads the relay as
      // "newer" and applyOverwrite (hard replace) destroys the change, and
      // no push is scheduled either — the change exists only locally, until
      // the next pull wipes it. Stamp the change NOW and schedule the
      // full-state push for when the sync releases the list (one eventual
      // push carries every earlier drop).
      setListLastModified(listType as StorageListType);
      diagLog(
        'lists',
        `handleListChange(${listType}): BLOCKED by isSyncing — timestamp set, push rescheduled`,
        {
          currentlySyncing: [...this.isSyncing],
        }
      );
      this.scheduleRelaySync(listType);
      return;
    }
    diagLog('lists', `handleListChange(${listType}): proceeding`, {
      isSyncingSet: [...this.isSyncing],
    });

    try {
      this.isSyncing.add(listType);

      // 0. Update local timestamp
      setListLastModified(listType as StorageListType);

      // 1. Save to file immediately (Desktop only - Web/Phone has no file system)
      const _p = PlatformService.getInstance();
      if (_p.isDesktop) {
        await this.saveToFile(listType);
      }

      // 2. Sync to relays
      // For mutes: sync immediately (no debounce) to prevent unmute bug
      if (listType === 'mutes') {
        await this.syncToRelays(listType);
      } else {
        this.scheduleRelaySync(listType);
      }
    } finally {
      this.isSyncing.delete(listType);
    }
  }

  /**
   * Save list to local file immediately
   */
  private async saveToFile(listType: ListType): Promise<void> {
    try {
      switch (listType) {
        case 'follows':
          await saveFollowsToFile();
          break;
        case 'bookmarks':
          await saveBookmarksToFile();
          break;
        case 'mutes':
          await saveMutesToFile();
          break;
        case 'tribes':
          await saveTribesToFile();
          break;
      }
      this.systemLogger.info('ListAutoSync', `${listType}: saved to file`);
    } catch (error) {
      this.systemLogger.error(
        'ListAutoSync',
        `${String(listType)}: save to file failed: ${String(error)}`
      );
    }
  }

  /**
   * Schedule relay sync with debouncing
   */
  private scheduleRelaySync(listType: ListType): void {
    diagLog('lists', `scheduleRelaySync(${listType}): scheduling`, {
      delayMs: this.RELAY_SYNC_DELAY,
    });
    const existingTimer = this.relaySyncTimers.get(listType);
    if (existingTimer) {
      diagLog(
        'lists',
        `scheduleRelaySync(${listType}): clearing existing timer`
      );
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(async () => {
      this.relaySyncTimers.delete(listType);
      if (this.isSyncing.has(listType)) {
        // Don't push while a sync is running — but RE-ARM instead of
        // dropping: a dropped push never carries its change (full-state
        // pushes make any later push self-heal earlier drops, but only if
        // one eventually fires). isSyncing is always released in the
        // sync's finally, so the re-arm wins; the bound just caps the
        // chain if a sync somehow never ends.
        const attempts = (this.pushRearmAttempts.get(listType) ?? 0) + 1;
        if (attempts > this.MAX_PUSH_REARMS) {
          this.pushRearmAttempts.delete(listType);
          diagLog(
            'lists',
            `scheduleRelaySync(${listType}): gave up after ${this.MAX_PUSH_REARMS} re-arms (in-flight sync never released)`
          );
          return;
        }
        this.pushRearmAttempts.set(listType, attempts);
        diagLog(
          'lists',
          `scheduleRelaySync(${listType}): in-flight sync — re-arm ${attempts}/${this.MAX_PUSH_REARMS}`
        );
        this.scheduleRelaySync(listType);
        return;
      }
      this.pushRearmAttempts.delete(listType);
      await this.syncToRelays(listType);
    }, this.RELAY_SYNC_DELAY);

    this.relaySyncTimers.set(listType, timer);
  }

  /**
   * Sync list to relays
   */
  private async syncToRelays(listType: ListType): Promise<void> {
    if (!this.authService.getCurrentUser()) return;

    if (!this.connectivityService.isOnline()) {
      this.systemLogger.info(
        'ListAutoSync',
        `${listType}: relay sync skipped (offline)`
      );
      return;
    }

    this.systemLogger.info(
      'ListAutoSync',
      'Lists in Easy Mode. AutoSync triggered to relays.'
    );

    try {
      diagLog('lists', `syncToRelays(${listType}): BEFORE publish`);
      switch (listType) {
        case 'follows':
          await publishFollowsToRelays();
          break;
        case 'bookmarks':
          await publishBookmarksToRelays('autosync-push');
          break;
        case 'mutes':
          await publishMutesToRelays();
          break;
        case 'tribes':
          await publishTribesToRelays();
          break;
      }
      diagLog('lists', `syncToRelays(${listType}): AFTER publish — success`);
      this.systemLogger.info('ListAutoSync', `${listType}: synced to relays`);
    } catch (error) {
      this.systemLogger.error(
        'ListAutoSync',
        `${String(listType)}: relay sync failed: ${String(error)}`
      );
    }
  }

  /**
   * Clear all pending timers
   */
  private clearAllTimers(): void {
    for (const timer of this.relaySyncTimers.values()) {
      clearTimeout(timer);
    }
    this.relaySyncTimers.clear();
    this.pushRearmAttempts.clear();
  }

  /**
   * Start periodic sync from relays (every 5 minutes)
   */
  private startPeriodicSync(): void {
    if (this.focusUiPaused) return;
    if (!isEasyMode()) return;
    if (this.periodicSyncInterval) return; // Already running

    this.systemLogger.info(
      'ListAutoSync',
      'Starting periodic sync (every 5 minutes)'
    );

    this.periodicSyncInterval = setInterval(() => {
      void this.syncFromRelaysAll();
    }, this.periodicSyncIntervalMs);
  }

  /**
   * Stop periodic sync
   */
  private stopPeriodicSync(): void {
    if (this.periodicSyncInterval) {
      clearInterval(this.periodicSyncInterval);
      this.periodicSyncInterval = null;
      this.systemLogger.info('ListAutoSync', 'Periodic sync stopped');
    }
  }

  /**
   * Trigger sync for a single list after addon activation.
   * Runs with a 10-second delay (like startup sync) to avoid hammering relays.
   */
  public scheduleSyncForList(listType: ListType): void {
    if (this.focusUiPaused) return;
    if (!isEasyMode()) return;
    if (!this.authService.getCurrentUser()) return;

    this.systemLogger.info(
      'ListAutoSync',
      `${listType}: addon activated, scheduling sync in 10s`
    );
    setTimeout(() => {
      void this.syncFromRelays(listType);
    }, 10000);
  }

  /**
   * On-demand pull for the v2 list surfaces: opening a list surface IS its
   * sync trigger — an explicit user action running
   * the SAME Easy-Mode path as the periodic sync (timestamp semantics:
   * relay newer → apply, local newer/equal → push; isSyncing dedup,
   * offline skip, empty-relay safety and the applyOverwrite sanity-check
   * all apply unchanged). Manual Mode is a no-op — sync stays
   * button-driven there (docs/features/lists.md). Deliberately NO
   * focusUiPaused check: this IS the v2 path, not background machinery.
   */
  public syncListOnOpen(listType: ListType): void {
    if (!isEasyMode()) return;
    if (!this.authService.getCurrentUser()) return;
    void this.syncFromRelays(listType);
  }

  /**
   * First publish of a list (v2, Easy Mode) — one-shot per session
   * (focus side tasks in shell/domainShutdown.ts).
   *
   * The Focus UI has no event-driven list push (pauseForFocusUi) and the
   * on-open sync never pushes onto an EMPTY relay answer (empty-relay safety
   * — a failed fetch looks exactly like an empty relay). Result for a fresh
   * account: list items applied locally (onboarding follow packs, automatic
   * mutes from DM spam / sus classification, bookmarks and tribes) never
   * reached the relays — the list stays invisible to every other client.
   *
   * The local list is published only when the absence of the list's event
   * kind is PROVEN: every write relay is asked on its own (a few at a time),
   * at least one must answer empty (a relay that does not answer — offline,
   * auth-gated — proves nothing and must not block) and none may hold the
   * list — an existing list is never replaced. A focus change aborts
   * in-flight fetches and settles them with whatever arrived, so an empty
   * answer spanning a focus change proves nothing either: the check simply
   * repeats (bounded).
   *
   * The published list is then marked as the account's current state (the
   * same mark the event-driven push leaves, see handleListChange). Without
   * it the just-published event would count as "newer" than the local list
   * at the next on-open sync, which then removes every item added since.
   */
  public async publishListIfAbsent(listType: ListType): Promise<void> {
    if (!isEasyMode()) return;
    const user = this.authService.getCurrentUser();
    if (!user) return;
    // Remote-signer session (NIP-46): never request a signature unprompted.
    if (this.authService.isBunkerAuth()) return;
    if (!this.connectivityService.isOnline()) return;
    if (!this.hasPublishableLocalContent(listType)) return;
    const writeRelays = getWriteRelays();
    if (writeRelays.length === 0) return;

    const transport = getTransport();
    const filter: NDKFilter = {
      authors: [user.pubkey],
      kinds: [...this.FIRST_PUBLISH_KINDS[listType]],
      limit: 1,
    };
    const askRelay = async (
      relay: string
    ): Promise<FirstPublishRelayAnswer> => {
      const { events, timedOut } = await transport.fetchWithMeta(
        [relay],
        [filter],
        this.FIRST_PUBLISH_RELAY_TIMEOUT_MS,
        true,
        `${listType}-first-publish`
      );
      return { relay, timedOut, hasKind3: events.length > 0 };
    };

    for (let round = 0; round < this.FIRST_PUBLISH_MAX_ROUNDS; round++) {
      const focusEpoch = this.focusEpoch;
      const answers: FirstPublishRelayAnswer[] = [];
      let interrupted = false;
      for (
        let from = 0;
        from < writeRelays.length;
        from += this.FIRST_PUBLISH_CONCURRENCY
      ) {
        const batch = writeRelays.slice(
          from,
          from + this.FIRST_PUBLISH_CONCURRENCY
        );
        answers.push(...(await Promise.all(batch.map(askRelay))));
        // One relay holding the list settles the question for all.
        if (answers.some(answer => answer.hasKind3)) break;
        // The rest of this round would only be asked after the interruption
        // — the round is discarded anyway, stop early.
        if (this.focusEpoch !== focusEpoch) {
          interrupted = true;
          break;
        }
      }
      const answering = answers.filter(answer => !answer.timedOut);
      diagLog('lists', `publishListIfAbsent(${listType}): absence check`, {
        round,
        writeRelays: writeRelays.length,
        asked: answers.length,
        answered: answering.length,
        withKind3: answers.filter(answer => answer.hasKind3).map(a => a.relay),
      });

      if (answers.some(answer => answer.hasKind3)) return;
      if (interrupted) continue;
      if (answering.length === 0) return;

      diagLog('lists', `publishListIfAbsent(${listType}): first publish`);
      await this.syncToRelays(listType);
      setListLastModified(listType as StorageListType);
      return;
    }
    diagLog(
      'lists',
      `publishListIfAbsent(${listType}): no uninterrupted absence check this session`
    );
  }

  /**
   * Whether the local list holds anything worth a first publish. The exact
   * meaning per list: follows need at least one PUBLIC follow (a kind:3
   * carries only those), mutes any mute at all (private ones travel
   * encrypted in the kind:10000 content), tribes and bookmarks any member /
   * bookmark / folder — an empty root set is not worth an event.
   */
  private hasPublishableLocalContent(listType: ListType): boolean {
    switch (listType) {
      case 'follows':
        return getFollowItems().some(item => !item.isPrivate);
      case 'mutes':
        return getMuteItems().length > 0;
      case 'tribes':
        return getMembers().length > 0 || getFolders().length > 0;
      case 'bookmarks':
        return (
          readBrowserBookmarks().length > 0 ||
          getBookmarkFolderService().getFolders().length > 0
        );
    }
  }

  /**
   * Sync all lists from relays
   */
  private async syncFromRelaysAll(): Promise<void> {
    if (!isEasyMode()) return;
    if (!this.authService.getCurrentUser()) return;

    if (!this.connectivityService.isOnline()) {
      this.systemLogger.info(
        'ListAutoSync',
        'Skipping periodic relay sync - offline'
      );
      return;
    }

    this.systemLogger.info(
      'ListAutoSync',
      'Lists in Easy Mode. AutoSync triggered from relays.'
    );
    diagLog('lists', 'syncFromRelaysAll(): starting sync for all list types');

    const listsToSync: ListType[] = ['follows', 'mutes'];
    if (isBookmarksEnabled()) listsToSync.push('bookmarks');
    if (isTribesEnabled()) listsToSync.push('tribes');

    for (const listType of listsToSync) {
      await this.syncFromRelays(listType);
    }
  }

  /**
   * Sync a single list from relays
   */
  private async syncFromRelays(listType: ListType): Promise<void> {
    if (!this.connectivityService.isOnline()) return;
    if (this.isSyncing.has(listType)) return;

    try {
      this.isSyncing.add(listType);
      this.systemLogger.info(
        'ListAutoSync',
        `${listType}: fetching from relays...`
      );

      const result = await this.fetchAndCompare(listType);
      if (!result) {
        diagLog(
          'lists',
          `syncFromRelays(${listType}): fetchAndCompare returned null — aborting`
        );
        this.systemLogger.warn(
          'ListAutoSync',
          `${listType}: fetch returned null`
        );
        return;
      }

      diagLog('lists', `syncFromRelays(${listType}): fetchAndCompare result`, {
        addedCount: result.diff.added.length,
        removedCount: result.diff.removed.length,
        movedCount: result.diff.moved?.length || 0,
        relayItemsCount: result.relayItems.length,
        relayContentWasEmpty: result.relayContentWasEmpty,
        requiresConfirmation: result.requiresConfirmation,
        hasCategoryAssignments: !!result.categoryAssignments,
        categories: result.categories,
      });
      diagLog('lists', `syncFromRelays(${listType}): diff.added`, {
        items: result.diff.added,
      });
      diagLog('lists', `syncFromRelays(${listType}): diff.removed`, {
        items: result.diff.removed,
      });
      if (result.diff.moved?.length) {
        diagLog('lists', `syncFromRelays(${listType}): diff.moved`, {
          items: result.diff.moved,
        });
      }

      this.systemLogger.info(
        'ListAutoSync',
        `${listType}: diff - added: ${result.diff.added.length}, removed: ${result.diff.removed.length}`
      );

      // Safety: relay returned empty but we have local items — skip
      if (result.relayContentWasEmpty && result.diff.removed.length > 0) {
        diagLog(
          'lists',
          `syncFromRelays(${listType}): relay empty safety — skipping`
        );
        this.systemLogger.warn(
          'ListAutoSync',
          `${listType}: relay returned empty, skipping`
        );
        return;
      }

      // No differences at all
      if (
        !result.requiresConfirmation &&
        result.diff.added.length === 0 &&
        result.diff.removed.length === 0 &&
        (result.diff.moved?.length || 0) === 0
      ) {
        diagLog('lists', `syncFromRelays(${listType}): no changes`);
        return;
      }

      // Timestamp-based sync: newest version wins
      const localTs = getListLastModified(listType as StorageListType);
      const relayTs = this.getRelayTimestamp(result);

      diagLog('lists', `syncFromRelays(${listType}): timestamp compare`, {
        localTs,
        relayTs,
        localISO: new Date(localTs * 1000).toISOString(),
        relayISO: new Date(relayTs * 1000).toISOString(),
      });

      if (relayTs > localTs) {
        // Relay is newer → apply relay version
        diagLog(
          'lists',
          `syncFromRelays(${listType}): relay is newer — applying`
        );
        this.systemLogger.info(
          'ListAutoSync',
          `${listType}: relay is newer, applying`
        );

        // RESURRECTION DETECTION (logging only, no behavior change) — see docs/features/lists.md "Folder-Resurrection"
        // Capture browser folder names BEFORE the destructive apply, then warn if relay introduces new ones
        let browserFoldersBefore: string[] = [];
        if (listType === 'tribes') {
          const { getFolders } = await import('../lists/tribes');
          browserFoldersBefore = getFolders().map(f => f.name);
        } else if (listType === 'bookmarks') {
          const { getBookmarkFolderService } = await import(
            '../lists/bookmarks'
          );
          browserFoldersBefore = getBookmarkFolderService()
            .getFolders()
            .map(f => f.name);
        }

        // SANITY-CHECK (Schritt 1.5, 2026-04-30 — see docs/features/lists.md "Mass-Deletion Incident"):
        // Refuse a silent applyOverwrite that would remove a folder for which we have NO kind:5
        // deletion proof in this fetch. Cause: NDK fetch-instability returned an incomplete folder
        // list, and applyOverwrite would have wiped them locally. With Schritt 1 in place, every
        // legitimate folder delete is accompanied by an eager kind:5 — its absence here means
        // the fetch is incomplete, not that the user deleted. Skip and let the next sync retry
        // with a (hopefully) complete fetch.
        if (
          listType === 'bookmarks' &&
          result.diff.removed.length > 0 &&
          result.categories &&
          result.deletedCoordinates
        ) {
          const relayFolderSet = new Set(result.categories);
          const removedFolders = browserFoldersBefore.filter(
            f => !relayFolderSet.has(f)
          );
          if (removedFolders.length > 0) {
            // Extract folder names from coordinate keys "30003:<pubkey>:<folderName>"
            const deletedFolderNames = new Set(
              Array.from(result.deletedCoordinates.keys()).map(c =>
                c.split(':').slice(2).join(':')
              )
            );
            const unmarkedRemovals = removedFolders.filter(
              f => !deletedFolderNames.has(f)
            );
            if (unmarkedRemovals.length > 0) {
              diagLog(
                'lists',
                `applyOverwrite(${listType}): refused — silent removal without deletion proof`,
                {
                  removedFolders,
                  unmarkedRemovals,
                  relayCategories: result.categories,
                  deletedCoordinates: Array.from(
                    result.deletedCoordinates.keys()
                  ),
                  relayTs,
                  localTs,
                }
              );
              this.systemLogger.warn(
                'ListAutoSync',
                `${listType}: refusing applyOverwrite — ${unmarkedRemovals.length} folder(s) would be silently removed without kind:5 evidence (likely incomplete fetch). Will retry on next sync.`
              );
              return;
            }
          }
        }

        // ms-race hardening: a change may have landed between the timestamp
        // compare above and here (BLOCKED changes stamp immediately, and the
        // folder capture below is the only yield in this window). If local is
        // now as new as the relay state, the overwrite would destroy those
        // local-only items — push instead (LWW: local newer or equal → push).
        const freshLocalTs = getListLastModified(listType as StorageListType);
        if (freshLocalTs >= relayTs) {
          diagLog(
            'lists',
            `syncFromRelays(${listType}): local changed during fetch — pushing instead of overwriting`,
            {
              localTs: freshLocalTs,
              relayTs,
            }
          );
          this.systemLogger.info(
            'ListAutoSync',
            `${listType}: local changed during fetch, pushing instead of overwriting`
          );
          await this.syncToRelays(listType);
          setListLastModified(listType as StorageListType);
          return;
        }

        // The apply mutates local storage, which fires the list's update
        // event synchronously — flag it so handleListChange's BLOCKED branch
        // treats the emission as loop-safety, not as a user change.
        this.relayApplyState.add(listType);
        try {
          this.applyOverwrite(
            listType,
            result.relayItems,
            result.relayContentWasEmpty
          );
          if (
            (listType === 'bookmarks' || listType === 'tribes') &&
            result.categoryAssignments
          ) {
            await this.applyFolderAssignments(listType, result);
          }
          if (listType === 'bookmarks' && result.categories) {
            const { applyRelayFolderOrder } = await import(
              '../lists/bookmarks'
            );
            applyRelayFolderOrder(result.categories);
          }
          setListLastModified(listType as StorageListType, relayTs);
        } finally {
          this.relayApplyState.delete(listType);
        }

        // Compare browser folder state AFTER apply — anything new = potential resurrection
        if (
          browserFoldersBefore.length > 0 &&
          (listType === 'tribes' || listType === 'bookmarks')
        ) {
          let browserFoldersAfter: string[] = [];
          if (listType === 'tribes') {
            const { getFolders } = await import('../lists/tribes');
            browserFoldersAfter = getFolders().map(f => f.name);
          } else {
            const { getBookmarkFolderService } = await import(
              '../lists/bookmarks'
            );
            browserFoldersAfter = getBookmarkFolderService()
              .getFolders()
              .map(f => f.name);
          }
          const beforeSet = new Set(browserFoldersBefore);
          const newlyAppearedFolders = browserFoldersAfter.filter(
            f => !beforeSet.has(f)
          );
          if (newlyAppearedFolders.length > 0) {
            console.debug(
              `[Lists] Possible folder resurrection in ${listType} — folders appeared after applyOverwrite that did not exist before`,
              {
                newlyAppearedFolders,
                browserFoldersBefore,
                browserFoldersAfter,
                relayTs,
                localTs,
              }
            );
            diagLog(
              'lists',
              `${listType} RESURRECTION CANDIDATE in applyOverwrite/applyFolderAssignments`,
              {
                newlyAppearedFolders,
                browserFoldersBefore,
                browserFoldersAfter,
                relayTs,
                localTs,
              }
            );
          }
        }
      } else {
        // Local is newer or equal → push local to relay
        diagLog(
          'lists',
          `syncFromRelays(${listType}): local is newer — pushing`
        );
        this.systemLogger.info(
          'ListAutoSync',
          `${listType}: local is newer, pushing to relay`
        );
        await this.syncToRelays(listType);
        // The push published created_at: now() — mark the local list with
        // the same moment, otherwise the NEXT sync reads the just-pushed
        // event as "newer" and wipes every item added locally since (the
        // Focus UI has no event-driven push, so local-only changes are
        // otherwise never timestamped).
        setListLastModified(listType as StorageListType);
      }
    } catch (error) {
      this.systemLogger.error(
        'ListAutoSync',
        `Periodic sync failed for ${String(listType)}: ${String(error)}`
      );
    } finally {
      this.isSyncing.delete(listType);
    }
  }

  /**
   * Fetch from relays and compare with browser items
   */
  private async fetchAndCompare(
    listType: ListType
  ): Promise<SyncResult | null> {
    try {
      switch (listType) {
        case 'follows': {
          const result = await this.followAdapter.syncFromRelays();
          diagLog('lists', 'fetchAndCompare(follows): raw adapter result', {
            diffAdded: result.diff.added.length,
            diffRemoved: result.diff.removed.length,
            relayItems: result.relayItems.length,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
          });
          return {
            diff: { added: result.diff.added, removed: result.diff.removed },
            relayItems: result.relayItems,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
            relayTimestamp: result.relayTimestamp,
            categoryAssignments: undefined,
            categories: undefined,
          };
        }

        case 'bookmarks': {
          const result = await this.bookmarkAdapter.syncFromRelays();
          diagLog('lists', 'fetchAndCompare(bookmarks): raw adapter result', {
            diffAdded: result.diff.added.length,
            diffRemoved: result.diff.removed.length,
            diffMoved: result.diff.moved?.length || 0,
            relayItems: result.relayItems.length,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
            snapshotDiffInfo: result.snapshotDiffInfo,
            categories: result.categories,
          });
          return {
            diff: {
              added: result.diff.added,
              removed: result.diff.removed,
              moved: result.diff.moved,
            },
            relayItems: result.relayItems,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
            relayTimestamp: result.relayTimestamp,
            snapshotDiffInfo: result.snapshotDiffInfo,
            categoryAssignments: result.categoryAssignments,
            categories: result.categories,
            ...(result.deletedCoordinates
              ? { deletedCoordinates: result.deletedCoordinates }
              : {}),
          };
        }

        case 'mutes': {
          const result = await this.muteAdapter.syncFromRelays();
          diagLog('lists', 'fetchAndCompare(mutes): raw adapter result', {
            diffAdded: result.diff.added.length,
            diffRemoved: result.diff.removed.length,
            relayItems: result.relayItems.length,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
          });
          return {
            diff: { added: result.diff.added, removed: result.diff.removed },
            relayItems: result.relayItems,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
            relayTimestamp: result.relayTimestamp,
            categoryAssignments: undefined,
            categories: undefined,
          };
        }

        case 'tribes': {
          const result = await this.tribeAdapter.syncFromRelays();
          diagLog('lists', 'fetchAndCompare(tribes): raw adapter result', {
            diffAdded: result.diff.added.length,
            diffRemoved: result.diff.removed.length,
            diffMoved: result.diff.moved?.length || 0,
            relayItems: result.relayItems.length,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
            categories: result.categories,
          });
          return {
            diff: {
              added: result.diff.added,
              removed: result.diff.removed,
              moved: result.diff.moved,
            },
            relayItems: result.relayItems,
            relayContentWasEmpty: result.relayContentWasEmpty,
            requiresConfirmation: result.requiresConfirmation,
            relayTimestamp: result.relayTimestamp,
            categoryAssignments: result.categoryAssignments,
            categories: result.categories,
          };
        }
      }
    } catch (error) {
      this.systemLogger.error(
        'ListAutoSync',
        `Failed to fetch ${String(listType)} from relays: ${String(error)}`
      );
      return null;
    }
  }

  /**
   * Apply merge strategy (keep browser + add new from relay)
   */
  /**
   * Apply overwrite strategy (replace browser with relay)
   */
  private applyOverwrite(
    listType: ListType,
    relayItems: unknown[],
    relayContentWasEmpty: boolean
  ): void {
    diagLog('lists', `applyOverwrite(${listType})`, {
      relayItemsCount: relayItems.length,
      relayContentWasEmpty,
    });
    switch (listType) {
      case 'follows':
        this.followAdapter.applySyncFromRelays(
          'overwrite',
          relayItems as FollowItem[],
          relayContentWasEmpty
        );
        break;
      case 'bookmarks':
        this.bookmarkAdapter.applySyncFromRelays(
          'overwrite',
          relayItems as BookmarkItem[]
        );
        break;
      case 'mutes':
        this.muteAdapter.applySyncFromRelays(
          'overwrite',
          relayItems as string[]
        );
        break;
      case 'tribes':
        this.tribeAdapter.applySyncFromRelays(
          'overwrite',
          relayItems as TribeMember[]
        );
        break;
    }
  }

  /**
   * Apply folder assignments for bookmarks/tribes
   */
  private async applyFolderAssignments(
    listType: ListType,
    result: SyncResult
  ): Promise<void> {
    diagLog('lists', `applyFolderAssignments(${listType})`, {
      relayItemsCount: result.relayItems.length,
      categories: result.categories,
      categoryAssignmentsSize: result.categoryAssignments?.size || 0,
    });
    if (listType === 'bookmarks' && result.categoryAssignments) {
      applyBookmarkRelayResult(
        result.relayItems as BookmarkItem[],
        result.categoryAssignments,
        result.categories
      );
    }

    if (listType === 'tribes' && result.categoryAssignments) {
      applyTribeRelayResult(
        result.relayItems as TribeMember[],
        result.categoryAssignments,
        result.categories
      );
    }
  }

  /**
   * Get the newest timestamp from relay items (max addedAt) or from SyncResult.relayTimestamp
   */
  private getRelayTimestamp(result: SyncResult): number {
    // Use explicit relayTimestamp if available (set by adapters from event.created_at)
    if (result.relayTimestamp && result.relayTimestamp > 0)
      return result.relayTimestamp;
    // Fallback: extract from items
    let max = 0;
    for (const item of result.relayItems) {
      const obj = item as Record<string, unknown>;
      const addedAt = typeof obj.addedAt === 'number' ? obj.addedAt : 0;
      if (addedAt > max) max = addedAt;
    }
    return max;
  }
}

// Internal type for sync results
interface SyncResult {
  diff: { added: unknown[]; removed: unknown[]; moved?: unknown[] };
  relayItems: unknown[];
  relayContentWasEmpty: boolean;
  relayTimestamp?: number;
  requiresConfirmation: boolean;
  snapshotDiffInfo?: {
    isOrderOnly: boolean;
    hasFolderSetDiff: boolean;
    details: string[];
  };
  categoryAssignments: Map<string, string> | undefined;
  categories: string[] | undefined;
  /** Bookmarks-only: kind:5 deletion coordinates from this fetch, used by the
   *  applyOverwrite sanity-check to detect incomplete fetches. */
  deletedCoordinates?: Map<string, number>;
}
