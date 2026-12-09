/**
 * NostrTransport - NDK Wrapper
 * Central transport layer for all Nostr relay communication
 *
 * Purpose: Abstracts NDK to provide unified relay access for Orchestrators
 * Used by: OrchestrationsRouter exclusively (no direct Component access)
 */

import NDK, {
  NDKEvent,
  NDKRelaySet,
  NDKSubscription,
  NDKSubscriptionCacheUsage,
  normalizeRelayUrl,
  NDKRelayStatus,
  type NDKCacheAdapter,
  type NDKFilter,
  type NDKRelay,
  type NostrEvent,
} from '@nostr-dev-kit/ndk';
// NDK ships a ready signature-verification worker. ?worker&inline base64-embeds
// it into the bundle so it also loads under file:// (Electron/Capacitor), where
// a separate worker chunk URL would break.
import SigVerificationWorker from '@nostr-dev-kit/ndk/workers/sig-verification?worker&inline';
import NDKCacheDexie, {
  db as ndkCacheDb,
  type NDKCacheAdapterDexieOptions,
} from '@nostr-dev-kit/ndk-cache-dexie';
import { RelayConfig } from '../RelayConfig';
import { SystemLogger } from '../SystemLogger';
import { RelayHealthMonitor } from '../RelayHealthMonitor';
import { RelayRateLimitGuard, RATE_LIMIT_RE } from './RelayRateLimitGuard';
import { installSharedRelaySockets } from './SharedRelaySocket';
import { TypedEventBus } from '../../core/TypedEventBus';
import { PlatformService } from '../PlatformService';
import { diagLog } from '../DiagnosticLogger';

export interface SubscriptionCallbacks {
  onEvent: (event: NostrEvent, relay: string) => void;
  onEose?: () => void;
}

/** Dev diagnostics: one live subscription as reported by DevLoadMonitor. */
export interface LiveSubSnapshot {
  subId: string;
  relays: string[];
  kinds: string;
}

interface SubCloser {
  close: () => void;
}

/** Stored args of a live subscription — needed to re-issue it after a
 *  reconnect (NDK does NOT replay subscriptions on reconnect; a live sub
 *  whose socket dropped stays dead until re-created). */
interface LiveSubscription {
  closer: SubCloser;
  relays: string[];
  filters: NDKFilter[];
  callback: (event: NostrEvent, relay: string) => void;
  onEose?: () => void;
}

/**
 * Get NDK cache configuration from localStorage
 * Returns default values if not configured
 * Desktop (Electron): Large cache sizes for better performance
 * Web/Phone: Smaller cache sizes to reduce memory usage
 */
/** One-time migration: delete old Dexie DB if schema is incompatible with NDK v3 */
const NDK_CACHE_VERSION_KEY = 'ndk_cache_version';
const NDK_CACHE_VERSION = 3;
if (typeof indexedDB !== 'undefined') {
  const currentVersion = parseInt(
    localStorage.getItem(NDK_CACHE_VERSION_KEY) || '0'
  );
  if (currentVersion < NDK_CACHE_VERSION) {
    indexedDB.deleteDatabase('noornote');
    localStorage.setItem(NDK_CACHE_VERSION_KEY, String(NDK_CACHE_VERSION));
  }
}

function getNDKCacheConfig(): NDKCacheAdapterDexieOptions {
  const STORAGE_KEY = 'ndk_cache_config';
  const platform = PlatformService.getInstance();
  const isDesktop = platform.isDesktop;

  // Desktop: Large caches for performance
  // Web/Phone: Smaller caches for memory efficiency
  const DEFAULT_CONFIG = isDesktop
    ? {
        profileCacheSize: 10000,
        zapperCacheSize: 200,
        nip05CacheSize: 500,
        eventCacheSize: 10000,
        eventTagsCacheSize: 20000,
        saveSig: false,
      }
    : {
        profileCacheSize: 5000,
        zapperCacheSize: 100,
        nip05CacheSize: 500,
        eventCacheSize: 5000,
        eventTagsCacheSize: 10000,
        saveSig: false,
      };

  // Only read custom config on Desktop (Web/Phone don't have settings UI)
  if (!isDesktop) {
    return { dbName: 'noornote', ...DEFAULT_CONFIG };
  }

  const stored = localStorage.getItem(STORAGE_KEY);
  if (!stored) {
    return { dbName: 'noornote', ...DEFAULT_CONFIG };
  }

  try {
    // CacheSettingsSection-persisted overrides (own storage format)
    const config = JSON.parse(stored) as Record<string, unknown>;
    return {
      dbName: 'noornote',
      ...DEFAULT_CONFIG,
      ...config,
    } as NDKCacheAdapterDexieOptions;
  } catch {
    return { dbName: 'noornote', ...DEFAULT_CONFIG };
  }
}

function relayHost(url: string): string | null {
  try {
    // URL.hostname drops the [] around IPv6 literals
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Feed relay CLOSED reasons into the rate-limit guard. NDK emits 'closed'
 * (relay, reason) on the subscription when a relay sends a CLOSED message
 * (e.g. "rate-limited: ...") — defensive attach so an emitter mismatch can
 * never break subscription creation.
 */
function attachClosedListener(ndkSub: NDKSubscription): void {
  try {
    const emitter = ndkSub as unknown as {
      on?: (
        event: string,
        cb: (relay: unknown, reason: string) => void
      ) => void;
    };
    emitter.on?.('closed', (relay, reason) => {
      const url =
        relay && typeof relay === 'object' && 'url' in relay
          ? String((relay as { url: unknown }).url)
          : '';
      if (url && typeof reason === 'string' && RATE_LIMIT_RE.test(reason)) {
        RelayRateLimitGuard.getInstance().observeRateLimitSignal(
          url,
          'closed',
          reason
        );
      }
    });
  } catch {
    /* ignore — guard is advisory */
  }
}

/**
 * True for hostnames pointing at loopback, LAN, link-local or IPv6 ULA space.
 * A public page must never open a WebSocket to these on the strength of an
 * untrusted event (a relay URL from another user's kind:10002 / kind:10050),
 * because it would make the visitor's browser probe their own local network.
 */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost'))
    return true;
  if (h.includes(':')) {
    // IPv6 literal: loopback, unique-local (fc00::/7), link-local (fe80::/10)
    return (
      h === '::1' ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('fe80')
    );
  }
  return (
    h.startsWith('127.') ||
    h === '0.0.0.0' ||
    h.startsWith('192.168.') ||
    h.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    h.startsWith('169.254.')
  );
}

/**
 * Two guards, applied to every relay set before it reaches NDK:
 *
 * 1. Mixed-content: on an HTTPS page `new WebSocket('ws://…')` throws a
 *    SecurityError SYNCHRONOUSLY. Inside NDK's fetchEvents Promise.all that abort
 *    aborts the whole fetch, so a single ws:// relay in an author's kind:10002
 *    outbox left the timeline empty on the web (never locally, where file://-served
 *    Electron has no mixed-content rule). Strip ws:// when on HTTPS.
 *
 * 2. Local-network probe: relay URLs sourced from other users' relay-list events
 *    (kind:10002 / DM inbox kind:10050) can point at private space, e.g.
 *    `wss://192.168.0.104`. Opening a socket there makes the visitor's browser hit
 *    a device on THEIR own LAN. Block private/loopback/link-local hosts — except
 *    the user's OWN configured relays (the local TEST relay must keep working).
 */
function secureRelays(relays: string[]): string[] {
  const onHttps =
    typeof location !== 'undefined' && location.protocol === 'https:';

  let allowed: Set<string>;
  try {
    const cfg = RelayConfig.getInstance();
    const own = [
      ...cfg.getAllRelays().map(r => r.url),
      cfg.loadLocalRelaySettings().url,
    ];
    allowed = new Set(own.map(relayHost).filter((h): h is string => !!h));
  } catch {
    allowed = new Set();
  }

  return relays.filter(url => {
    if (onHttps && url.toLowerCase().startsWith('ws://')) return false;
    const host = relayHost(url);
    if (host && isPrivateHost(host) && !allowed.has(host)) return false;
    return true;
  });
}

// Bound the NDK relay pool. Per-author outbound discovery (stats, reactions,
// reposts, profile feeds) connects to every author's NIP-65 relays and NDK keeps
// them open forever — browsing piles up 170+ sockets until the browser's WS
// ceiling is hit and the feed can no longer connect (empty ProfileView). We keep
// the core relays + any relay an active subscription needs, and prune the rest
// past this cap. See docs/todos/timeline-component-modularization.md.
const MAX_POOL_RELAYS = 32;

export class NostrTransport {
  private static instance: NostrTransport;
  private ndk: NDK;
  private ndkConnected: boolean = false;
  private relayConfig: RelayConfig;
  private systemLogger: SystemLogger;
  private eventBus: TypedEventBus;
  private subscriptions: Map<string, LiveSubscription> = new Map();
  /** One-shot fetch accounting (DevLoadMonitor): active in-flight REQs,
   * start timestamps of the recent window (pruned on read — no timer), the
   * peak concurrent REQs (resettable per measurement phase) and the callers
   * currently in flight (parallel array — HUD "by:" line). */
  private fetchActivity = {
    active: 0,
    peak: 0,
    startTimes: [] as number[],
    callers: [] as string[],
  };
  /** In-flight one-shot fetches with their abort handles — focus-scoped:
   * a focus change/leave discards the old view's data, so its in-flight
   * fetches are stopped instead of draining for seconds after leave. */
  private readonly inflightFetches = new Set<() => void>();
  private poolPruneInterval: ReturnType<typeof setInterval> | null = null;
  /** Relays each event was seen on (received from / published to) this session.
   *  Bounded, insertion-ordered — oldest entry evicted past the cap to keep the
   *  WebView's memory footprint fixed (IndexedDB eviction sensitivity). */
  private seenOnRelays: Map<string, Set<string>> = new Map();
  private static readonly SEEN_ON_MAX_ENTRIES = 5000;

  private constructor() {
    this.relayConfig = RelayConfig.getInstance();
    this.systemLogger = SystemLogger.getInstance();
    this.eventBus = TypedEventBus.getInstance();

    // Route relay sockets through the multiplexer SharedWorker in browsers so
    // all tabs share one WebSocket per relay (browser socket-budget guard).
    // No-op on Electron/Capacitor and where SharedWorker is unavailable.
    installSharedRelaySockets();

    // Initialize NDK with Dexie cache (using config from localStorage)
    const cacheConfig = getNDKCacheConfig();
    this.ndk = new NDK({
      explicitRelayUrls: secureRelays(this.relayConfig.getReadRelays()),
      cacheAdapter: new NDKCacheDexie(
        cacheConfig
      ) as unknown as NDKCacheAdapter,
      enableOutboxModel: false, // Disable for now, can enable later for performance
      autoConnectUserRelays: false, // We manage relays explicitly via RelayConfig
      // Drop events whose created_at lies further ahead than this (seconds).
      // Guards against relays/authors publishing with manipulated future
      // timestamps that would otherwise pin themselves to the top of every
      // feed. 300s = generous clock-skew tolerance for mobile clients.
      futureTimestampGrace: 300,
    });

    // Offload schnorr signature verification to a Web Worker so it never blocks
    // the main thread (NDK verifies every incoming event). Setting the worker
    // flips NDK to async verification; invalid sigs surface via 'event:invalid-sig'
    // instead of a sync return. If the worker can't start, NDK falls back to
    // main-thread verification on its own.
    try {
      this.ndk.signatureVerificationWorker = new SigVerificationWorker();
      this.ndk.on('event:invalid-sig', (event: NDKEvent, relay?: NDKRelay) => {
        // NDK already drops the event and adjusts that relay's trust ratio; we
        // only record it for diagnostics.
        console.debug(
          '[NostrTransport] invalid signature',
          event.id,
          relay?.url
        );
        diagLog('relays', 'invalid_signature', {
          eventId: event.id,
          relay: relay?.url,
        });
      });
    } catch (err) {
      console.debug(
        '[NostrTransport] sig-verification worker unavailable, using main thread',
        err
      );
    }

    // NIP-42 relay AUTH, scoped to the user's OWN relays. Without a policy NDK
    // silently ignores AUTH challenges, which made every auth-gated relay
    // (paid relays, private relays) refuse reads AND writes with
    // "auth-required" while showing up as generic relay errors. We only ever
    // authenticate against relays from the user's own read/write list (checked
    // at challenge time, so per-author outbound discovery relays never receive
    // the user's npub). Signing goes exclusively through AuthService — the
    // main NDK instance never gets a signer.
    this.ndk.relayAuthDefaultPolicy = (relay: NDKRelay, challenge: string) =>
      this.handleRelayAuth(relay, challenge);

    // Relay-friendly rate-limit guard: NOTICE/CLOSED throttle detection,
    // reconnect-storm breaker, REQ accounting (see RelayRateLimitGuard).
    // A manual disconnect() is respected by NDK (no auto-reconnect), so the
    // guard's storm breaker can actually stop an instant-reconnect loop.
    RelayRateLimitGuard.getInstance().setTransportHooks(
      url => {
        const relay = this.ndk.pool.relays.get(url);
        if (relay && relay.status !== NDKRelayStatus.CONNECTED) {
          void relay.connect();
        }
      },
      url => {
        const relay = this.ndk.pool.relays.get(url);
        if (relay && relay.status === NDKRelayStatus.CONNECTED) {
          relay.disconnect();
        }
      }
    );

    // Interface-switch relay sweep (v1↔v2, instant — no reload): shed the
    // other interface's fetch-scoped relay connections + their NDK monitor
    // intervals (see sweepTransientRelays). Boot emissions are no-ops (the
    // pool only holds core relays there).
    this.eventBus.on('settings:focus-ui-changed', () => {
      this.sweepTransientRelays();
    });
    // Load/Connect on Focus: a focus change discards the old view's data —
    // stop its in-flight one-shot fetches instead of letting them drain
    // (the new surface's fetches start after this event and are unaffected).
    this.eventBus.on('focus:domain-focused', () => {
      this.abortFocusScopedFetches();
    });

    this.systemLogger.info('NostrTransport', 'Transport ready');

    // Socket-recovery lifecycle (see recoverConnections): browsers keep
    // half-open WebSockets after system suspend / network switches, and NDK
    // only notices once its own writes fail. Wire the recovery triggers.
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.recoverConnections('online');
      });
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) {
            this.hiddenAt = Date.now();
          } else {
            const hiddenMs = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
            this.hiddenAt = null;
            // Only recover after a meaningful background stay — quick tab
            // switches must not churn healthy sockets.
            if (hiddenMs > 30_000) {
              this.recoverConnections('visible');
            }
          }
        });
      }
    }
  }

  /** Throttle + bookkeeping for socket-recovery passes. */
  private lastRecoveryAt = 0;
  private hiddenAt: number | null = null;
  private static readonly RECOVERY_THROTTLE_MS = 30_000;
  /** Per-relay cooldown between recovery rebuilds — bursty triggers (online
   *  + visibility flapping) must not hammer the same relay. */
  private recoveryRebuiltAt: Map<string, number> = new Map();
  private static readonly PER_RELAY_RECOVERY_COOLDOWN_MS = 5 * 60_000;

  /**
   * Half-open socket recovery: after system suspend (laptop lid, Android
   * background) or a network switch, sockets can report CONNECTED while the
   * peer is long gone — NDK's own reconnect only fires when IT notices the
   * drop, which may never happen for a silently dead socket.
   *
   * IMPORTANT (corrects an earlier wrong comment): NDK 3.0.3 does NOT
   * re-establish subscriptions on reconnect — a live subscription whose
   * socket dropped stays dead (zombie) until re-created. The transport
   * handles that via `resubscribeLiveSubsForRelay` on every relay 'connect'
   * event, which also covers these recovery rebuilds.
   *
   * A rebuild pass disconnect+connects only relays that are (a) CONNECTED,
   * (b) not in rate-limit backoff (never hammer a relay that is already
   * throttling us), and (c) outside their per-relay cooldown — so bursty
   * triggers (online + visibility flapping) cannot produce the
   * "75 reconnects per hour" signature relays ban for. Triggered on
   * `online` and on tab-visible-after->30s, throttled to one pass per 30s.
   */
  public recoverConnections(reason: 'online' | 'visible'): void {
    const now = Date.now();
    if (now - this.lastRecoveryAt < NostrTransport.RECOVERY_THROTTLE_MS) {
      return;
    }
    this.lastRecoveryAt = now;

    const guard = RelayRateLimitGuard.getInstance();
    let rebuilt = 0;
    for (const relay of this.ndk.pool.relays.values()) {
      if (relay.status !== NDKRelayStatus.CONNECTED) continue;
      if (guard.isBackedOff(relay.url)) continue;
      const lastRebuild = this.recoveryRebuiltAt.get(relay.url) ?? 0;
      if (now - lastRebuild < NostrTransport.PER_RELAY_RECOVERY_COOLDOWN_MS) {
        continue;
      }
      this.recoveryRebuiltAt.set(relay.url, now);
      try {
        relay.disconnect();
        void relay.connect();
        rebuilt++;
      } catch (err) {
        diagLog('relays', 'Socket recovery reconnect failed (non-fatal)', {
          relay: relay.url,
          error: String(err),
        });
      }
    }

    // Prune stale cooldown bookkeeping so the map tracks the live pool only.
    if (this.recoveryRebuiltAt.size > 64) {
      this.recoveryRebuiltAt.forEach((at, url) => {
        if (now - at > 30 * 60_000) this.recoveryRebuiltAt.delete(url);
      });
    }

    if (rebuilt > 0) {
      diagLog('relays', `Socket recovery pass (${reason})`, { rebuilt });
      this.systemLogger.info(
        'NostrTransport',
        `Rebuilt ${rebuilt} relay connection(s) after ${reason}`
      );
    }
  }

  // Shared promise prevents multiple parallel connect attempts
  private connectPromise: Promise<void> | null = null;

  /**
   * Ensure NDK is connected to relays (lazy connection)
   * Uses shared promise so parallel callers wait on the same connection attempt
   */
  private async ensureConnected(): Promise<void> {
    if (this.ndkConnected) {
      return;
    }

    // Reuse existing connection attempt if in progress
    if (this.connectPromise) {
      return this.connectPromise;
    }

    // Start new connection attempt
    this.connectPromise = this.doConnect();
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    this.systemLogger.info('NostrTransport', 'Connecting to relays...');

    await this.ndk.connect(3000);

    const connectedRelays = Array.from(this.ndk.pool.relays.values()).filter(
      relay => relay.status >= NDKRelayStatus.CONNECTED
    );

    this.ndkConnected = true;

    // Setup listeners for relay disconnect events
    this.setupRelayEventListeners();

    // Periodically prune the relay pool so per-author outbound discovery can't grow
    // it without bound and exhaust the browser's WebSocket ceiling (connection-bloat fix).
    if (!this.poolPruneInterval) {
      this.poolPruneInterval = setInterval(() => this.pruneRelayPool(), 12000);
    }

    diagLog('relays', 'NDK connected', {
      connected: connectedRelays.length,
      total: this.ndk.pool.relays.size,
    });

    if (connectedRelays.length > 0) {
      this.systemLogger.success(
        'NostrTransport',
        `Connected to ${connectedRelays.length} of ${this.ndk.pool.relays.size} relays`
      );
    } else {
      this.systemLogger.info(
        'NostrTransport',
        'Relays connecting in background...'
      );
    }
  }

  /**
   * Keep the relay pool bounded. Core relays (read + aggregators) and any relay an
   * active subscription depends on are always kept; the rest — transient per-author
   * outbound relays from one-off fetches — are disconnected + removed once the pool
   * exceeds MAX_POOL_RELAYS. Best-effort.
   */
  private pruneRelayPool(): void {
    try {
      const pool = this.ndk.pool;
      if (pool.relays.size <= MAX_POOL_RELAYS) return;
      const closed = this.closeNonCoreRelays(
        pool.relays.size - MAX_POOL_RELAYS
      );
      if (closed > 0) {
        diagLog('relays', 'Pruned outbound relays from pool', {
          closed,
          poolSize: pool.relays.size,
        });
      }
    } catch {
      // best-effort
    }
  }

  /**
   * Interface-switch relay sweep (v1↔v2, instant — no reload): the previous
   * interface's fetches connect per-author/outbox relays the other interface
   * never touches on a clean boot. Each such connection carries two NDK
   * monitor intervals (wsStateMonitor + sleepDetector) that linger as switch
   * relics — the pool stays under MAX_POOL_RELAYS, so the periodic prune
   * never fires for them. Close every non-core relay on a switch; each
   * interface reconnects what it actually needs. A delayed second pass
   * catches fetches still in flight at switch time.
   */
  private sweepTransientRelays(): void {
    const closed = this.closeNonCoreRelays();
    if (closed > 0) {
      diagLog('relays', 'Interface-switch relay sweep', { closed });
    }
    setTimeout(() => {
      const late = this.closeNonCoreRelays();
      if (late > 0) {
        diagLog('relays', 'Interface-switch relay sweep (late pass)', {
          closed: late,
        });
      }
    }, 4000);
  }

  /**
   * Disconnect + remove every pool relay outside the keep-set (core relays
   * + relays an active subscription depends on). Closes at most `maxClose`
   * relays when given (bounded prune); unlimited otherwise. Returns the
   * number of closed relays.
   */
  private closeNonCoreRelays(maxClose: number = Infinity): number {
    const pool = this.ndk.pool;
    const relays = pool.relays;
    const norm = (u: string) => u.replace(/\/+$/, '').toLowerCase();
    const keep = new Set<string>();
    [
      ...this.relayConfig.getReadRelays(),
      ...this.relayConfig.getAggregatorRelays(),
    ].forEach(u => keep.add(norm(u)));
    // Never prune a relay an active subscription is using.
    this.subscriptions.forEach(sub =>
      sub.relays.forEach(u => keep.add(norm(u)))
    );

    let closed = 0;
    for (const url of [...relays.keys()]) {
      if (closed >= maxClose) break;
      if (keep.has(norm(url))) continue;
      const relay = relays.get(url);
      // disconnect() leaves a pending reconnect timer running, so an evicted
      // relay keeps reconnecting forever. Clear it first.
      relay?.connectivity?.resetReconnectionState?.();
      relay?.disconnect();
      pool.removeRelay(url);
      closed++;
    }
    return closed;
  }

  /**
   * Setup listeners for NDK relay events (disconnect, connect, notice)
   * Forwards events to TypedEventBus for ConnectivityService. Feeds the
   * RelayRateLimitGuard: NOTICEs with throttle wording start backoff,
   * connect events feed the reconnect-storm window, and every successful
   * connect re-issues live subscriptions that include this relay (NDK does
   * NOT replay subscriptions on reconnect — see LiveSubscription).
   */
  private setupRelayEventListeners(): void {
    const setupRelayListeners = (relay: NDKRelay): void => {
      const guard = RelayRateLimitGuard.getInstance();
      relay.on('notice', (notice: string) => {
        if (typeof notice === 'string' && RATE_LIMIT_RE.test(notice)) {
          guard.observeRateLimitSignal(relay.url, 'notice', notice);
        }
      });
      relay.on('disconnect', () => {
        diagLog('relays', 'Relay disconnected', { url: relay.url });
        this.eventBus.emit('relay:error', { url: relay.url });
      });
      relay.on('connect', () => {
        diagLog('relays', 'Relay connected', { url: relay.url });
        guard.observeConnect(relay.url);
        this.resubscribeLiveSubsForRelay(relay.url);
        this.eventBus.emit('relay:connected', { url: relay.url });
      });
    };

    // Setup listeners for existing relays
    this.ndk.pool.relays.forEach(setupRelayListeners);

    // Listen for new relays added to pool
    this.ndk.pool.on('relay:connect', (relay: NDKRelay) => {
      this.eventBus.emit('relay:connected', { url: relay.url });
      setupRelayListeners(relay);
    });

    this.ndk.pool.on('relay:disconnect', (relay: NDKRelay) => {
      this.eventBus.emit('relay:error', { url: relay.url });
    });
  }

  /**
   * Re-issue every live subscription that includes the given relay. NDK does
   * not replay subscriptions after a reconnect — without this, live DM /
   * notification / SNV-stats streams silently die on socket drops (the
   * visibility-refresh workaround was previously doing this job by accident).
   */
  private resubscribeLiveSubsForRelay(relayUrl: string): void {
    const stale: Array<[string, LiveSubscription]> = [];
    this.subscriptions.forEach((sub, subId) => {
      if (sub.relays.includes(relayUrl)) stale.push([subId, sub]);
    });
    for (const [subId, sub] of stale) {
      try {
        sub.closer.close();
      } catch {
        /* ignore */
      }
      this.subscriptions.delete(subId);
      void this.subscribeLive(
        sub.relays,
        sub.filters,
        subId,
        sub.callback,
        sub.onEose
      );
    }
  }

  public static getInstance(): NostrTransport {
    if (!NostrTransport.instance) {
      NostrTransport.instance = new NostrTransport();
    }
    return NostrTransport.instance;
  }

  /**
   * Connect to a specific relay and wait until connected
   * Use this for external relays (like NWC) before publishing
   */
  public async connectToRelay(
    url: string,
    timeoutMs: number = 5000
  ): Promise<boolean> {
    await this.ensureConnected();

    // Check if relay is already connected
    const existingRelay = this.ndk.pool.relays.get(url);
    if (existingRelay && existingRelay.status === NDKRelayStatus.DISCONNECTED) {
      return true;
    }

    // Add relay to pool and connect
    const relay = this.ndk.pool.getRelay(url, true); // true = create if not exists

    if (!relay) {
      this.systemLogger.warn('NostrTransport', `Relay unavailable: ${url}`);
      return false;
    }

    // If already connected, return immediately
    if (relay.status >= NDKRelayStatus.CONNECTED) {
      return true;
    }

    // Wait for connection with timeout
    return new Promise<boolean>(resolve => {
      const timeout = setTimeout(() => {
        this.systemLogger.warn('NostrTransport', `Relay timeout: ${url}`);
        resolve(false);
      }, timeoutMs);

      const onConnect = () => {
        clearTimeout(timeout);
        relay.off('connect', onConnect);
        resolve(true);
      };

      relay.on('connect', onConnect);

      // Trigger connection if not already connecting
      if (relay.status === NDKRelayStatus.DISCONNECTING) {
        // 0 = DISCONNECTED
        void relay.connect();
      }
    });
  }

  /**
   * Subscribe to events from relays
   * Returns a subscription wrapper with unsub() method
   *
   * NDK handles:
   * - Automatic signature verification
   * - Relay connection management
   * - Event deduplication
   */
  public async subscribe(
    relays: string[],
    filters: NDKFilter[],
    callbacks: SubscriptionCallbacks
  ): Promise<SubCloser> {
    await this.ensureConnected();

    relays = secureRelays(relays);

    const startTime = Date.now();
    let hasReceivedEvent = false;

    RelayRateLimitGuard.getInstance().countRequest(relays);

    // Subscribe using NDK
    const ndkSub = this.ndk.subscribe(
      filters,
      {
        relayUrls: relays,
        closeOnEose: false, // Keep subscription open for streaming
      },
      {
        onEvent: (ndkEvent, relay) => {
          // Track successful connection and latency on first event
          if (!hasReceivedEvent) {
            hasReceivedEvent = true;
            const latency = Date.now() - startTime;
            this.eventBus.emit('relay:connected', {
              url: relay?.url || '',
              latency,
            });
          }

          // NDK already verified signature - just forward the event
          const rawEvent = ndkEvent.rawEvent();
          callbacks.onEvent(rawEvent, relay?.url || '');
        },
        onEose: () => {
          // EOSE indicates successful connection
          if (!hasReceivedEvent) {
            const latency = Date.now() - startTime;
            this.eventBus.emit('relay:connected', {
              url: relays[0] || '',
              latency,
            });
          }
          callbacks.onEose?.();
        },
      }
    );

    // Relay CLOSED messages (e.g. "rate-limited: ...") feed the backoff guard.
    attachClosedListener(ndkSub);

    // Return wrapper that implements SubCloser interface
    return {
      close: () => ndkSub.stop(),
    };
  }

  /**
   * Fetch events from relays (one-time query)
   * Returns deduplicated events with relay tracking information
   *
   * NDK handles:
   * - Automatic deduplication
   * - Signature verification
   * - Concurrency management
   * - Relay connection pooling
   *
   * Note: For NIP-50 search queries (filters with 'search' field),
   * NDK's fetchEvents doesn't support custom filter fields.
   * Use raw WebSocket subscription instead.
   */
  public async fetch(
    relays: string[],
    filters: NDKFilter[],
    timeout: number = 5000,
    skipCache: boolean = false,
    caller: string = ''
  ): Promise<NostrEvent[]> {
    return this.tracked(
      this.fetchCore(relays, filters, timeout, skipCache, caller).then(
        r => r.events
      ),
      caller
    );
  }

  /**
   * Fetch with timeout telemetry: identical to {@link fetch}, but reports
   * whether an empty result came from the hard timeout instead of a clean
   * EOSE-empty answer. A timeout is NOT proof that the relays carry nothing —
   * the NDK subscription keeps running in the background and late-arriving
   * events still land in the NDK cache. Callers use this to pick the right
   * retry strategy (QuoteOrchestrator quote recovery).
   */
  public async fetchWithMeta(
    relays: string[],
    filters: NDKFilter[],
    timeout: number = 5000,
    skipCache: boolean = false,
    caller: string = ''
  ): Promise<{ events: NostrEvent[]; timedOut: boolean }> {
    return this.tracked(
      this.fetchCore(relays, filters, timeout, skipCache, caller),
      caller
    );
  }

  /**
   * Local-only cache query (instant cache paint): reads the NDK Dexie
   * cache (IndexedDB) WITHOUT touching the network — no relay RTT, no EOSE
   * wait. This is what lets the timeline paint instantly from previously
   * cached notes while the network fetch runs in the background.
   *
   * The Dexie adapter is push-style: `query()` resolves with [] and delivers
   * matches via `subscription.eventReceived`. A minimal subscription shim
   * collects them (dedup by id). Filter handling (authors+kind indexes,
   * since/until matching, per-filter limit) lives inside the adapter.
   *
   * Returns [] when there is no cache adapter or the query fails — callers
   * fall back to the normal network path unchanged.
   */
  public async fetchFromCache(filters: NDKFilter[]): Promise<NostrEvent[]> {
    const adapter = this.ndk.cacheAdapter as NDKCacheAdapter | undefined;
    if (!adapter || typeof adapter.query !== 'function') return [];

    const collected: NostrEvent[] = [];
    const seen = new Set<string>();
    const shim = {
      filters,
      pool: this.ndk.pool,
      eventReceived: (event: NostrEvent): void => {
        if (event?.id && !seen.has(event.id)) {
          seen.add(event.id);
          collected.push(event);
        }
      },
    };

    try {
      await adapter.query(
        shim as unknown as Parameters<NDKCacheAdapter['query']>[0]
      );
    } catch (error) {
      console.debug('[NostrTransport] cache query failed:', error);
      return [];
    }
    return collected;
  }

  /**
   * Shared core of fetch/fetchWithMeta. Never throws — errors (including the
   * internal 'Fetch timeout' rejection) are logged and reported through the
   * `timedOut` flag, preserving the historic fetch() contract of returning [].
   */
  private async fetchCore(
    relays: string[],
    filters: NDKFilter[],
    timeout: number,
    skipCache: boolean,
    caller: string
  ): Promise<{ events: NostrEvent[]; timedOut: boolean }> {
    try {
      await this.ensureConnected();

      relays = secureRelays(relays);

      // Check if this is a NIP-50 search query (has 'search' field)
      const hasSearchField = filters.some(
        f => (f as NDKFilter & { search?: string }).search !== undefined
      );

      if (hasSearchField) {
        const events = await this.fetchWithSearch(relays, filters, timeout);
        return { events, timedOut: false };
      }

      // Ensure all relay URLs are in the NDK pool (NDK won't connect to unknown relays via relayUrls)
      // Similar to nostr-tools SimplePool.ensureRelay() — connection happens in parallel with fetch
      for (const url of relays) {
        if (!this.ndk.pool.relays.get(url)) {
          // temporary=true: transient relays (author-outbound, search) auto-remove
          // after 30s idle instead of living in the pool forever and being
          // reconnect-stormed (the cause of poolSize pegging at the cap → empty PV).
          // Only marks NOT-already-pooled relays; NDK never removes explicitRelayUrls.
          this.ndk.pool.getRelay(url, true, true);
        }
      }

      // Standard fetch using NDK (auto-dedupe, auto-verify)
      // Use ONLY_RELAY when skipCache is true (for relay-specific filtering)
      //
      // groupable is intentionally NOT disabled: NDK's grouping fingerprint
      // includes closeOnEose, so these one-shot fetches (closeOnEose:true) can
      // never merge with live subscriptions — they only coalesce with OTHER
      // one-shot fetches whose filter shapes match (values union, since/until
      // are fingerprint-exact). Concurrent UI bursts (timeline poll +
      // notifications refresh + thread stages) thus share REQs instead of each
      // firing one per relay — the burst pattern relays rate-limit on. Costs
      // at most the 10ms at-most groupable delay.
      //
      // This mirrors NDK's own fetchEvents internals (subscribe + dedup +
      // resolve on EOSE) — the only difference is that we keep the NDKSubscription
      // handle so a focus change can STOP the underlying REQ immediately
      // (abortFocusScopedFetches). On the timeout path the sub still keeps
      // running in the background on purpose: late-arriving events land in
      // the NDK cache (fetchWithMeta's documented contract).
      const guard = RelayRateLimitGuard.getInstance();
      guard.countRequest(relays);
      const collected = new Map<string, NDKEvent>();
      const processEvent = (event: NDKEvent): void => {
        const dedupKey = event.deduplicationKey();
        // First-wins (NDK's internal dedup() merge is not exported — the
        // winning variant difference is negligible for one-shot reads).
        if (!collected.has(dedupKey)) collected.set(dedupKey, event);
      };
      const fetchPromise = new Promise<Set<NDKEvent>>(resolve => {
        const sub = this.ndk.subscribe(filters, {
          relayUrls: relays,
          closeOnEose: true,
          cacheUsage: skipCache
            ? NDKSubscriptionCacheUsage.ONLY_RELAY
            : NDKSubscriptionCacheUsage.CACHE_FIRST,
          onEvents: (cached: NDKEvent[]) => cached.forEach(processEvent),
          onEvent: processEvent,
          onEose: () => resolve(new Set(collected.values())),
        });
        // Focus-scoped abort: stop the REQ and settle with whatever arrived.
        const unregister = this.registerInflight(() => {
          sub.stop();
          resolve(new Set(collected.values()));
        });
        sub.on('closed', unregister);
      });

      // Apply timeout to prevent indefinite hangs on disconnected relays
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Fetch timeout')), timeout);
      });

      const eventSet = await Promise.race([fetchPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);

      // Convert Set<NDKEvent> to Array<NostrEvent>
      const events = Array.from(eventSet).map(ndkEvent => {
        const rawEvent = ndkEvent.rawEvent();

        // Record which relays this event was received from (for "Seen on").
        this.recordSeenOn(
          rawEvent.id,
          Array.from(ndkEvent.onRelays || []).map(r => r.url)
        );

        return rawEvent;
      });

      diagLog('relays', 'Fetch OK', {
        caller,
        relayCount: relays.length,
        kinds: filters
          .map(f => f.kinds || f.ids?.map(() => 'id-lookup') || ['unknown'])
          .flat(),
        eventCount: events.length,
      });
      return { events, timedOut: false };
    } catch (error) {
      // A 'Fetch timeout' means our window expired while the NDK subscription
      // was still running — not that the relays are empty (see fetchWithMeta).
      const timedOut =
        error instanceof Error && error.message === 'Fetch timeout';
      diagLog('relays', 'Fetch failed', {
        caller,
        relayCount: relays.length,
        kinds: filters
          .map(f => f.kinds || f.ids?.map(() => 'id-lookup') || ['unknown'])
          .flat(),
        error: String(error),
        timedOut,
      });
      this.systemLogger.error(
        'NostrTransport',
        'Failed to fetch events from relays'
      );
      return { events: [], timedOut };
    }
  }

  /**
   * Fetch events with NIP-50 search support. Routes through directFetch (pooled
   * NDK subscriptions); NDK does serialize the `search` filter field.
   */
  private async fetchWithSearch(
    relays: string[],
    filters: NDKFilter[],
    timeout: number = 5000
  ): Promise<NostrEvent[]> {
    return this.fetchDirect(relays, filters, timeout, 'search');
  }

  /**
   * Clean, relay-only fetch over NDK's POOLED connections: one single-relay
   * subscription per relay, each pinned to its relay (relayUrls + exclusiveRelay)
   * with ONLY_RELAY + groupable:false. That gives EXACTLY what each relay returns
   * — no cache, no outbox expansion, no cross-subscription filter-merge bleed —
   * while REUSING the persistent per-relay socket (NDK multiplexes all REQs over
   * one socket per relay). The previous version opened a raw `new WebSocket` per
   * fetch, which accumulated until Chrome refused new sockets and every relay
   * errored in ~3ms → empty ProfileView (#2). Per-relay subs are required (not one
   * multi-relay sub) so NDK's per-id dedup can't distort per-relay counts, which
   * the frontier pagination depends on. NDK auto-verifies signatures.
   */
  private async directFetch(
    relays: string[],
    filters: NDKFilter[],
    timeout: number = 5000,
    caller: string = '',
    perRelayUntil?: Record<string, number>,
    waitForAll: boolean = false
  ): Promise<{
    events: NostrEvent[];
    perRelay: Record<
      string,
      { oldest: number | null; count: number; eosed: boolean }
    >;
  }> {
    relays = secureRelays(relays);
    // Passive health scoring (M5.2): fastest-first ordering so the fetch
    // quorum is reached by healthy relays instead of stalled stragglers;
    // penalized relays (≥3 failures, 0 successes in 15 min) go last.
    // perRelayUntil is URL-keyed — ordering cannot break pagination cursors.
    relays = RelayHealthMonitor.getInstance().sortByScore(relays);
    // REQ accounting: pagination rounds count per relay — PV deep scrolls are
    // exactly the burst profile the accounting should make visible.
    RelayRateLimitGuard.getInstance().countRequest(relays);
    const dbgStart = Date.now();
    // Per-relay outcome: oldest created_at (this relay's next loadMore cursor),
    // count (to detect exhaustion), eosed, plus state/ms for diagnostics. Each
    // relay pages its own history independently — a single global cursor let
    // sparse relays drag pagination back years and skip the dense middle.
    const perRelay: Record<
      string,
      {
        oldest: number | null;
        count: number;
        eosed: boolean;
        state: string;
        ms: number;
      }
    > = {};
    relays.forEach(u => {
      perRelay[u] = {
        oldest: null,
        count: 0,
        eosed: false,
        state: 'pending',
        ms: 0,
      };
    });

    // Pre-add each relay to NDK's pool so the single-relay subscriptions below
    // REUSE the shared per-relay socket instead of opening a new one.
    for (const url of relays) {
      // temporary=true: transient relays (PV outbound, search) auto-remove after
      // 30s idle instead of accumulating in the pool and being reconnect-stormed.
      if (!this.ndk.pool.relays.get(url))
        this.ndk.pool.getRelay(url, true, true);
    }

    const label = (u: string) => u.replace('wss://', '').replace(/\/$/, '');
    return new Promise(resolve => {
      const events = new Map<string, NostrEvent>();
      const subs: NDKSubscription[] = [];
      let settledRelays = 0;
      let done = false;
      // let (not const): assigned once below AFTER finish() captures it in a
      // closure — a const initializer at the assignment site would escape
      // finish's scope.
      // eslint-disable-next-line prefer-const
      let hardTimeoutId: ReturnType<typeof setTimeout> | undefined;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;

      // Quorum is a render trigger, not a stop: once a quorum of relays has
      // answered AND we have events, resolve after a short grace instead of
      // waiting on stragglers. The events-present guard keeps a genuinely empty
      // result waiting until the hard timeout, so we never flash empty early.
      const QUORUM = Math.max(1, Math.ceil(relays.length * 0.6));
      const GRACE_MS = 1000;

      // Focus-scoped abort handle: abortFocusScopedFetches calls finish(),
      // which stops all per-relay subs and settles with the partial result.
      const unregister = this.registerInflight(() => finish());
      const finish = () => {
        if (done) return;
        done = true;
        unregister();
        if (graceTimer) clearTimeout(graceTimer);
        if (hardTimeoutId) clearTimeout(hardTimeoutId);
        subs.forEach(s => {
          try {
            s.stop();
          } catch {
            /* ignore */
          }
        });
        diagLog('relays', 'Direct fetch OK', {
          caller,
          relayCount: relays.length,
          eventCount: events.size,
        });
        const breakdown = relays.map(u => {
          const r = perRelay[u]!;
          return `${label(u)}=${r.state}(${r.count}${r.ms ? `,${r.ms}ms` : ''})`;
        });
        // Persist the fetch outcome so a cold empty-PV is recoverable later
        // (diagLog — on web this lands in the IndexedDB ring buffer). poolSize
        // captures socket bloat; per-relay state shows "all relays errored" —
        // the #2 signature.
        diagLog('relays', 'direct-fetch', {
          caller,
          ms: Date.now() - dbgStart,
          total: events.size,
          quorum: `${QUORUM}/${relays.length}`,
          poolSize: this.ndk?.pool?.relays?.size ?? -1,
          relays: breakdown,
        });
        resolve({ events: Array.from(events.values()), perRelay });
      };

      if (relays.length === 0) {
        finish();
        return;
      }

      hardTimeoutId = setTimeout(() => {
        relays.forEach(u => {
          const r = perRelay[u]!;
          if (r.state === 'pending') {
            r.state = 'timeout';
            // Never answered within the budget — a request-level failure for
            // passive health scoring (M5.2).
            RelayHealthMonitor.getInstance().observeFailure(u);
          }
        });
        finish();
      }, timeout);

      const markSettled = (url: string, state: string) => {
        const r = perRelay[url]!;
        if (r.state !== 'pending') return; // already settled
        r.state = state;
        r.ms = Date.now() - dbgStart;
        // Passive health scoring (M5.2): EOSE with round-trip ms = success,
        // subscription error = failure.
        if (state === 'eosed') {
          RelayHealthMonitor.getInstance().observeSuccess(url, r.ms);
        } else {
          RelayHealthMonitor.getInstance().observeFailure(url);
        }
        settledRelays++;
        if (settledRelays >= relays.length) {
          finish(); // every relay answered — no reason to wait
          return;
        }
        // waitForAll callers (e.g. profile carousels fetching a few addressable
        // events) need completeness over speed: skip the quorum early-exit so a
        // slow-but-complete relay isn't cut off by fast-but-partial ones. Still
        // bounded by all-settled (above) and the hard timeout.
        if (
          !waitForAll &&
          settledRelays >= QUORUM &&
          events.size > 0 &&
          !graceTimer
        ) {
          graceTimer = setTimeout(finish, GRACE_MS);
        }
      };

      relays.forEach((relayUrl, i) => {
        const pr = perRelay[relayUrl]!;
        // Per-relay pagination: ask THIS relay for events older than its own
        // cursor; omit (initial load) → newest. -1 so the cursor note isn't refetched.
        const relayUntil = perRelayUntil ? perRelayUntil[relayUrl] : undefined;
        const relayFilters =
          relayUntil !== undefined
            ? filters.map(f => ({ ...f, until: relayUntil - 1 }))
            : filters;

        try {
          const sub = this.ndk.subscribe(relayFilters, {
            relayUrls: [relayUrl], // pin this relay → bypass outbox + reuse pooled socket
            cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY,
            groupable: false, // no filter-merge with other subscriptions
            exclusiveRelay: true, // drop events not from this relay (kills cross-sub bleed)
            closeOnEose: true,
            subId: `direct-${caller}-${i}`,
            onEvent: (
              ev: NDKEvent,
              _relay?: unknown,
              _sub?: unknown,
              fromCache?: boolean
            ) => {
              // Count ONLY fresh relay events. NDK's global dispatch also replays
              // cached events (from other subs' cache reads) whose seenOn includes
              // this relay; those would pollute the per-relay oldest/count that the
              // frontier pagination depends on (min(created_at) is wrecked by a few
              // stale outliers). ONLY_RELAY stops our own cache read, not the bus.
              if (fromCache) return;
              if (!ev.id) return;
              events.set(ev.id, ev as unknown as NostrEvent);
              pr.count++;
              if (
                ev.created_at !== undefined &&
                (pr.oldest === null || ev.created_at < pr.oldest)
              )
                pr.oldest = ev.created_at;
            },
            onEose: () => {
              pr.eosed = true;
              markSettled(relayUrl, 'eosed');
            },
          });
          subs.push(sub);
        } catch (_e) {
          markSettled(relayUrl, 'error');
        }
      });
    });
  }

  /**
   * One-shot relay-only fetch (raw WebSockets). Merged, deduped, signature-verified.
   * Used for NIP-50 search and any newest-N fetch over a known relay set.
   */
  public async fetchDirect(
    relays: string[],
    filters: NDKFilter[],
    timeout: number = 5000,
    caller: string = '',
    waitForAll: boolean = false
  ): Promise<NostrEvent[]> {
    return this.tracked(
      this.directFetch(
        relays,
        filters,
        timeout,
        caller,
        undefined,
        waitForAll
      ).then(r => r.events),
      caller
    );
  }

  /**
   * Per-relay paginated direct fetch. Each relay is queried for events older than
   * its own cursor in `perRelayUntil` (omit a relay → newest). Returns the merged
   * union plus, per relay, the oldest created_at seen (its next cursor), how many
   * it returned (to detect exhaustion) and whether it EOSE'd — so the caller can
   * page each relay independently and never skip the dense middle of a feed.
   */
  public async fetchDirectPaged(
    relays: string[],
    filters: NDKFilter[],
    perRelayUntil: Record<string, number>,
    timeout: number = 5000,
    caller: string = '',
    waitForAll: boolean = false
  ): Promise<{
    events: NostrEvent[];
    perRelay: Record<
      string,
      { oldest: number | null; count: number; eosed: boolean }
    >;
  }> {
    return this.tracked(
      this.directFetch(
        relays,
        filters,
        timeout,
        caller,
        perRelayUntil,
        waitForAll
      ),
      caller
    );
  }

  /**
   * Publish an event to relays.
   *
   * @param requiredRelayCount — if set, the returned promise resolves as soon as
   *   this many relays have ACKed. NDK keeps writing to the remaining relays in
   *   the background (no abort). Useful for latency-sensitive paths like NIP-17
   *   DMs where a single relay-ACK already guarantees deliverability while we
   *   still want maximum redundancy.
   * @param opts.bestEffort — marks a non-critical extra round (relay hints to
   *   the original author's outbox, fired AFTER the primary publish already
   *   succeeded). Best-effort failures are reported as a calm warn ("extra
   *   copies didn't arrive") instead of the scary "Publish failed" error, and
   *   do NOT emit `publish:failed-all` — the event is already out, and
   *   queueing it for retry would only produce duplicate copies.
   */
  public async publish(
    relays: string[],
    event: NostrEvent,
    requiredRelayCount?: number,
    opts?: { bestEffort?: boolean }
  ): Promise<Set<string>> {
    await this.ensureConnected();

    relays = secureRelays(relays);

    this.systemLogger.info(
      'NostrTransport',
      `Sending to ${relays.length} relays`
    );
    // Sound-events layer 4 (docs/todos/sound-events.md): every publish
    // funnels through here — fire-and-forget signal for the passive
    // publish tick (the sound service rate-limits; no listeners = no-op).
    this.eventBus.emit('relay:publish', { kind: event.kind ?? 0 });

    const ndkEvent = new NDKEvent(this.ndk, event);

    try {
      // Publish to specified relays with timeout
      const relaySet = new NDKRelaySet(
        new Set(relays.map(url => this.ndk.pool.getRelay(url)).filter(Boolean)),
        this.ndk
      );
      const publishPromise = ndkEvent.publish(
        relaySet,
        10000,
        requiredRelayCount
      );

      const publishedRelays = await publishPromise;

      const successful = publishedRelays.size;
      const failed = relays.length - successful;

      // Passive health scoring (M5.2): ACKs are successes. Non-ACKed relays
      // only count as failures on a FULL broadcast (no requiredRelayCount) —
      // with a quorum threshold NDK keeps writing to the remaining relays in
      // the background, so "not yet ACKed" is not "failed" there.
      const ackedUrls = new Set(
        Array.from(publishedRelays).map(relay => relay.url)
      );
      const health = RelayHealthMonitor.getInstance();
      publishedRelays.forEach(relay => {
        this.eventBus.emit('relay:connected', { url: relay.url });
        health.observeSuccess(relay.url);
      });
      if (requiredRelayCount === undefined) {
        relays.forEach(url => {
          if (!ackedUrls.has(url)) {
            health.observeFailure(url);
          }
        });
      }

      diagLog('relays', 'Publish result', {
        successful,
        failed,
        total: relays.length,
        kind: event.kind,
      });

      // Best-effort rounds stay out of the System Log on success — the user
      // was already told the main story ("Delivered to 6 of 6 relays"); a
      // second "Delivered to 1 of 3" line for background copies is noise.
      if (successful > 0 && !opts?.bestEffort) {
        this.systemLogger.success(
          'NostrTransport',
          `Delivered to ${successful} of ${relays.length} relays`
        );
      }

      if (failed > 0 && successful > 0 && !opts?.bestEffort) {
        this.systemLogger.warn(
          'NostrTransport',
          `${failed} relay${failed > 1 ? 's' : ''} didn't respond`
        );
      }

      // Only throw if ALL relays failed
      if (successful === 0) {
        if (opts?.bestEffort) {
          this.systemLogger.warn(
            'NostrTransport',
            "Extra relays didn't respond — your content is already delivered"
          );
        } else {
          this.systemLogger.error(
            'NostrTransport',
            'Delivery failed — no relays responded'
          );
          // M6.1: hand the signed event to the offline publish queue (via the
          // event bus — the transport must not import the queue service, which
          // itself calls back into the transport for retries).
          this.eventBus.emit('publish:failed-all', { event, relays });
        }
        throw new Error(`Failed to publish to any relay`);
      }

      // Return relay URLs (convert NDKRelay objects to strings)
      const publishedUrls = Array.from(publishedRelays).map(relay => relay.url);
      // Record where our own event went (so "Seen on" works for fresh posts).
      this.recordSeenOn(event.id, publishedUrls);
      return new Set(publishedUrls);
    } catch (error) {
      // NDKPublishError carries per-relay errors in `.errors` (Map<NDKRelay, Error>).
      // Pull them into the diagnostic log so future "0 published" reports can be
      // root-caused (auth-required, rate-limit, malformed-tag, blocked-pubkey, …)
      // from exported logs without needing live-console access. The top-level
      // "0 published, 1 required" message alone hides the actual cause.
      const errAny = error as { errors?: Map<{ url: string }, Error> };
      const perRelayErrors: Record<string, string> = {};
      if (errAny?.errors instanceof Map) {
        for (const [r, e] of errAny.errors.entries()) {
          perRelayErrors[r.url] = e.message ?? String(e);
        }
      }
      diagLog('relays', 'Publish failed', {
        relayCount: relays.length,
        kind: event.kind,
        error: String(error),
        ...(Object.keys(perRelayErrors).length > 0 ? { perRelayErrors } : {}),
      });
      if (opts?.bestEffort) {
        this.systemLogger.warn(
          'NostrTransport',
          "Extra relays didn't respond — your content is already delivered"
        );
      } else {
        this.systemLogger.error('NostrTransport', 'Publish failed');
      }
      throw error;
    }
  }

  /**
   * Record which relays an event was seen on / delivered to. Merges into the
   * existing set; evicts the oldest entry once the cap is reached.
   */
  private recordSeenOn(eventId: string | undefined, relayUrls: string[]): void {
    const urls = relayUrls.filter(Boolean);
    if (!eventId || urls.length === 0) return;

    let set = this.seenOnRelays.get(eventId);
    if (!set) {
      if (this.seenOnRelays.size >= NostrTransport.SEEN_ON_MAX_ENTRIES) {
        const oldest = this.seenOnRelays.keys().next().value;
        if (oldest !== undefined) this.seenOnRelays.delete(oldest);
      }
      set = new Set();
      this.seenOnRelays.set(eventId, set);
    }
    urls.forEach(url => set!.add(url));
  }

  /**
   * Relays a given event was seen on (received from) or published to this
   * session. Synchronous lookup by event id. Empty for events not seen this
   * session (e.g. loaded purely from the local cache).
   */
  public getEventRelays(eventId: string): string[] {
    return Array.from(this.seenOnRelays.get(eventId) ?? []);
  }

  /**
   * Persistent provenance for an event: relays it was ever seen on
   * (eventRelays table), independent of the session seen-on map. Used by the
   * bookmark layer to capture relay hints at add time and for hint backfill.
   */
  public async getProvenanceRelays(eventId: string): Promise<string[]> {
    if (!ndkCacheDb) return [];
    try {
      const rows = await ndkCacheDb.eventRelays
        .where('eventId')
        .equals(eventId)
        .toArray();
      return [...new Set(rows.map(r => r.relayUrl))];
    } catch {
      return [];
    }
  }

  /**
   * Persistent event store lookup — the Jumble-style deep-link path.
   *
   * Reads the NDK Dexie database DIRECTLY (raw IndexedDB get by id — no LRU,
   * no relay connection): NDK's in-memory cache only holds the newest
   * `eventCacheSize` events after warm-up, so id-lookups through
   * ndk.fetchEvents(CACHE_FIRST/ONLY_CACHE) miss events that are provably
   * sitting in IndexedDB. This resolves a browser reload of a deep-linked
   * note in milliseconds, before any relay socket is up — exactly like
   * other clients' getEventById(): memory → IndexedDB → network.
   *
   * Also seeds seen-on relays from the store's provenance table so the
   * canonical URL carries relay hints again after a reload.
   */
  public async fetchEventFromStore(
    eventId: string
  ): Promise<NostrEvent | null> {
    if (!ndkCacheDb) return null;
    try {
      const row = await ndkCacheDb.events.get(eventId);
      if (!row) return null;

      // row.event is NDKEvent.serialize(saveSig=false, includeId=true):
      // [0, pubkey, created_at, kind, tags, content, id]
      // (with saveSig=true the sig sits second-last — id is always last)
      const arr = JSON.parse(row.event) as unknown[];
      const lastRaw = arr[arr.length - 1];
      const last = typeof lastRaw === 'string' ? lastRaw : '';
      const id = last.length === 64 ? last : eventId;
      const event: NostrEvent = {
        id,
        pubkey: String(arr[1]),
        created_at: Number(arr[2]),
        kind: Number(arr[3]),
        tags: (arr[4] as string[][]) ?? [],
        content: typeof arr[5] === 'string' ? arr[5] : '',
      };

      const provenance = await ndkCacheDb.eventRelays
        .where('eventId')
        .equals(eventId)
        .toArray();
      this.recordSeenOn(
        eventId,
        provenance.map(r => r.relayUrl)
      );

      diagLog('relays', 'Store hit', { eventCount: 1 });
      return event;
    } catch (error) {
      this.systemLogger.warn(
        'NostrTransport',
        `Store lookup failed for ${eventId.slice(0, 8)}: ${String(error)}`
      );
      return null;
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Publish helpers — semantic wrappers around `publish()` that decide the
  // relay set based on what kind of event is going out. Caller code SHOULD
  // use these instead of `publish(relays, event)` directly so the relay-
  // target policy stays consistent across the app and the Private-Relay-
  // Sovereignty story holds:
  //
  //   - `publishContent`     — user content (kind:0, 1, 3, 5, 6, 7, 9802,
  //                             30023, 30078, …). Strictly your own NIP-65
  //                             write-relays. No aggregators, no indexers.
  //                             Other clients find your content via your
  //                             kind:10002 — that's the discovery contract.
  //   - `publishEverywhere`  — discovery metadata (kind:10002, 10050). Sent
  //                             to write + read + aggregator + indexer set
  //                             so it's broadly findable. Solves the
  //                             bootstrap problem when the user switches
  //                             write-relays.
  //   - `publishWithHints`   — reactions (kind:7) + reposts (kind:6, 16).
  //                             Adds the relay-hints from the reacted-to
  //                             event so the original author actually
  //                             receives the reaction (Amethyst's
  //                             `computeRelayListToBroadcast` pattern).
  //   - `publishToInbox`     — NIP-17 DM gift-wraps (kind:1059). Caller
  //                             pre-resolves the recipient's kind:10050
  //                             inbox (with NIP-65-read fallback) and
  //                             passes it in.
  //
  // The low-level `publish(relays, event)` stays available for special
  // cases (relay-AUTH, ad-hoc test publishes, single-relay broadcasts).

  /**
   * Publish a content event to the user's own NIP-65 write-relays only.
   * No aggregators, no indexers — content discoverability flows through
   * the user's kind:10002.
   */
  public async publishContent(
    event: NostrEvent,
    requiredRelayCount?: number
  ): Promise<Set<string>> {
    return this.publish(this.getWriteRelays(), event, requiredRelayCount);
  }

  /**
   * Publish a discovery-metadata event (kind:10002, 10050) to every
   * reachable relay — write + read + aggregator + indexer. Solves the
   * NIP-65 bootstrap problem: when the user changes their write-relays,
   * the new kind:10002 has to be findable on the relays other clients
   * already query, otherwise the switch is invisible to the network.
   */
  public async publishEverywhere(
    event: NostrEvent,
    requiredRelayCount?: number
  ): Promise<Set<string>> {
    const set = new Set<string>([
      ...this.relayConfig.getWriteRelays(),
      ...this.relayConfig.getReadRelays(),
      ...this.relayConfig.getMetadataRelays(),
    ]);
    return this.publish([...set], event, requiredRelayCount);
  }

  /**
   * Publish a reaction or repost: own NIP-65 write-relays PLUS the
   * relay-hints extracted from the reacted-to event's e-tag (or wherever
   * the caller surfaces them from). That way the original author's
   * inbox-set picks the event up even if it's on relays the reactor
   * doesn't usually write to.
   *
   * Sanitises hints to wss:// / ws:// URLs only so a malformed hint
   * can't poison the relay set.
   */
  public async publishWithHints(
    event: NostrEvent,
    hintRelays: string[],
    requiredRelayCount?: number
  ): Promise<Set<string>> {
    // Split into two independent publishes so a dead hint-relay (the
    // common case — author has a stale NIP-65 listing relays that went
    // offline) cannot drag down the user's own primary publish.
    //
    // The previous union approach was: one publish call with
    // [user write-relays, hint-relays] joined. NDK fires that as a
    // single relay-set publish; if the hint-relays' connect attempts
    // hang the overall publish-promise can resolve with "0 published,
    // 1 required" even when the user's healthy relays would have
    // accepted the event — the publish-threshold accounting gets
    // confused by the in-flight connect-attempts on the dead URLs.
    //
    // Semantic separation:
    //   1. Primary publish to the user's own write-relays. MUST succeed
    //      — that's where the user's own reaction must persist. Throws
    //      on full failure, surfaces to the UI as "publish failed".
    //   2. Best-effort publish to the hint-relays in parallel. Fire-
    //      and-forget; failure here is silently swallowed because the
    //      author's NIP-65 outbox being dead is not the reactor's
    //      problem. Caches a debug log so we can still see what
    //      happened during diagnostics.
    const writeRelays = this.getWriteRelays();
    // Dedupe hints against the primary publish-set after NDK URL
    // normalisation (trailing-slash + auth + hash stripping). Required,
    // not just an optimisation: NDK's relay.publish uses a per-relay
    // `openEventPublishes` array and the OK handler at `relay.ts:1074`
    // pops only ONE pending promise per OK. Publishing the SAME event-
    // id to the SAME NDKRelay through two relaySet.publish calls leaves
    // one promise dangling, the second relaySet.publish waits its full
    // timeout and then throws "0 published, 1 required" — even though
    // the relay actually accepted the event. Filtering overlap here
    // avoids that NDK pathology. Earlier attempts used raw string
    // equality which missed pairs like `wss://nos.lol` vs `wss://nos.lol/`.
    const writeSet = new Set(writeRelays.map(r => normalizeRelayUrl(r)));
    const safeHints = hintRelays
      .filter(r => r.startsWith('wss://') || r.startsWith('ws://'))
      .filter(r => !writeSet.has(normalizeRelayUrl(r)))
      // Penalty box (M5.2): a relay with ≥3 failures and 0 successes in the
      // last 15 min is skipped for best-effort hint publishes — connecting to
      // it would stall the fire-and-forget round and it almost certainly
      // won't ACK. A single success anywhere clears the penalty.
      .filter(r => !RelayHealthMonitor.getInstance().isPenalized(r));

    // Primary publish — propagates errors to the caller for UI feedback.
    const accepted = await this.publish(writeRelays, event, requiredRelayCount);

    // Hint-publish AFTER the primary has resolved. Sequential — avoids
    // any concurrent pool mutation that might confuse NDK's per-relay
    // publish accounting. Best-effort fire-and-forget.
    if (safeHints.length > 0) {
      void this.publish(safeHints, event, 1, { bestEffort: true }).catch(
        err => {
          diagLog('relays', 'Hint-publish failed (non-fatal)', {
            kind: event.kind,
            hintCount: safeHints.length,
            error: String(err),
          });
        }
      );
    }

    return accepted;
  }

  /**
   * Publish a user-content event with author-outbox resolution: the user's
   * own NIP-65 write relays (primary, must succeed) plus the target
   * author(s)' outbound relays and any caller-supplied relay hints
   * (best-effort) — so the author's inbox-set reliably picks the event up
   * (reactions, reposts, …).
   *
   * Outbox resolution uses the narrow `discoverUserRelays + getOutboundRelays`
   * pair (NOT the broad `getCombinedRelays`): the latter unions in the user's
   * own read-set + aggregator relays, which then overlap with the primary
   * publish-set and trip NDK's per-relay duplicate-OK accounting ("0
   * published, 1 required" despite acceptance — see publishWithHints).
   * `getOutboundRelays` excludes the user's read-set internally, so the
   * resulting hint-set stays strictly author-specific.
   *
   * Discovery failure is non-fatal: falls back to caller hints + own write
   * relays. Dynamic-imports the orchestrator to avoid a transport ↔
   * orchestrator import cycle.
   */
  public async publishWithOutbox(
    event: NostrEvent,
    opts: {
      /** Pubkeys whose NIP-65 outbox should receive the event. */
      authorPubkeys?: string[];
      /** Caller-collected relay hints (e.g. e-tag hints from the note). */
      relayHints?: string[];
      requiredRelayCount?: number;
    } = {}
  ): Promise<Set<string>> {
    const { authorPubkeys = [], relayHints = [], requiredRelayCount } = opts;

    let authorOutbox: string[] = [];
    if (authorPubkeys.length > 0) {
      try {
        const { OutboundRelaysOrchestrator } = await import(
          '../orchestration/OutboundRelaysOrchestrator'
        );
        const orch = OutboundRelaysOrchestrator.getInstance();
        const relayLists = await orch.discoverUserRelays(authorPubkeys);
        authorOutbox = orch.getOutboundRelays(relayLists);
      } catch {
        /* fall back to caller hints + own write-relays only */
      }
    }

    const hints = [...new Set([...relayHints, ...authorOutbox])];
    return this.publishWithHints(event, hints, requiredRelayCount);
  }

  /**
   * Publish a NIP-17 DM gift-wrap (kind:1059) to the recipient's inbox
   * relays. Caller is responsible for resolving the inbox set (typically
   * kind:10050 with kind:10002-read as fallback) — this helper is just a
   * semantic alias around `publish()` so the call site reads "publish to
   * recipient inbox" instead of "publish to a bag of strings".
   */
  public async publishToInbox(
    event: NostrEvent,
    inboxRelays: string[],
    requiredRelayCount?: number
  ): Promise<Set<string>> {
    return this.publish(inboxRelays, event, requiredRelayCount);
  }

  /**
   * Close connections to specific relays
   */
  public close(relays: string[]): void {
    this.systemLogger.info(
      'NostrTransport',
      `Disconnecting ${relays.length} relays`
    );

    relays.forEach(url => {
      const relay = this.ndk.pool.getRelay(url);
      if (relay) {
        relay.disconnect();
      }
    });
  }

  /**
   * Get read relays from config
   */
  public getReadRelays(): string[] {
    return this.relayConfig.getReadRelays();
  }

  /**
   * Write relays we have OBSERVED a pubkey on (NDK outbox tracker — populated
   * from events that actually crossed our pool, unlike a possibly-stale NIP-65
   * list). Empty when nothing was observed. Used by OutboundRelaysOrchestrator
   * as a discovery fallback when a user's kind 10002 is unavailable.
   */
  public getOutboxWriteRelays(pubkey: string): string[] {
    try {
      const item = this.ndk.outboxTracker?.data?.get(pubkey);
      if (!item?.writeRelays) return [];
      const urls: string[] = [];
      item.writeRelays.forEach(relay => urls.push(String(relay)));
      return urls;
    } catch {
      return [];
    }
  }

  /**
   * NIP-42 relay AUTH handler (wired as ndk.relayAuthDefaultPolicy).
   *
   * Privacy scope: authenticating reveals the user's npub to the relay, so it
   * happens ONLY for relays from the user's own read/write list — never for
   * aggregators, other users' NIP-65 outbound relays, or publish hint-relays.
   * The membership check runs at challenge time (relays can join the pool
   * after construction). Returns the signed kind:22242 event for NDK to send,
   * or false to decline. Dynamic import keeps AuthService (which pulls the
   * signer stack) out of the transport's module graph.
   */
  private async handleRelayAuth(
    relay: NDKRelay,
    challenge: string
  ): Promise<NDKEvent | false> {
    try {
      const url = normalizeRelayUrl(relay.url);
      const own = new Set(
        [
          ...this.relayConfig.getReadRelays(),
          ...this.relayConfig.getWriteRelays(),
        ].map(r => normalizeRelayUrl(r))
      );

      if (!own.has(url)) {
        diagLog('relays', 'Declined relay AUTH (not an own relay)', {
          url: relay.url,
        });
        return false;
      }

      const { AuthService } = await import('../AuthService');
      const auth = AuthService.getInstance();
      const pubkey = auth.getCurrentUser()?.pubkey;
      if (!pubkey) return false;

      const signed = (await auth.signEvent({
        kind: 22242,
        created_at: Math.floor(Date.now() / 1000),
        content: '',
        tags: [
          ['relay', relay.url],
          ['challenge', challenge],
        ],
        pubkey,
      })) as NostrEvent;

      if (!signed) {
        diagLog('relays', 'Relay AUTH signing failed', { url: relay.url });
        return false;
      }

      diagLog('relays', 'Signed relay AUTH', { url: relay.url });
      return new NDKEvent(this.ndk, signed);
    } catch (error) {
      diagLog('relays', 'Relay AUTH handler failed', {
        url: relay.url,
        error: String(error),
      });
      return false;
    }
  }

  /**
   * Get write relays from config
   */
  public getWriteRelays(): string[] {
    return this.relayConfig.getWriteRelays();
  }

  /**
   * Get the underlying NDK instance.
   * @internal Only for signer/encryption managers (NIP-46/Bunker/NostrConnect,
   * DM encryption). Do NOT use for relay queries; use NostrTransport.fetch /
   * subscribe / publish so relay selection, pool caps and health policy apply.
   */
  public getNDK(): NDK {
    return this.ndk;
  }

  /**
   * Subscribe to events with persistent connection for live updates
   * @param relays - Relay URLs to subscribe to
   * @param filters - Nostr filters
   * @param subId - Unique subscription ID for tracking
   * @param callback - Called for each new event (event, relay)
   */
  public async subscribeLive(
    relays: string[],
    filters: NDKFilter[],
    subId: string,
    callback: (event: NostrEvent, relay: string) => void,
    onEose?: () => void
  ): Promise<void> {
    await this.ensureConnected();

    // Subscription already active — skip silently
    if (this.subscriptions.has(subId)) {
      return;
    }

    this.systemLogger.info(
      'NostrTransport',
      `Listening on ${relays.length} relays`
    );

    RelayRateLimitGuard.getInstance().countRequest(relays);

    // Subscribe using NDK (persistent connection)
    const ndkCallbacks: {
      onEvent: (event: NDKEvent, relay?: NDKRelay) => void;
      onEose?: () => void;
    } = {
      onEvent: (ndkEvent, relay) => {
        // NDK already verified signature - just forward the event
        const rawEvent = ndkEvent.rawEvent();
        // Record which relay this live event arrived from (for "Seen on").
        this.recordSeenOn(rawEvent.id, [relay?.url || '']);
        callback(rawEvent, relay?.url || '');
      },
    };
    // onEose lets callers (e.g. DMService) distinguish the relay's replayed
    // initial backlog from the genuinely-live post-EOSE stream. NDK fires it
    // once per relay; callers guard on their side so only the first matters.
    if (onEose) ndkCallbacks.onEose = () => onEose();

    const ndkSub = this.ndk.subscribe(
      filters,
      {
        relayUrls: relays,
        closeOnEose: false, // Keep subscription open for live updates
      },
      ndkCallbacks
    );

    // Relay CLOSED messages feed the backoff guard; the stored args let
    // resubscribeLiveSubsForRelay re-issue this sub after reconnects.
    attachClosedListener(ndkSub);
    const record: LiveSubscription = {
      closer: { close: () => ndkSub.stop() },
      relays,
      filters,
      callback,
    };
    if (onEose) record.onEose = onEose;
    this.subscriptions.set(subId, record);
  }

  /**
   * Unsubscribe and close a live subscription
   * @param subId - Subscription ID to close
   */
  public unsubscribeLive(subId: string): void {
    const subscription = this.subscriptions.get(subId);
    if (!subscription) return;

    subscription.closer.close();
    this.subscriptions.delete(subId);
  }

  /** Mark a one-shot fetch as in-flight (DevLoadMonitor accounting). */
  private trackFetchStart(caller: string): void {
    // Sound-events layer 3 (docs/todos/sound-events.md): every one-shot
    // relay fetch funnels through here — fire-and-forget signal for the
    // fetch blip (the sound service rate-limits; no listeners = no-op).
    this.eventBus.emit('relay:fetch', { caller: caller || 'unlabeled' });
    this.fetchActivity.active += 1;
    if (this.fetchActivity.active > this.fetchActivity.peak)
      this.fetchActivity.peak = this.fetchActivity.active;
    this.fetchActivity.callers.push(caller || 'unlabeled');
    const times = this.fetchActivity.startTimes;
    times.push(Date.now());
    // Hard cap of the rolling window store (60 s pruned on read; a burst
    // storm can't grow it unboundedly).
    if (times.length > 2000) times.splice(0, 1000);
  }

  /** Mark a one-shot fetch as settled. */
  private trackFetchEnd(caller: string): void {
    this.fetchActivity.active = Math.max(0, this.fetchActivity.active - 1);
    const callers = this.fetchActivity.callers;
    const idx = callers.indexOf(caller || 'unlabeled');
    if (idx !== -1) callers.splice(idx, 1);
  }

  /**
   * Register an in-flight one-shot fetch with its abort handle. Returns
   * the unregister function (call on settle — abort or completion).
   */
  private registerInflight(abort: () => void): () => void {
    this.inflightFetches.add(abort);
    return () => this.inflightFetches.delete(abort);
  }

  /**
   * Focus machinery hook (fires on `focus:domain-focused`): stop ALL
   * in-flight one-shot fetches. The old view's data is discarded on
   * unmount, so its REQs must not drain for seconds after leave — they
   * stop now. Fetches started AFTER this call (the new focus surface's
   * own) are unaffected. Periodic widget pollers self-heal on their next
   * tick if they get caught mid-flight.
   */
  public abortFocusScopedFetches(): void {
    if (this.inflightFetches.size === 0) return;
    const current = [...this.inflightFetches];
    this.inflightFetches.clear();
    current.forEach(abort => abort());
  }

  /** Wrap a fetch promise with in-flight accounting. */
  private tracked<T>(p: Promise<T>, caller: string): Promise<T> {
    this.trackFetchStart(caller);
    return p.finally(() => this.trackFetchEnd(caller));
  }

  /**
   * Dev diagnostics (DevLoadMonitor): one-shot fetch activity — how many
   * REQs are in flight right now, how many started in the last 60 s (the
   * timeline's burst signature) and the peak concurrent count since the
   * last reset. Pure accounting, no behavior.
   */
  public getFetchActivitySnapshot(): {
    active: number;
    peak: number;
    last60s: number;
    callers: string[];
  } {
    const times = this.fetchActivity.startTimes;
    const cutoff = Date.now() - 60_000;
    while (times.length > 0 && (times[0] ?? 0) < cutoff) times.shift();
    // Aggregate duplicate callers ("FeedOrch ×2") so the HUD line stays short.
    const counts = new Map<string, number>();
    for (const c of this.fetchActivity.callers)
      counts.set(c, (counts.get(c) ?? 0) + 1);
    return {
      active: this.fetchActivity.active,
      peak: this.fetchActivity.peak,
      last60s: times.length,
      callers: [...counts.entries()].map(([name, n]) =>
        n > 1 ? `${name} ×${n}` : name
      ),
    };
  }

  /** Reset the peak-concurrent counter (per-phase measurements). */
  public resetFetchPeak(): void {
    this.fetchActivity.peak = this.fetchActivity.active;
  }

  /**
   * Dev diagnostics (DevLoadMonitor): read-only view of the live
   * subscription registry — pure accounting, no behavior.
   */
  public getLiveSubscriptionSnapshot(): LiveSubSnapshot[] {
    return Array.from(this.subscriptions.entries()).map(([subId, sub]) => ({
      subId,
      relays: sub.relays,
      kinds: sub.filters
        .map(
          f =>
            `k:${f.kinds ? f.kinds.join(',') : 'any'}${
              f.limit ? ` lim:${f.limit}` : ''
            }`
        )
        .join(' | '),
    }));
  }

  /**
   * Cleanup all live subscriptions
   */
  public unsubscribeAll(): void {
    const count = this.subscriptions.size;
    this.subscriptions.forEach(subscription => subscription.closer.close());
    this.subscriptions.clear();
    this.systemLogger.info(
      'NostrTransport',
      `All ${count} subscriptions closed`
    );
  }
}
