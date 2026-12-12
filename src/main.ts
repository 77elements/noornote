/**
 * Noornote - High-Performance Nostr Web Client
 * Main application entry point
 */

// Pristine document URL snapshot for reloadApp() — captured at body start,
// before the Router's first navigate rewrites the URL under file://.
import { captureBootUrl, reloadApp } from './helpers/reloadApp';

captureBootUrl();

// Load SVG sprite sheet — inject into DOM before any components render
import spriteContent from '/icons.svg?raw';
const spriteDiv = document.createElement('div');
spriteDiv.innerHTML = spriteContent;
document.body.insertBefore(
  spriteDiv.firstElementChild!,
  document.body.firstChild
);

// Capture ?scc= secondary-pane state immediately (before the ?r= branch below can
// strip the query). Restored after login in App.ts; otherwise left in the URL.
const __capturedSccParam = new URLSearchParams(window.location.search).get(
  'scc'
);
if (__capturedSccParam) {
  window.__noornote_scc_param = __capturedSccParam;
}

// Capture ?q= search deep link immediately (the Search object consumes it
// on its first attach; Router boot rewrites the URL without the query).
const __capturedSearchParam = new URLSearchParams(window.location.search).get(
  'q'
);
if (__capturedSearchParam) {
  window.__noornote_search_param = __capturedSearchParam;
}

// Capture ?r= relay browser parameter immediately (before any module side-effects or HMR)
const __capturedRelayParam = new URLSearchParams(window.location.search).get(
  'r'
);
if (__capturedRelayParam) {
  window.history.replaceState({}, '', window.location.pathname);
  window.__noornote_relay_param = __capturedRelayParam;
}

// Dev-only: RAM/relay load monitor (`__v2load()` dump / `__loadmon` toggle
// in the console; persisted switch + ?loadmon=1|0 boot param).
if (import.meta.env.DEV) {
  void import('./services/DevLoadMonitor').then(m =>
    m.installDevLoadMonitorIfEnabled()
  );
  // Dev-only sound test hooks: fire the one-shots directly (no real
  // trigger) — a real zap costs sats, so the zap sound can't be
  // live-tested by actually zapping. Both respect the sound toggle
  // (silent when OFF) and their own rate limit.
  void import('./services/SoundEventsService').then(m => {
    const svc = m.SoundEventsService.getInstance();
    (window as unknown as Record<string, unknown>).__soundZap = () =>
      svc.zapPaid();
    (window as unknown as Record<string, unknown>).__soundArrival = () =>
      svc.notificationArrival();
    (window as unknown as Record<string, unknown>).__soundWrite = () =>
      svc.storageWrite();
    (window as unknown as Record<string, unknown>).__soundFetch = () =>
      svc.relayFetch();
    (window as unknown as Record<string, unknown>).__soundPublish = () =>
      svc.relayPublish();
  });
}

// Suppress NDK v3 serialization errors for malformed events from other clients
window.addEventListener('unhandledrejection', event => {
  if (
    String(event.reason).includes(
      "Can't serialize event with invalid properties"
    )
  ) {
    event.preventDefault();
  }
});

import { App } from './App';
import { Tabs } from './components/ui/Tabs';
import { initI18n } from './i18n';
import { AuthService } from './services/AuthService';
import { UserProfileService } from './services/UserProfileService';
import { SystemLogger } from './services/SystemLogger';
import { CrashLogger } from './services/CrashLogger';
import './styles/main.scss';
import './services/AuthStateManager'; // Initialize AuthStateManager and window.isLoggedIn()
// MutualChangeService: storage lifecycle for the manual "Check for Changes"
// (mutuals diff) — always on since the Extended Follows addon was merged
// into the follow list.
void import('./services/MutualChangeService');
import './services/AppBadgeService'; // Initialize AppBadgeService (browser tab + dock badge)

// Track failed image loads (URL → log message for removal)
const failedImageLogs = new Map<string, string>();

// Global error handler for resource loading failures (images, videos, etc.)
// Downgrades console.error to console.warn for non-critical resource failures
window.addEventListener(
  'error',
  event => {
    // Only handle resource loading errors (404, CORS, etc.)
    const target = event.target as HTMLElement;
    if (
      target instanceof HTMLImageElement ||
      target instanceof HTMLVideoElement
    ) {
      // Prevent default error logging (red in console)
      event.preventDefault();

      const src =
        target instanceof HTMLImageElement
          ? target.src
          : (target as HTMLVideoElement).src;
      const systemLogger = SystemLogger.getInstance();

      // Log to "ImageLoader" category (falls under "Local" in SystemLogger)
      const message = `Failed to load ${target.tagName.toLowerCase()}: ${src} (Resource unavailable)`;
      systemLogger.warn('ImageLoader', message);

      // Track this failure so we can remove it on successful retry.
      // Cap: a long session on spammy feeds can hit hundreds of broken
      // hosts — drop the oldest entries so the map never grows unbounded.
      if (failedImageLogs.size >= 500) {
        const oldestKey = failedImageLogs.keys().next().value;
        if (oldestKey !== undefined) failedImageLogs.delete(oldestKey);
      }
      failedImageLogs.set(src, message);

      // Setup retry listener: if image loads successfully later, remove the error log
      if (target instanceof HTMLImageElement) {
        const onLoad = () => {
          if (failedImageLogs.has(src)) {
            // Remove the error message from System Log (extra points!)
            systemLogger.removeLog('ImageLoader', message);
            failedImageLogs.delete(src);
          }
          target.removeEventListener('load', onLoad);
        };
        target.addEventListener('load', onLoad);
      }
    }
  },
  true
); // Use capture phase to intercept before default handler

// Patch HTMLImageElement.src setter to prevent empty/null/undefined URLs
// This prevents localhost:3000 errors when profile pictures are missing
const originalSrcDescriptor = Object.getOwnPropertyDescriptor(
  HTMLImageElement.prototype,
  'src'
);
if (originalSrcDescriptor && originalSrcDescriptor.set) {
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    set(value: string) {
      // Only set src if value is truthy and not 'null' string
      if (value && value !== 'null' && value !== 'undefined') {
        originalSrcDescriptor.set!.call(this, value);
      }
      // Silently ignore empty/null/undefined values
    },
    ...(originalSrcDescriptor.get && {
      get(this: HTMLImageElement): string {
        // lib.dom types the getter's return as any — normalize to string
        return String(originalSrcDescriptor.get!.call(this));
      },
    }),
    configurable: true,
  });
}

// Application initialization
async function init(): Promise<void> {
  try {
    // Initialize crash logging FIRST (before anything else can fail)
    await CrashLogger.init();

    // Initialize i18n (language setting + catalog preloading) before any UI
    await initI18n();

    // Tabs component: collapse overflowing tab rows into a dropdown
    // (global watcher — one install covers v1, v2 and every addon).
    Tabs.install();

    // Initialize the main application
    const app = new App();
    await app.initialize();

    // Remove loading screen
    const loadingElement = document.getElementById('loading');
    if (loadingElement) {
      loadingElement.remove();
    }

    // Log ready message with username
    const systemLogger = SystemLogger.getInstance();
    const authService = AuthService.getInstance();
    const currentUser = authService.getCurrentUser();

    if (currentUser) {
      const profileService = UserProfileService.getInstance();
      const username = profileService.getUsername(currentUser.pubkey);
      systemLogger.info('Main', `NoorNote ready for user: ${username}`);
    } else {
      systemLogger.info('Main', 'NoorNote ready');
    }
  } catch (error) {
    console.error('Failed to initialize Noornote:', error);

    // Show error message to user
    const appElement = document.getElementById('app');
    if (appElement) {
      appElement.innerHTML = `
        <div class="error-screen">
          <h2>Failed to load Noornote</h2> <!-- i18n-ok: pre-i18n boot error screen -->
          <p>Please refresh the page to try again.</p> <!-- i18n-ok -->
          <button data-action="reload-app">Refresh</button> <!-- i18n-ok -->
        </div>
      `;
      appElement
        .querySelector('button[data-action="reload-app"]')
        ?.addEventListener('click', () => reloadApp());
    }
  }
}

// Start the application when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  void init();
}
