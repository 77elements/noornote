/**
 * Main Application Class
 * Coordinates all application modules and manages the application lifecycle.
 * GLUE ONLY -- no business logic. All logic lives in services.
 */

import { Router } from './services/Router';
import { resolveIntendedUrl } from './helpers/resolveIntendedUrl';
import { KeyboardShortcutManager } from './services/KeyboardShortcutManager';
import { NavigationDispatcher } from './services/NavigationDispatcher';
import { AppState } from './services/AppState';
import { AuthService } from './services/AuthService';
import { SystemLogger } from './services/SystemLogger';
import { TypedEventBus } from './core/TypedEventBus';
import { KeySignerClient } from './services/KeySignerClient';
import { ModalService } from './services/ModalService';
import { PlatformService } from './services/PlatformService';
import { ConnectivityService } from './services/ConnectivityService';
import { OfflineOverlay } from './components/system/OfflineOverlay';
import { CollapsibleManager } from './components/ui/note-features/CollapsibleManager';
import { TextSelectionToolbar } from './components/ui/TextSelectionToolbar';
import { RelayConsentModal } from './components/relays/RelayConsentModal';
import { RelayRedundancyModal } from './components/relays/RelayRedundancyModal';
import {
  initRelayRedundancy,
  isRelayRedundancyEnabled,
} from './services/relayRedundancy';
import { RelayConfig } from './services/RelayConfig';
import { FontSizeService } from './services/FontSizeService';
import { ThemeService } from './services/ThemeService';
import { MentionChipRegistry } from './helpers/MentionChipRegistry';
import {
  initDiagnosticLogger,
  destroyDiagnosticLogger,
} from './services/DiagnosticLogger';
import { ViewMountingService } from './services/ViewMountingService';
import { PostLoginService } from './services/PostLoginService';
import { closeAllPerAccountDatabases } from './services/persistence/NoorDB';
import { AddonLoader } from './addons/AddonLoader';
import { registerCoreAddons } from './addons/registerAddons';
import {
  applyFocusUi,
  registerLoadHudTrigger,
  isFocusUiActive,
} from './helpers/focusUiSetting';
import { ensurePersistentStorage } from './helpers/ensurePersistentStorage';
import { ModuleLoader } from './core/ModuleLoader';
import { registerCoreModules } from './core/registerModules';
import { decodeNip19 } from './services/NostrToolsAdapter';
import { hexToNpub } from './helpers/nip19';
import { _ } from './i18n';

/** Maps viewName to the AppState key that stores the route parameter */
const VIEW_PARAM_STATE_KEY: Record<string, string> = {
  'single-note': 'currentNoteId',
  profile: 'currentProfileNpub',
  'profile-booking': 'currentProfileNpub',
  article: 'currentArticleNaddr',
  'relay-browser': 'currentRelayUrl',
  'epub-reader': 'currentReaderUrl',
  'live-stream-detail': 'currentLiveStreamNaddr',
};

export class App {
  private appElement: HTMLElement | null = null;

  private router: Router;
  private appState: AppState;
  private authService: AuthService;
  private eventBus: TypedEventBus;
  private systemLogger: SystemLogger;
  private viewMountingService: ViewMountingService;
  private postLoginService: PostLoginService;

  constructor() {
    this.appElement = document.getElementById('app');
    if (!this.appElement) {
      throw new Error('App element not found');
    }

    this.router = Router.getInstance();
    this.appState = AppState.getInstance();
    this.authService = AuthService.getInstance();
    // Relay-list consent: register the RelayConfig login listener BEFORE
    // the auth session restore resolves — loadSession() emits
    // 'user:login' during initializeSession (fire-and-forget in the
    // AuthService constructor), and a later first getInstance() (lazy,
    // via NostrTransport) would miss it entirely: the relay-list sync
    // would never run on session-restore boots.
    RelayConfig.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.viewMountingService = ViewMountingService.getInstance();
    this.postLoginService = PostLoginService.getInstance();
  }

  async initialize(): Promise<void> {
    // Mark origin storage persistent so the WebView can't evict IndexedDB (NWC DB loss). Non-blocking.
    void ensurePersistentStorage();

    this.setupRoutes();

    // Focus UI (v2-only since the 2.0 flip): mount the shell FIRST, before
    // the classic layout DOM is built (it renders hidden underneath and
    // dies with WP2 — docs/todos/v2-focus-ui.md). Also hosts the secret
    // keyboard switch `loadmon` (dev Load HUD).
    applyFocusUi();
    registerLoadHudTrigger();

    this.setupEventListeners();

    // Central back/forward routing for mouse thumb buttons + Android hardware back.
    NavigationDispatcher.init();

    // Bootstrap AddonLoader BEFORE any await, so its user:login listener
    // is registered before loadSession() (started in AuthService constructor)
    // can emit the event. Any await (e.g. checkConnectivity) yields to the
    // event loop, giving loadSession() a chance to finish first.
    registerCoreAddons();
    AddonLoader.getInstance().bootstrap();

    registerCoreModules();
    ModuleLoader.getInstance().bootstrap();

    OfflineOverlay.getInstance();
    CollapsibleManager.init();
    FontSizeService.getInstance();
    ThemeService.getInstance();

    // Self-healing mention chips: one delegated observer hydrates EVERY
    // a[data-mention][data-loading] chip inserted anywhere (all views, cached
    // HTML, addons) and subscribes it to UserProfileService — chips can never
    // stick on "…" regardless of render path. docs/todos/mention-chip-architecture.md
    MentionChipRegistry.getInstance().init();

    // DM toasts: focus-scoped machinery (2026-11-30) — the notifier comes
    // up with the Messages object's machinery (applyFocusMachinery) and
    // resets when it stops. Nothing DM-related lives at boot.

    // Relay-list consent dialog (no silent kind-10002/10050 overwrite):
    // singleton listening for 'relays:consent-required' from RelayConfig's
    // scheduled syncs (login, ~15s, every 30 min). Instance lives for the
    // app's lifetime; reset() drops the listener for clean re-init.
    RelayConsentModal.reset();
    RelayConsentModal.getInstance();

    // Relay-Redundancy Guard (Rißleinen, docs/todos/relay-redundancy-guard.md):
    // fires ONLY on write<2 / published-inbox<2 (read side is aggregator-
    // covered). Entire feature behind one kill-switch flag inside the
    // facade; no timers — event-driven only. The modal lives here like
    // RelayConsentModal (component layer) and is inert while the flag
    // is off (its trigger event is never emitted).
    initRelayRedundancy();
    if (isRelayRedundancyEnabled()) {
      RelayRedundancyModal.reset();
      RelayRedundancyModal.getInstance();
    }

    // Offline publish queue (M6.1): must exist before any publish can fail —
    // listens for `publish:failed-all` and persists signed events for retry.
    import('./services/PublishQueueService')
      .then(m => m.PublishQueueService.getInstance())
      .catch(err => console.debug('[App] PublishQueue init failed:', err));

    // Inline BOLT11 invoice pay handler (event delegation)
    import('./services/Bolt11PayHandler')
      .then(m => m.initBolt11PayHandler())
      .catch(err => console.debug('[App] Bolt11PayHandler failed:', err));

    // Auto-seek video thumbnails + tap-to-load handler for Data Saver placeholders
    import('./helpers/renderMediaContent')
      .then(m => {
        m.startVideoThumbnailObserver();
        m.initMediaPlaceholderHandler();
        m.initImageTaglineTooltips();
        m.initEpubCardHandler();
        m.initBlossomMediaHandler();
        m.initDataSaverMediaSync();
      })
      .catch(err =>
        console.debug('[App] renderMediaContent init failed:', err)
      );

    // Data Saver: breakpoint tier crossings re-emit the effective state, so
    // timers + media re-apply without a reload (reload parity on tier flips).
    import('./services/DataSaverService')
      .then(m => m.initDataSaverTierSync())
      .catch(err => console.debug('[App] DataSaver tier sync failed:', err));

    // Global delegated click for .note-image--clickable (lightbox) +
    // global MutationObserver for video.note-video (download button + auto-pause).
    // Single source of truth — works for ANY render path / nesting depth.
    // See ImageClickHandler.ts / VideoPlayerService.ts headers + /build-validate guard.
    import('./components/ui/ImageClickHandler')
      .then(m => m.getImageClickHandler().init())
      .catch(err => console.debug('[App] ImageClickHandler init failed:', err));
    import('./services/VideoPlayerService')
      .then(m => m.getVideoPlayerService().init())
      .catch(err =>
        console.debug('[App] VideoPlayerService init failed:', err)
      );

    // Global avatar 404 fallback — any <img class="profile-pic"> whose URL fails
    // to load is swapped to its deterministic identicon. Pubkey comes from
    // data-pubkey on the img or its closest ancestor.
    import('./helpers/avatarFallback')
      .then(m => m.installImgErrorFallback())
      .catch(err => console.debug('[App] avatarFallback init failed:', err));

    // Global upload progress overlay — singleton, listens for media-upload:status
    // events from MediaUploadService. Renders compression + upload progress for
    // every video/audio upload regardless of which UI surface triggered it.
    import('./components/ui/UploadProgressOverlay')
      .then(m => m.UploadProgressOverlay.getInstance().mount())
      .catch(err =>
        console.debug('[App] UploadProgressOverlay init failed:', err)
      );

    // Resume any unfinished NIP-09 deletion broadcasts persisted from a previous
    // session (crash / app-quit / navigation mid-broadcast). Self-wires resume
    // triggers (app resume, visibility, connectivity) and drains in background.
    import('./services/BroadcastDeleteService')
      .then(m => m.BroadcastDeleteService.getInstance().resumePending())
      .catch(err =>
        console.debug('[App] BroadcastDeleteService resume failed:', err)
      );

    const isOnline =
      await ConnectivityService.getInstance().checkConnectivity();
    if (!isOnline) {
      OfflineOverlay.getInstance().show();
      return;
    }

    // Check for app updates (desktop only, non-blocking)
    const platform = PlatformService.getInstance();
    if (platform.isDesktop) {
      void this.checkForUpdates();
    }

    // Read ?r= relay browser parameter (captured early in main.ts before HMR can strip query params)
    const relayParam: string | null = window.__noornote_relay_param || null;
    if (relayParam) {
      delete window.__noornote_relay_param;
    }

    // Capture intended URL: ?r= override > explicit address-bar path (web) > sessionStorage (reload / Electron restore)
    const relayPath = relayParam
      ? `/relay/${encodeURIComponent(relayParam)}`
      : null;
    // sessionStorage survives an in-process reload; getPersistedURL is the mobile (Capacitor)
    // cold-start fallback (localStorage, recency-gated) for when Android killed the backgrounded
    // process. Restore is MOBILE-only ("remember where I left" — see
    // docs/features/remember-where-i-left-phone.md): web and desktop run on real multitasking
    // OSes and start fresh; the address bar is the truth there.
    const lastURL = platform.isCapacitor
      ? (this.router.getLastURL() ?? this.router.getPersistedURL())
      : null;
    // In Electron prod, window.location.pathname is the on-disk file path of dist/index.html
    // (never matches an SPA route). Honor pathname only in true web builds; native deep links
    // arrive via electronAPI.onDeepLink / Capacitor app URL events.
    const browserPath = platform.isBrowser ? window.location.pathname : '/';
    const intendedURL = resolveIntendedUrl({
      relayPath,
      browserPath,
      lastURL,
      isMobile: platform.isCapacitor,
    });

    // Wait for auth initialization with safety timeout
    let authTimedOut = false;
    await Promise.race([
      this.authService.waitForInitialization(),
      new Promise<void>(resolve =>
        setTimeout(() => {
          authTimedOut = true;
          resolve();
        }, 10000)
      ),
    ]);
    if (authTimedOut) {
      console.debug(
        '[App] Auth initialization timed out after 10s — continuing without session'
      );
    }

    // Initialize DiagnosticLogger early (Android: no npub needed, Desktop: after login)
    if (PlatformService.getInstance().isAndroid) {
      void initDiagnosticLogger();
    }

    const isLoggedIn = this.authService.hasValidSession();

    const targetPath = await this.resolveTargetPath(isLoggedIn, intendedURL);
    // force: under Electron (file://) the shell's boot canonicalization
    // (focusShell syncFromUrl fallback → replaceUrl('/')) claims '/' as
    // currentPath WITHOUT route resolution — a plain navigate('/') would
    // early-return and the auth gate (requiresAuth → /login / /welcome)
    // would never run, leaving the user on the SV instead of the login.
    this.router.navigate(targetPath, true);

    // If user is already logged in from session restore, start services explicitly.
    // user:login may have been emitted before setupEventListeners() registered the handler.
    if (isLoggedIn) {
      const currentUser = this.authService.getCurrentUser();
      if (currentUser) {
        void initDiagnosticLogger(currentUser.npub);
        void this.postLoginService.handleLogin({
          npub: currentUser.npub,
          pubkey: currentUser.pubkey,
        });
        // Fallback: ensure addons load even if user:login was emitted before
        // AddonLoader subscribed. Already-loaded addons are skipped (idempotent).
        AddonLoader.getInstance().refresh(currentUser.pubkey, currentUser.npub);
        ModuleLoader.getInstance().refresh(
          currentUser.pubkey,
          currentUser.npub
        );
        await ModuleLoader.getInstance().awaitReady();
      }
    }

    this.setInitialFocus();
  }

  private async resolveTargetPath(
    isLoggedIn: boolean,
    intendedURL: string | null
  ): Promise<string> {
    if (!isLoggedIn) return intendedURL || '/';

    const { PerAccountLocalStorage, StorageKeys } = await import(
      './services/PerAccountLocalStorage'
    );
    const storage = PerAccountLocalStorage.getInstance();
    const currentUser = this.authService.getCurrentUser();
    const needsSetup = currentUser
      ? storage.getForPubkey<boolean>(
          StorageKeys.NEEDS_PROFILE_SETUP,
          currentUser.pubkey,
          false
        )
      : false;

    if (needsSetup) {
      // Mid-wizard session restore: bare /setup means step 1 — resume at
      // the saved step's URL instead (docs/todos/wizard-step-urls.md).
      const progress = storage.get<{ stepIndex: number } | null>(
        StorageKeys.WIZARD_PROGRESS,
        null
      );
      const savedIndex = progress?.stepIndex ?? 0;
      return savedIndex > 0 ? `/setup/step${savedIndex + 1}` : '/setup';
    }
    if (intendedURL && intendedURL !== '/login' && intendedURL !== '/welcome')
      return intendedURL;
    return '/';
  }

  private setInitialFocus(): void {
    const platform = PlatformService.getInstance();
    if (platform.isElectron) {
      // Electron: focus via DOM (window focus is handled by Electron shell)
      document.body.focus();
      return;
    }

    // Web/Capacitor: focus body element
    document.body.focus();
    document.body.tabIndex = -1;
  }

  private async checkForUpdates(): Promise<void> {
    try {
      const { UpdateCheckService } = await import(
        './services/UpdateCheckService'
      );
      const service = UpdateCheckService.getInstance();
      // App.ts is the glue layer: it owns the UI presentation so the
      // service stays free of component imports (no layer inversion).
      service.setUpdatePresenter(update => {
        void import('./components/modals/UpdateModal').then(
          ({ UpdateModal }) => {
            new UpdateModal().show(update);
          }
        );
      });
      await service.checkOnStartup();

      if (import.meta.env.DEV) {
        (window as unknown as Record<string, unknown>).__updateService =
          service;
      }
    } catch (error) {
      console.error('[App] Update check failed:', error);
    }
  }

  // ─── Route Registration ──────────────────────────────────────────────

  private registerMarketplaceRoutes(): void {
    this.registerRoute(
      '/marketplace',
      'marketplace',
      'marketplace',
      'npv',
      true
    );
    this.registerRoute(
      '/listing/:naddr',
      'listing',
      'listing',
      'lv',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/write-listing',
      'write-listing',
      'write-listing',
      'lev',
      true
    );
    this.registerRoute(
      '/write-listing/:naddr',
      'edit-listing',
      'edit-listing',
      'elv',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/my-listings',
      'my-listings',
      'my-listings',
      'mlv',
      true
    );
  }

  private registerRoute(
    path: string,
    viewName: string,
    viewType: string,
    shortcut: string,
    requiresAuth: boolean = false,
    paramHandler?: (
      params: Record<string, string | undefined>
    ) => string | undefined,
    /** v2-only view: classic navigates home (the flat composers never
     * mount in classic — the classic composers are the modals). */
    focusUiOnly: boolean = false
  ): void {
    this.router.register(
      path,
      params => {
        // Same gate shape as /search: the APPLIED flag decides (boot
        // strips ?focusui, so the stored flag answers for deep links).
        if (focusUiOnly && !isFocusUiActive()) {
          this.router.navigate('/');
          return;
        }
        const state: Record<string, unknown> = { currentView: viewName };

        let param: string | undefined;
        if (paramHandler) {
          param = paramHandler(params);

          const stateKey = VIEW_PARAM_STATE_KEY[viewName];
          if (stateKey) {
            state[stateKey] = param;
          } else if (viewName === 'conversation') {
            state.params = { pubkey: param };
          }
        }

        this.appState.setState('view', state);
        void this.viewMountingService.mountView(viewType, param);
      },
      shortcut,
      requiresAuth
    );
  }

  private setupRoutes(): void {
    // Public routes (Onboarding)
    this.registerRoute('/welcome', 'welcome', 'welcome', 'welcome-view');
    this.registerRoute(
      '/createnewaccount',
      'create-account',
      'create-account',
      'create-account-view'
    );
    this.registerRoute('/login', 'login', 'not-logged-in', 'login-view');
    this.registerRoute('/setup', 'setup', 'profile-setup', 'setup-view');
    // One URL per wizard step (/setup = step 1, /setup/step2 = step 2, …):
    // the step param rides into the wizard via mountView (Back/forward walk
    // the steps — docs/todos/wizard-step-urls.md).
    this.registerRoute(
      '/setup/:step',
      'setup',
      'profile-setup',
      'setup-view',
      false,
      params => params.step
    );
    // Pack deep link inside the follow-packs step: /setup/stepN/<naddr>
    // opens that step in the pack detail view. The wizard's own URL space —
    // the real /follow-pack/:naddr route belongs to the main app.
    this.registerRoute(
      '/setup/:step/:pack',
      'setup',
      'profile-setup',
      'setup-view',
      false,
      params => `${params.step}/${params.pack}`
    );
    this.registerRoute('/about', 'about', 'about', 'abv');
    this.registerRoute('/whats-new', 'whats-new', 'whats-new', 'wnv');
    this.registerRoute('/articles', 'articles', 'articles', 'atv');
    // /articles/post: the Focus UI (v2) shows this URL while the article
    // composer is open in the Articles domain. Classic HAS the article
    // editor (at /write-article) — map the alias to it so a reload/direct
    // link lands in the same composer.
    this.registerRoute(
      '/articles/post',
      'write-article',
      'write-article',
      'aev',
      true
    );

    // Parameterized routes (public)
    this.registerRoute(
      '/note/:noteId',
      'single-note',
      'single-note',
      'snv',
      false,
      params => params.noteId ?? ''
    );
    // Flat reply composer (no modal): /note/:ref/reply — also the deep
    // link for the focus UI's reply variant. Write path → authenticated.
    // focusUiOnly: classic replies through the ReplyModal.
    this.registerRoute(
      '/note/:noteId/reply',
      'note-reply',
      'note-reply',
      'snv',
      true,
      params => params.noteId ?? '',
      true
    );
    // Reply on an addressable parent (article/listing, naddr ref).
    this.registerRoute(
      '/article/:naddr/reply',
      'note-reply',
      'note-reply',
      'av',
      true,
      params => params.naddr ?? '',
      true
    );
    // Profile object routes (v2 focus UI). BOTH must register BEFORE
    // '/profile/:npub' — the param pattern `[^/]+` would otherwise
    // swallow 'edit' (and the param-less /profile) as an npub.
    this.registerRoute(
      '/profile/edit',
      'profile-edit',
      'profile-edit',
      'pv',
      true
    );
    this.registerRoute('/profile', 'profile', 'profile', 'pv', true);
    this.registerRoute(
      '/profile/:npub',
      'profile',
      'profile',
      'pv',
      false,
      params => params.npub ?? ''
    );
    // Public booking page (calendar booking feature). Pattern is disjoint
    // from `/profile/:npub` (`[^/]+` never crosses a slash), so registration
    // order between the two does not matter.
    this.registerRoute(
      '/profile/:npub/book',
      'profile-booking',
      'profile-booking',
      'pv',
      false,
      params => params.npub ?? ''
    );
    this.registerRoute(
      '/article/:naddr',
      'article',
      'article',
      'av',
      false,
      params => params.naddr
    );
    this.registerRoute(
      '/relay/:relayUrl',
      'relay-browser',
      'relay-browser',
      'rbv',
      false,
      params =>
        params.relayUrl ? decodeURIComponent(params.relayUrl) : undefined
    );
    this.registerRoute(
      '/reader/:encodedUrl',
      'epub-reader',
      'epub-reader',
      'erv',
      false,
      params =>
        params.encodedUrl ? decodeURIComponent(params.encodedUrl) : undefined
    );
    this.registerRoute(
      '/follow-pack/:naddr',
      'follow-pack',
      'follow-pack',
      'fpv',
      false,
      params => params.naddr
    );
    this.registerRoute(
      '/zapstore/:naddr',
      'zapstore',
      'zapstore',
      'zsv',
      false,
      params => params.naddr
    );

    // Authenticated routes
    this.registerRoute('/', 'timeline', 'timeline', 'tv', true);
    // Explicit /timeline alias: the Focus UI (v2) shows this URL while the
    // Social Media domain holds the focus — a reload or direct link must
    // land on the timeline in the classic interface too.
    this.registerRoute('/timeline', 'timeline', 'timeline', 'tv', true);
    // Explicit /media alias: the Focus UI (v2) shows this URL while the
    // Media domain holds the focus. Classic has no standalone media route —
    // the media feed is an SCC tab — so a reload/direct link lands on the
    // timeline, the classic home surface.
    this.registerRoute('/media', 'timeline', 'timeline', 'tv', true);
    // /muted: the Focus UI (v2) shows this URL while the Muted domain
    // holds the focus. Classic has no standalone muted route — the muted
    // list is an SCC tab — so a reload/direct link lands on the classic
    // mute-list view.
    this.registerRoute('/muted', 'mute-list', 'mute-list', 'ml', true);
    // /media/post: the Focus UI (v2) shows this URL while the video
    // composer is open in the Media domain. Classic HAS the video editor
    // (at /write-video) — map the alias to it so a reload/direct link
    // lands in the same composer.
    this.registerRoute(
      '/media/post',
      'write-video',
      'write-video',
      'vev',
      true
    );
    // /marketplace/post: the Focus UI (v2) shows this URL while the
    // listing composer is open in the Marketplace domain. Classic HAS the
    // listing editor (at /write-listing) — map the alias to it so a
    // reload/direct link lands in the same composer.
    this.registerRoute(
      '/marketplace/post',
      'write-listing',
      'write-listing',
      'lev',
      true
    );
    // /marketplace/edit/:naddr: the Focus UI (v2) shows this URL while the
    // listing composer is in edit mode in the Marketplace domain. Classic
    // maps it to the full-page editor (same as /write-listing/:naddr).
    this.registerRoute(
      '/marketplace/edit/:naddr',
      'edit-listing',
      'edit-listing',
      'elv',
      true,
      params => params.naddr
    );
    // Explicit /follow-list alias: the Focus UI (v2) shows this URL while the
    // Follows domain holds the focus — a reload or direct link must not fall
    // through to the nip19 catch-all; classic lands on the lists overview
    // (?scc=list-follows opens the follows list directly).
    this.registerRoute(
      '/follow-list',
      'lists-overview',
      'lists-overview',
      'lov',
      true
    );
    this.registerRoute(
      '/timeline/new-note',
      'new-note',
      'new-note',
      'nnv',
      true,
      undefined,
      true
    );
    // The flat DM composer (v2-only, like /timeline/new-note): classic
    // navigates home — the v1 DM modal is gone.
    this.registerRoute(
      '/messages/new-message',
      'new-message',
      'new-message',
      'nmv',
      true,
      undefined,
      true
    );
    this.registerRoute(
      '/notifications',
      'notifications',
      'notifications',
      'nv',
      true
    );
    this.registerRoute('/settings', 'settings', 'settings', 'sv', true);
    this.registerRoute(
      '/settings/ui',
      'settings-ui',
      'settings-ui',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/notification-priorities',
      'settings-notif',
      'settings-notif',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/relays',
      'settings-relays',
      'settings-relays',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/key-signer',
      'settings-key-signer',
      'settings-key-signer',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/media',
      'settings-media',
      'settings-media',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/zaps',
      'settings-zaps',
      'settings-zaps',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/privacy',
      'settings-privacy',
      'settings-privacy',
      'sv',
      true
    );
    this.registerRoute(
      '/settings/cache',
      'settings-cache',
      'settings-cache',
      'sv',
      true
    );
    this.registerRoute('/messages', 'messages', 'messages', 'mv', true);
    this.registerRoute(
      '/write-article',
      'write-article',
      'write-article',
      'aev',
      true
    );
    this.registerRoute(
      '/edit-article/:naddr',
      'edit-article',
      'edit-article',
      'aev',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/write-video',
      'write-video',
      'write-video',
      'vev',
      true
    );
    this.registerRoute('/tribes', 'tribes', 'tribes', 'tribes-view', true);

    // Parameterized routes (authenticated)
    this.registerRoute(
      '/messages/:pubkey',
      'conversation',
      'conversation',
      'cv',
      true,
      params => params.pubkey
    );

    // Add-Ons routes — one dedicated view per addon
    this.registerRoute(
      '/addons/bookmarks',
      'addon-bookmarks',
      'addon-bookmarks',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/tribes',
      'addon-tribes',
      'addon-tribes',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/wallet-balance',
      'addon-wallet-balance',
      'addon-wallet-balance',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/btc-price',
      'addon-btc-price',
      'addon-btc-price',
      'adv',
      true
    );
    // Short alias (v2 Focus UI URL): /btc-price is the canonical object
    // route — a REAL route, else the nip19 catch-all (/:entity) hijacks
    // it and navigates home (same Back-breaker as /hashtag-alerts).
    this.registerRoute(
      '/btc-price',
      'addon-btc-price',
      'addon-btc-price',
      'adv',
      true
    );
    this.registerRoute(
      '/trending',
      'addon-trending',
      'addon-trending',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/trending',
      'addon-trending',
      'addon-trending',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/calendar',
      'addon-calendar',
      'addon-calendar',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/profile-recognition',
      'addon-profile-recognition',
      'addon-profile-recognition',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/marketplace',
      'addon-marketplace',
      'addon-marketplace',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/follow-packs',
      'addon-follow-packs',
      'addon-follow-packs',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/follower-notification',
      'addon-follower-notification',
      'addon-follower-notification',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/feedback-board/:naddr',
      'addon-feedback-board',
      'addon-feedback-board',
      'adv',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/addons/feedback-board',
      'addon-feedback-board',
      'addon-feedback-board',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/hashtag-subscriptions',
      'addon-hashtag-subscriptions',
      'addon-hashtag-subscriptions',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/list-settings',
      'addon-list-settings',
      'addon-list-settings',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/custom-emojis',
      'addon-custom-emojis',
      'addon-custom-emojis',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/wordfilter',
      'addon-wordfilter',
      'addon-wordfilter',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/live-streams',
      'addon-live-streams',
      'addon-live-streams',
      'adv',
      true
    );
    // Short aliases (v2 Focus UI URLs): /live-streams must be a REAL route,
    // else the nip19 catch-all (/:entity) hijacks it and navigates home.
    this.registerRoute(
      '/live-streams',
      'addon-live-streams',
      'addon-live-streams',
      'adv',
      true
    );
    this.registerRoute(
      '/live-streams/stream/:naddr',
      'live-stream-detail',
      'live-stream-detail',
      'lsd',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/addons/live-streams/stream/:naddr',
      'live-stream-detail',
      'live-stream-detail',
      'lsd',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/addons/scheduled-posts',
      'addon-scheduled-posts',
      'addon-scheduled-posts',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/badges',
      'addon-badges',
      'addon-badges',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/note-taking',
      'addon-note-taking',
      'addon-note-taking',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/bulk-delete',
      'addon-bulk-delete',
      'addon-bulk-delete',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/nostr-majlis',
      'addon-nostr-majlis',
      'addon-nostr-majlis',
      'adv',
      true
    );
    // Tab-addressable variant so a dhikr notification can deep-link straight to the Community Dhikr tab.
    this.registerRoute(
      '/addons/nostr-majlis/:tab',
      'addon-nostr-majlis',
      'addon-nostr-majlis',
      'adv',
      true,
      params => params.tab
    );
    this.registerRoute(
      '/addons/group-chats',
      'addon-group-chats',
      'addon-group-chats',
      'adv',
      true
    );
    this.registerRoute(
      '/addons/analytics',
      'addon-analytics',
      'addon-analytics',
      'adv',
      true
    );
    // Short aliases (v2 Focus UI URLs): every addon object that is a FV
    // object also answers on its short canonical path — else the nip19
    // catch-all (/:entity) hijacks these one-segment paths and navigates
    // home. The /addons/<slug> forms above stay as classic aliases.
    this.registerRoute(
      '/wallet-balance',
      'addon-wallet-balance',
      'addon-wallet-balance',
      'adv',
      true
    );
    this.registerRoute(
      '/calendar',
      'addon-calendar',
      'addon-calendar',
      'adv',
      true
    );
    this.registerRoute(
      '/calendar/booking',
      'addon-calendar',
      'addon-calendar',
      'adv',
      true,
      () => 'booking'
    );
    this.registerRoute(
      '/custom-emojis',
      'addon-custom-emojis',
      'addon-custom-emojis',
      'adv',
      true
    );
    this.registerRoute(
      '/wordfilter',
      'addon-wordfilter',
      'addon-wordfilter',
      'adv',
      true
    );
    this.registerRoute(
      '/follow-packs',
      'addon-follow-packs',
      'addon-follow-packs',
      'adv',
      true
    );
    this.registerRoute(
      '/follower-alerts',
      'addon-follower-notification',
      'addon-follower-notification',
      'adv',
      true
    );
    this.registerRoute(
      '/feedback-board/:naddr',
      'addon-feedback-board',
      'addon-feedback-board',
      'adv',
      true,
      params => params.naddr
    );
    this.registerRoute(
      '/feedback-board',
      'addon-feedback-board',
      'addon-feedback-board',
      'adv',
      true
    );
    this.registerRoute(
      '/hashtag-subscriptions',
      'addon-hashtag-subscriptions',
      'addon-hashtag-subscriptions',
      'adv',
      true
    );
    // Short alias (v2 Focus UI URL): /hashtag-alerts is the canonical
    // object route (focusDomains) — it must be a REAL route, else the
    // nip19 catch-all (/:entity) hijacks it and navigates home (Back
    // from /search onto /hashtag-alerts landed in the SV).
    this.registerRoute(
      '/hashtag-alerts',
      'addon-hashtag-subscriptions',
      'addon-hashtag-subscriptions',
      'adv',
      true
    );
    this.registerRoute(
      '/scheduled-posts',
      'addon-scheduled-posts',
      'addon-scheduled-posts',
      'adv',
      true
    );
    this.registerRoute('/badges', 'addon-badges', 'addon-badges', 'adv', true);
    this.registerRoute(
      '/note-taking',
      'addon-note-taking',
      'addon-note-taking',
      'adv',
      true
    );
    this.registerRoute(
      '/bulk-delete',
      'addon-bulk-delete',
      'addon-bulk-delete',
      'adv',
      true
    );
    this.registerRoute(
      '/nostr-majlis',
      'addon-nostr-majlis',
      'addon-nostr-majlis',
      'adv',
      true
    );
    // Tab-addressable variant so a dhikr notification can deep-link straight to the Community Dhikr tab.
    this.registerRoute(
      '/nostr-majlis/:tab',
      'addon-nostr-majlis',
      'addon-nostr-majlis',
      'adv',
      true,
      params => params.tab
    );
    this.registerRoute(
      '/group-chats',
      'addon-group-chats',
      'addon-group-chats',
      'adv',
      true
    );
    this.registerRoute(
      '/analytics',
      'addon-analytics',
      'addon-analytics',
      'adv',
      true
    );
    // Tab deep links (v2 focusTabbedObjectSurface — same shape as
    // /calendar/booking): the analytics tabs are real URL states.
    this.registerRoute(
      '/analytics/top-posts',
      'addon-analytics',
      'addon-analytics',
      'adv',
      true,
      () => 'top-posts'
    );
    this.registerRoute(
      '/analytics/diagrams',
      'addon-analytics',
      'addon-analytics',
      'adv',
      true,
      () => 'diagrams'
    );
    // /search → the Search object (v2, own circle in the SV; the stage
    // re-derives its state from the URL). Classic has no search page (the
    // Spotlight lives in the shell chrome) — classic navigates home so the
    // nip19 catch-all cannot hijack the path. The APPLIED gate decides
    // (isFocusUiActive), not the preference re-read: boot strips query
    // params, so a ?focusui=0 deep link would answer from the stored flag.
    this.router.register(
      '/search',
      () => {
        if (!isFocusUiActive()) this.router.navigate('/');
      },
      'search',
      true
    );
    // /recipes → the Recipes object (v2, own circle; the scc recipes tab
    // as its surface). Classic has no recipes page (the feed lives in the
    // secondary column's default-content dropdown) — classic navigates
    // home so the nip19 catch-all cannot hijack the path.
    this.router.register(
      '/recipes',
      () => {
        if (!isFocusUiActive()) this.router.navigate('/');
      },
      'recipes',
      true
    );
    // /faces → the Faces object (v2, own circle; the profile-recognition
    // settings as its surface). Classic keeps its own Profile Recognition
    // page under Settings — here the path only guards the nip19 catch-all.
    // Registered like /search and /recipes (v2-only object paths).
    this.router.register(
      '/faces',
      () => {
        if (!isFocusUiActive()) this.router.navigate('/');
      },
      'faces',
      true
    );
    // /addons (no slug) → the addons OVERVIEW page (AddonsOverviewView,
    // docs/features/addons-overview-page.md) is retired: v2 hosts addons
    // as focus objects, there is no overview concept anymore. The route
    // registration stays ONLY as a guard — the nip19 catch-all
    // ('/:entity') would otherwise hijack the bare path as an entity
    // (same reason /search and /recipes keep guard callbacks) — and
    // lands home on both UIs.
    this.router.register(
      '/addons',
      () => {
        void this.router.navigate('/');
      },
      'addons',
      true
    );
    // Alias: the Router matches patterns exactly (^…$), so a trailing slash
    // (typed URLs, external links) gets its own registration.
    this.router.register(
      '/addons/',
      () => {
        void this.router.navigate('/');
      },
      'addons',
      true
    );
    // /lists → overview page with one tile per list (Bookmarks/Follows/Muted/Tribes).
    // Replaces the former sidebar submenu in the nav wheel (2026-09-24).
    this.registerRoute(
      '/lists',
      'lists-overview',
      'lists-overview',
      'lov',
      true
    );
    this.registerRoute(
      '/lists/',
      'lists-overview',
      'lists-overview',
      'lov',
      true
    );
    this.registerMarketplaceRoutes();

    // Catch-all: bare nip19 entities in URL path (njump.me links like noornote.app/nprofile1...)
    this.router.register(
      '/:entity',
      params => {
        const entity = params['entity'];
        if (!entity) return;

        if (!this.routeNip19Entity(entity)) {
          this.router.navigate('/');
        }
      },
      'nip19-entity'
    );
  }

  /**
   * Decode a nip19 entity and navigate to its view. Normalizes nprofile→npub
   * and nevent→note so URLs stay canonical. Returns false when the string is
   * not a routable nip19 entity — the caller decides error handling.
   */
  private routeNip19Entity(entity: string): boolean {
    try {
      const decoded = decodeNip19(entity);
      const type = decoded.type;

      if (type === 'npub' || type === 'nprofile') {
        const npub =
          type === 'npub'
            ? entity
            : hexToNpub((decoded.data as { pubkey: string }).pubkey);
        if (npub) {
          this.router.navigate(`/profile/${npub}`);
          return true;
        }
        return false;
      }

      if (type === 'note' || type === 'nevent') {
        const noteId =
          type === 'note'
            ? entity
            : `note1${(decoded.data as { id: string }).id}`;
        this.router.navigate(`/note/${noteId}`);
        return true;
      }

      if (type === 'naddr') {
        const addrData = decoded.data as { kind: number };
        this.router.navigate(
          App.getRouteForAddressableEvent(addrData.kind, entity)
        );
        return true;
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Route an addressable event (naddr) to the correct view based on kind
   */
  static getRouteForAddressableEvent(kind: number, naddr: string): string {
    switch (kind) {
      case 32267:
        return `/zapstore/${naddr}`;
      case 39089:
        return `/follow-pack/${naddr}`;
      case 30402:
        return `/listing/${naddr}`;
      case 30302:
        // Feedback Board ticket — deep link straight into the addon page and
        // the ticket modal for the naddr's d-tag (see FeedbackBoardView).
        return `/addons/feedback-board/${naddr}`;
      case 34235:
      case 34236:
        // NIP-71 addressable video — SNV renders it via the video pipeline
        return `/note/${naddr}`;
      case 35128:
        // NIP-5A named nsite / Satellite Earth settings (kind is shared).
        // SNV renders both correctly (NoteProcessor → nsite card or
        // Satellite notice) — never the article renderer.
        return `/note/${naddr}`;
      case 30030:
        return `/note/${naddr}`;
      default:
        return `/article/${naddr}`;
    }
  }

  // ─── UI & Event Listeners ────────────────────────────────────────────

  private setupEventListeners(): void {
    document.addEventListener('visibilitychange', () => {
      void this.handleVisibilityChange();
    });
    this.setupExternalLinkHandler();
    this.setupHashtagClickHandler();
    this.setupMentionLinkHandler();
    this.setupSearchShortcut();
    void this.setupDeepLinkHandler();

    // Mouse-selection driven NIP-84 highlight trigger (desktop only).
    TextSelectionToolbar.getInstance().init();

    this.eventBus.on('user:login', (data: { npub: string; pubkey: string }) => {
      void initDiagnosticLogger(data.npub);
      void this.postLoginService.handleLogin(data);
    });

    this.eventBus.on('user:logout', () => {
      closeAllPerAccountDatabases();
      destroyDiagnosticLogger();
      this.postLoginService.resetLoginState();
      this.router.navigate('/login');
    });

    void this.setupDesktopCloseHandler();
  }

  // ─── Platform Handlers (thin glue) ───────────────────────────────────

  private async setupDeepLinkHandler(): Promise<void> {
    const platform = PlatformService.getInstance();

    const handleDeepLink = (url: string) => {
      const nip19String = url.startsWith('nostr:') ? url.slice(6) : url;
      if (!this.routeNip19Entity(nip19String)) {
        this.systemLogger.warn(
          'Deep Link',
          `Failed to handle nostr: URL: ${url}`
        );
      }
    };

    if (platform.isCapacitor) {
      // Android: the manifest's nostr: intent-filter makes the OS offer
      // NoorNote for NIP-21 links emitted by other apps (notification-only
      // clients, share sheets). Cold start delivers the URL via getLaunchUrl,
      // warm start (singleTask → onNewIntent) via appUrlOpen.
      try {
        const { App } = await import('@capacitor/app');
        const launch = await App.getLaunchUrl();
        if (launch?.url) {
          this.systemLogger.info(
            'Deep Link',
            'Opening nostr link from another app…'
          );
          handleDeepLink(launch.url);
        }
        void App.addListener('appUrlOpen', data => {
          if (!data.url) return;
          this.systemLogger.info(
            'Deep Link',
            'Opening nostr link from another app…'
          );
          handleDeepLink(data.url);
        });
      } catch {
        // Capacitor App plugin unavailable — expected on web/desktop
      }
      return;
    }

    if (!platform.isElectron) return;

    try {
      window.electronAPI!.onDeepLink(url => handleDeepLink(url));
    } catch {
      // Deep link handler setup failed - expected in non-desktop environments
    }
  }

  private async setupDesktopCloseHandler(): Promise<void> {
    const platform = PlatformService.getInstance();
    if (!platform.isDesktop) return;

    const handleCloseRequest = async (closeFn: () => Promise<void>) => {
      const authMethod = this.authService.getAuthMethod();
      if (authMethod !== 'key-signer') return;

      const keySignerClient = KeySignerClient.getInstance();
      const isDaemonRunning = await keySignerClient.isRunning();

      if (!isDaemonRunning) {
        await closeFn();
        return;
      }

      const shouldStopDaemon = await ModalService.getInstance().confirm({
        title: _('Stop NoorSigner Daemon?'),
        message:
          'The NoorSigner daemon is currently running. Do you want to stop it when closing the app?',
        confirmText: 'Stop Daemon',
        cancelText: 'Keep Running',
        confirmDestructive: false,
      });

      if (shouldStopDaemon) {
        try {
          await keySignerClient.stopDaemon();
        } catch {
          // Daemon stop failed - continue closing anyway
        }
      }

      await closeFn();
    };

    try {
      window.electronAPI!.onCloseRequested(() => {
        void handleCloseRequest(async () => {
          // Electron: closing proceeds after callback returns
        });
      });
    } catch {
      // Close handler setup failed - expected in non-desktop environments
    }
  }

  private async handleVisibilityChange(): Promise<void> {
    if (document.visibilityState !== 'visible') return;

    const ml = ModuleLoader.getInstance();
    const notificationsApi =
      ml.getApi<
        import('./modules/notifications/contracts').NotificationsModuleApi
      >('notifications');
    const dmsApi =
      ml.getApi<import('./modules/dms/contracts').DMsModuleApi>('dms');

    const [notifResult, dmResult] = await Promise.allSettled([
      notificationsApi?.refreshSubscriptions() ?? Promise.resolve(),
      dmsApi?.refreshSubscriptions() ?? Promise.resolve(),
    ]);

    if (notifResult.status === 'rejected') {
      this.systemLogger.error(
        'App',
        'Notification refresh failed on visibility change:',
        notifResult.reason
      );
    }
    if (dmResult.status === 'rejected') {
      this.systemLogger.error(
        'App',
        'DM refresh failed on visibility change:',
        dmResult.reason
      );
    }
  }

  private setupExternalLinkHandler(): void {
    document.addEventListener('click', event => {
      void this.handleExternalLinkClick(event);
    });
  }

  private async handleExternalLinkClick(event: MouseEvent): Promise<void> {
    const target = event.target as HTMLElement;
    const anchor = target.closest('a');
    if (!anchor) return;

    const href = anchor.getAttribute('href');
    if (
      !href ||
      (!href.startsWith('http://') &&
        !href.startsWith('https://') &&
        !href.startsWith('mailto:'))
    )
      return;

    event.preventDefault();

    try {
      const _platform = PlatformService.getInstance();
      if (_platform.isElectron) {
        await window.electronAPI!.openExternal(href);
      } else {
        window.open(href, '_blank', 'noopener,noreferrer');
      }
    } catch {
      // External link open failed
    }
  }

  private setupHashtagClickHandler(): void {
    document.addEventListener('click', event => {
      const target = event.target as HTMLElement;
      const hashtagEl = target.closest('.hashtag');
      if (!hashtagEl) return;

      event.preventDefault();
      const tag = (hashtagEl as HTMLElement).dataset.tag;
      if (tag) {
        this.eventBus.emit('hashtagSearch:start', { hashtag: tag });
      }
    });
  }

  /**
   * Cmd+K / Ctrl+K: the Search object (v2 start view) owns search — the
   * shortcut navigates to its URL and the stage focuses it.
   */
  private setupSearchShortcut(): void {
    KeyboardShortcutManager.getInstance().registerSearchModalCallback(() => {
      Router.getInstance().navigate('/search');
    });
  }

  /**
   * Raw <a href="/profile/…"> links (rendered note content) navigate via
   * the Router — under the Focus UI the stage re-derives its state from
   * the URL and morphs to the Profile object. The .sidebar exclude keeps
   * the classic sidebar's own profile link handlers from double-firing.
   */
  private setupMentionLinkHandler(): void {
    document.addEventListener('click', e => {
      const target = e.target as HTMLElement;
      const link = target.closest('a[href^="/profile/"]') as HTMLAnchorElement;
      if (!link) return;
      if (link.closest('.sidebar')) return;

      e.preventDefault();
      const href = link.getAttribute('href');
      if (href) {
        Router.getInstance().navigate(href);
      }
    });
  }
}
