/**
 * PostLoginService
 *
 * Orchestrates all post-login initialization:
 * - Navigation decision (setup wizard vs timeline)
 * - Account switch detection + cache clearing
 * - Parallel startup of background services
 */

import { Router } from './Router';
import { TypedEventBus } from '../core/TypedEventBus';

export class PostLoginService {
  private static instance: PostLoginService;

  private router = Router.getInstance();
  /**
   * Event-bus subscription for the runtime v2↔v1 interface switch. The
   * v2 background gates (article polling, mention-profile preload) are
   * evaluated at login — a mid-session switch must re-apply them in BOTH
   * directions, otherwise v1 keeps polling under v2 (wasted relay load)
   * or classic mode misses its services after switching back. Registered
   * once (idempotent), survives account switches.
   */
  private focusUiToggleSubscriptionId: string | null = null;

  /**
   * Pubkey of the account that handleLogin is currently running for (or has
   * completed for). Set synchronously before any await so concurrent calls
   * for the same pubkey are blocked immediately. Cleared by resetLoginState()
   * on logout so a fresh login for the same account works.
   */
  private loggedInPubkey: string | null = null;

  private constructor() {}

  public static getInstance(): PostLoginService {
    if (!PostLoginService.instance) {
      PostLoginService.instance = new PostLoginService();
    }
    return PostLoginService.instance;
  }

  public async handleLogin(data: {
    npub: string;
    pubkey: string;
  }): Promise<void> {
    // Idempotency: block concurrent or sequential duplicate calls for the same
    // pubkey. Two callers fire on session restore — the user:login event
    // listener (App.ts:425) and the explicit boot-path fallback (App.ts:189,
    // needed when auth initialization times out before user:login emits).
    // Both call handleLogin within the same tick; without this guard every
    // post-login service (DM, notifications, follow list) starts twice.
    if (this.loggedInPubkey === data.pubkey) return;
    this.loggedInPubkey = data.pubkey;

    try {
      // Logged-out CTA stash: when the user came in through a "logged out"
      // modal (e.g. on a public note/profile/article) and just authenticated,
      // jump to the action-specific destination (DM thread, etc.) via a full
      // reload so App.ts's boot path sees the fresh logged-in state.
      const redirect = sessionStorage.getItem('noornote_post_login_redirect');
      if (redirect) {
        sessionStorage.removeItem('noornote_post_login_redirect');
        window.location.href = redirect;
        return;
      }

      const currentPath = this.router.getCurrentPath();
      const lastURL = this.router.getLastURL();

      // Navigate to home/setup only if user just manually logged in
      if (currentPath === '/login' && (!lastURL || lastURL === '/login')) {
        const { PerAccountLocalStorage, StorageKeys } = await import(
          './PerAccountLocalStorage'
        );
        const storage = PerAccountLocalStorage.getInstance();
        const needsSetup = storage.getForPubkey<boolean>(
          StorageKeys.NEEDS_PROFILE_SETUP,
          data.pubkey,
          false
        );

        this.router.navigate(needsSetup ? '/setup' : '/');
      }

      // Detect account switch and clear stale caches
      const lastLoggedInPubkey = localStorage.getItem(
        'noornote_last_logged_in_pubkey'
      );
      if (lastLoggedInPubkey && lastLoggedInPubkey !== data.pubkey) {
        // Stale per-account IndexedDB-Verbindungen (NoorDB-Registry) schließen,
        // bevor irgendein Service des neuen Accounts eigene öffnet.
        const { closeAllPerAccountDatabases } = await import(
          './persistence/NoorDB'
        );
        closeAllPerAccountDatabases();

        const { CacheManager } = await import('./CacheManager');
        CacheManager.getInstance().clearUserSpecificCaches();
      }
      localStorage.setItem('noornote_last_logged_in_pubkey', data.pubkey);

      // Start the ONE thing that is neither machinery nor relay traffic:
      // the local profile LRU warm-up (pure IndexedDB read) so the first
      // focused renders show names/pictures instead of @npub fallbacks.
      // Focus-scoped machinery (2026-11-30): everything else — live subs,
      // relay fetches, addon runtimes — starts when a circle is ENTERED
      // (shell/domainShutdown.ts applyFocusMachinery). The SV is silent.
      await Promise.all([
        this.startService('profile store warm-up', async () => {
          const { UserProfileService } = await import('./UserProfileService');
          await UserProfileService.getInstance().warmFromStore();
        }),
      ]);

      // Initialize AutoSyncService for Easy Mode list syncing
      const { AutoSyncService } = await import('./AutoSyncService');
      const autoSync = AutoSyncService.getInstance();
      // Focus UI (v2): the v1 list auto-sync background FETCH machinery
      // (startup fetch, 5-min poller, back-online catch-up) is silenced —
      // a v2 user carries only the diode trio. The EVENT-DRIVEN PUSH stays
      // active: user list changes must always reach the relays (they belong
      // to the profile). Idempotent.
      autoSync.pauseForFocusUi();

      // Central one-shot self-heals (silent, every platform): consumed at
      // every login / session restore, so bug-tainted caches heal on the
      // next app start without any user action. Failed steps retry on the
      // next boot; the routine stays reusable for future heal steps.
      const { SelfHealService } = await import('./SelfHealService');
      await SelfHealService.getInstance().runPendingHeals();

      // Sus-spam registry pull at LOGIN too (user decision 2026-12-06):
      // the whitelist ("Not spam") must be known BEFORE any surface
      // classifies an author. The diode trio (notifications/messages/
      // bookmarks) is active from boot in EVERY view while its focus
      // objects are visible in the SV (Inventory Principle) — replies and
      // DMs are classified at any moment, long before the social-focus
      // side task (domainShutdown.ts) would have pulled the registry; that
      // window let a fresh session re-flag a whitelisted author.
      // Visibility-gated (user decision 2026-12-06): BOTH notifications
      // AND messages hidden in the SV → nothing classifies → the pull
      // stays silent (RAM principle). The sanctioned seam
      // (isFocusDomainHidden) keeps the shell import out; a later unhide
      // is covered by the social-focus side task / next login.
      // Fire-and-forget (does not block the login); the social-focus side
      // task stays as the refresh on later visits.
      const { isFocusDomainHidden } = await import('../helpers/focusUiSetting');
      if (
        !isFocusDomainHidden('notifications') ||
        !isFocusDomainHidden('messages')
      ) {
        void this.startService('sus-spam registry sync', async () => {
          const { SusSpamService } = await import('./SusSpamService');
          await SusSpamService.getInstance().syncFromRelays();
        });
      }

      // Petname / soft-mute / sus-spam / bookmark-read-state relay syncs
      // moved into the focus closure (shell/domainShutdown.ts
      // FOCUS_SIDE_TASKS) — the SV fires no relay fetches at all.

      // Runtime interface switch (instant, no reload): keep the v1-only
      // background fetches in sync with the active interface.
      if (!this.focusUiToggleSubscriptionId) {
        this.focusUiToggleSubscriptionId = TypedEventBus.getInstance().on(
          'settings:focus-ui-changed',
          () => this.syncBackgroundFetchGate()
        );
      }
    } catch (error) {
      // Reset so a retry (e.g. manual re-login) is not blocked by the guard.
      this.loggedInPubkey = null;
      throw error;
    }
  }

  /**
   * Clear the idempotency guard so a fresh login for the same account works
   * after logout. Called from the user:logout handler in App.ts.
   */
  public resetLoginState(): void {
    this.loggedInPubkey = null;
  }

  /**
   * Wraps a service startup function with error handling.
   * Prevents individual service failures from blocking other startups.
   */
  private async startService(
    name: string,
    fn: () => Promise<void>
  ): Promise<void> {
    try {
      await fn();
    } catch (error) {
      console.error(`[PostLoginService] Failed to start ${name}:`, error);
    }
  }

  /**
   * Keep the v1-only background fetches OFF under the always-on Focus
   * UI: article-notification polling and the list auto-sync stay silent
   * (objects fetch on open). Every step is idempotent
   * (ArticleNotificationService.isPollingStarted, AutoSyncService's
   * pause flag), so this is safe to call at login and on every
   * focus-ui-changed event.
   */
  private syncBackgroundFetchGate(): void {
    void import('./ArticleNotificationService').then(
      ({ ArticleNotificationService }) => {
        ArticleNotificationService.getInstance().stopPolling();
      }
    );
    void import('./AutoSyncService').then(({ AutoSyncService }) => {
      AutoSyncService.getInstance().pauseForFocusUi();
    });
  }
}
