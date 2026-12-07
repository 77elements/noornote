/**
 * RelayHealthMonitor Service — THE central relay health service.
 *
 * One owner for the question "is this relay working right now", consumed by
 * every UI/logic surface that needs it (Settings health dot/summary, the
 * Relay-Redundancy modal's live check, the wizard's seeding probe,
 * Transport penalty/sort decisions). Centralized 2026-12-07 after the
 * contradictory-UI lesson: the modal probe said "reachable ✓" while the
 * Settings dot showed red, because probe results never fed back and URL
 * keying was raw-string based (docs/todos/relay-health-centralization.md).
 *
 * Two evidence layers, one status model per relay:
 *
 *   - PASSIVE (traffic-derived, costs no extra traffic): NDK pool
 *     connect/disconnect events (socket level), directFetch per-relay
 *     outcomes (EOSE + round-trip ms = success, error/timeout = failure),
 *     publish per-relay ACKs (request level).
 *   - ACTIVE (on-demand): WS-open reachability probe (`checkRelayReachable`,
 *     `probeRelayReachability`) — no REQ/EVENT traffic, no identity sent,
 *     sockets closed immediately. Run on-demand only (Settings opened,
 *     modal opened, wizard seeding), results feed back into the status
 *     model AND are cached for PROBE_TTL_MS so the consumers share one
 *     socket per relay per TTL window.
 *
 * Status model (`RelayHealthMetrics.status`):
 *   - 'connected'   — positive traffic/socket evidence (fetch EOSE, publish
 *                     ACK, socket connect) is the newest evidence
 *   - 'reachable'   — newest evidence is probe-only OK (relay answers, but
 *                     the app has not produced traffic with it yet)
 *   - 'unreachable' — newest evidence is negative (disconnect, fetch
 *                     timeout/error, publish without ACK, probe failure)
 *   - 'unknown'     — no evidence ever (freshly added, no traffic yet)
 *
 * The passive layer additionally feeds a sliding 15-minute observation
 * window per relay which powers (traffic-based only — probe results
 * deliberately NEVER enter the window so a probe guess cannot ban a relay
 * from hint publishes):
 *   - `isPenalized(url)`: ≥3 failures and 0 successes in the window → the
 *     relay is excluded from best-effort hint publishes (publishWithHints)
 *     and sorted last for fetch quorums
 *   - `sortByScore(urls)`: fastest-first ordering for fetch relay sets
 *
 * All relay URLs are canonicalized with NDK's `normalizeRelayUrl` at every
 * map boundary — the config form (`wss://relay.primal.net`) and NDK's
 * trailing-slash form (`wss://relay.primal.net/`) are the same key. (Raw
 * string keying let connect/ACK evidence land under a different key than
 * the config URL — stale red dot.)
 *
 * NostrTransport calls observeSuccess/observeFailure from its fetch/publish
 * paths; the pool connect/disconnect events flow in via TypedEventBus.
 */

import { TypedEventBus } from '../core/TypedEventBus';
import { normalizeRelayUrl } from '@nostr-dev-kit/ndk';

export type RelayHealthStatus =
  | 'connected'
  | 'reachable'
  | 'unreachable'
  | 'unknown';

export interface RelayHealthMetrics {
  url: string;
  /** Derived from status: true only when status === 'connected'. */
  isConnected: boolean;
  /** Full status model — UI dots map this to green/amber/red/gray. */
  status: RelayHealthStatus;
  latency: number | null; // ms, null if never connected
  lastConnected: Date | null;
  lastDisconnected: Date | null;
  errorCount: number;
  uptimePercentage: number; // 0-100
}

/** Sliding window for request-level observations. */
const OBSERVATION_WINDOW_MS = 15 * 60 * 1000;
/** Max stored observations per relay (ring cap; window pruning applies too). */
const MAX_OBSERVATIONS = 100;
/** Penalty box: failures in window with zero successes in the same window. */
const PENALTY_MIN_FAILURES = 3;
/** Probe results are cached this long (positive AND negative) so several
 *  consumers (Settings, modal, wizard) share one socket per relay. */
export const PROBE_TTL_MS = 30 * 1000;

interface RelayObservation {
  t: number;
  ok: boolean;
  latency?: number;
}

interface ProbeCacheEntry {
  ok: boolean;
  t: number;
}

export class RelayHealthMonitor {
  private static instance: RelayHealthMonitor;
  private metrics: Map<string, RelayHealthMetrics> = new Map();
  private observations: Map<string, RelayObservation[]> = new Map();
  private probeCache: Map<string, ProbeCacheEntry> = new Map();
  private eventBus: TypedEventBus;

  private constructor() {
    this.eventBus = TypedEventBus.getInstance();
    this.setupEventListeners();
  }

  public static getInstance(): RelayHealthMonitor {
    if (!RelayHealthMonitor.instance) {
      RelayHealthMonitor.instance = new RelayHealthMonitor();
    }
    return RelayHealthMonitor.instance;
  }

  /**
   * Canonical map key for a relay URL. EVERY metrics/observations/probe
   * access goes through this — mixed-form keys (`wss://x` vs `wss://x/`)
   * would otherwise split one relay's evidence across two entries.
   */
  private canonical(url: string): string {
    try {
      return normalizeRelayUrl(url);
    } catch {
      return url;
    }
  }

  /**
   * Setup listeners for relay connection events (socket level — from NDK
   * pool connect/disconnect, forwarded by NostrTransport).
   */
  private setupEventListeners(): void {
    this.eventBus.on(
      'relay:connected',
      (data: { url: string; latency?: number }) => {
        this.observeSuccess(data.url, data.latency);
      }
    );

    this.eventBus.on('relay:error', (data: { url: string }) => {
      this.observeFailure(data.url);
    });
  }

  /**
   * Initialize or get existing metrics for a relay. A fresh relay starts
   * 'unknown' — it has produced no evidence yet, and "no evidence" must
   * never display as "unreachable" (the stale-red-dot lesson).
   */
  private getOrCreateMetrics(url: string): RelayHealthMetrics {
    const key = this.canonical(url);
    if (!this.metrics.has(key)) {
      this.metrics.set(key, {
        url: key,
        isConnected: false,
        status: 'unknown',
        latency: null,
        lastConnected: null,
        lastDisconnected: null,
        errorCount: 0,
        uptimePercentage: 0,
      });
    }
    return this.metrics.get(key)!;
  }

  // ── Observation intake (called from NostrTransport / events) ──

  /**
   * Record a success: socket connect, fetch EOSE (with round-trip ms), a
   * publish ACK or a probe OK. Updates the metrics for display and — except
   * for probe results — appends to the sliding window for scoring.
   */
  public observeSuccess(url: string, latency?: number): void {
    const metrics = this.getOrCreateMetrics(url);
    metrics.isConnected = true;
    metrics.status = 'connected';
    metrics.lastConnected = new Date();
    metrics.errorCount = 0; // Reset error count on successful connection
    if (latency !== undefined) {
      metrics.latency = latency;
    }
    this.pushObservation(
      url,
      latency !== undefined
        ? { t: Date.now(), ok: true, latency }
        : { t: Date.now(), ok: true }
    );
    this.updateUptimePercentage(url);
    this.eventBus.emit('relay:health:updated', { url, metrics });
  }

  /**
   * Record a probe-only success: proves the relay answers right now, but
   * no app traffic happened — status 'reachable' (amber), never downgrades
   * real traffic evidence ('connected'). Does NOT touch the penalty window.
   */
  public observeProbeSuccess(url: string): void {
    const metrics = this.getOrCreateMetrics(url);
    if (metrics.status !== 'connected') {
      metrics.status = 'reachable';
    }
    metrics.errorCount = 0;
    this.updateUptimePercentage(url);
    this.eventBus.emit('relay:health:updated', { url, metrics });
  }

  /**
   * Record a failure: fetch error/timeout or a publish without ACK. Socket
   * disconnects also arrive here (via relay:error). Updates metrics and the
   * sliding window.
   */
  public observeFailure(url: string): void {
    const metrics = this.getOrCreateMetrics(url);
    metrics.errorCount++;
    metrics.isConnected = false;
    metrics.status = 'unreachable';
    metrics.lastDisconnected = new Date();

    this.pushObservation(url, { t: Date.now(), ok: false });
    this.updateUptimePercentage(url);
    this.eventBus.emit('relay:health:updated', { url, metrics });
  }

  /**
   * Record a probe failure (no socket open, no handshake). Proves nothing
   * about app traffic — so unlike observeFailure it does NOT enter the
   * penalty window and does not count as an error. A 'connected' relay is
   * not downgraded by a failed probe (the pool socket outranks the probe).
   */
  public observeProbeFailure(url: string): void {
    const metrics = this.getOrCreateMetrics(url);
    if (metrics.status !== 'connected') {
      metrics.status = 'unreachable';
      metrics.lastDisconnected = new Date();
    }
    this.updateUptimePercentage(url);
    this.eventBus.emit('relay:health:updated', { url, metrics });
  }

  /** Uptime display value: 100% connected, −10%/hour offline. */
  private updateUptimePercentage(url: string): void {
    const metrics = this.metrics.get(this.canonical(url));
    if (!metrics) return;

    if (metrics.status === 'connected') {
      metrics.uptimePercentage = 100;
    } else if (metrics.lastDisconnected) {
      const hoursOffline =
        (Date.now() - metrics.lastDisconnected.getTime()) / (1000 * 60 * 60);
      metrics.uptimePercentage = Math.max(0, 100 - hoursOffline * 10);
    }
  }

  private pushObservation(url: string, observation: RelayObservation): void {
    const key = this.canonical(url);
    let list = this.observations.get(key);
    if (!list) {
      list = [];
      this.observations.set(key, list);
    }
    list.push(observation);
    if (list.length > MAX_OBSERVATIONS) {
      list.splice(0, list.length - MAX_OBSERVATIONS);
    }
    // Window pruning (keeps the success/fail counts meaningful)
    const cutoff = Date.now() - OBSERVATION_WINDOW_MS;
    while (list.length > 0 && list[0]!.t < cutoff) {
      list.shift();
    }
  }

  // ── Active probe (on-demand, centralized here) ───────────────

  /**
   * Live reachability check of ONE relay: opens a WebSocket and resolves
   * true when the handshake completes. No REQ/EVENT traffic, no identity
   * sent, socket closed immediately after the result. Result is cached for
   * PROBE_TTL_MS and fed back into the status model, so every consumer
   * (Settings dot, Redundancy modal, wizard seeding) sees the same answer.
   *
   * TRANSPORT-GUARD EXCEPTION (documented in build-validate Step 26): this
   * probe must answer "does THIS relay's websocket handshake complete right
   * now" — it deliberately cannot ride the NDK pool, because the pool may
   * hold the dead relay in question (same rationale as nip46RelayPool).
   * Timeout-bounded so a silent relay never hangs the caller.
   */
  public checkRelayReachable(url: string, timeoutMs = 4000): Promise<boolean> {
    const key = this.canonical(url);
    const cached = this.probeCache.get(key);
    if (cached && Date.now() - cached.t < PROBE_TTL_MS) {
      return Promise.resolve(cached.ok);
    }
    return new Promise(resolve => {
      let settled = false;
      const done = (reachable: boolean) => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // already closed / never opened
        }
        this.probeCache.set(key, { ok: reachable, t: Date.now() });
        if (reachable) {
          this.observeProbeSuccess(url);
        } else {
          this.observeProbeFailure(url);
        }
        resolve(reachable);
      };
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        done(false);
        return;
      }
      ws.onopen = () => done(true);
      ws.onerror = () => done(false);
      setTimeout(() => done(false), timeoutMs);
    });
  }

  /** Parallel live check of several relay URLs → per-URL reachability map. */
  public async probeRelayReachability(
    urls: string[],
    timeoutMs = 4000
  ): Promise<Map<string, boolean>> {
    const results = await Promise.all(
      urls.map(async url => ({
        url,
        ok: await this.checkRelayReachable(url, timeoutMs),
      }))
    );
    return new Map(results.map(({ url, ok }) => [url, ok]));
  }

  // ── Scoring ──────────────────────────────────────────────────

  /** Successes inside the sliding window. */
  private windowSuccesses(url: string): number {
    const cutoff = Date.now() - OBSERVATION_WINDOW_MS;
    return (this.observations.get(this.canonical(url)) ?? []).filter(
      o => o.ok && o.t >= cutoff
    ).length;
  }

  /** Failures inside the sliding window. */
  private windowFailures(url: string): number {
    const cutoff = Date.now() - OBSERVATION_WINDOW_MS;
    return (this.observations.get(this.canonical(url)) ?? []).filter(
      o => !o.ok && o.t >= cutoff
    ).length;
  }

  /** Average latency of successful observations in the window (or null). */
  private windowAvgLatency(url: string): number | null {
    const cutoff = Date.now() - OBSERVATION_WINDOW_MS;
    const latencies = (this.observations.get(this.canonical(url)) ?? [])
      .filter(o => o.ok && o.t >= cutoff && o.latency !== undefined)
      .map(o => o.latency!);
    if (latencies.length === 0) return null;
    return latencies.reduce((a, b) => a + b, 0) / latencies.length;
  }

  /**
   * Penalty box: the relay accumulated PENALTY_MIN_FAILURES+ failures while
   * delivering ZERO successes within the window. Such relays are excluded
   * from best-effort hint publishes and sorted last for fetches — until a
   * single success clears them. Traffic-based ONLY (probe results never
   * enter the window).
   */
  public isPenalized(url: string): boolean {
    return (
      this.windowFailures(url) >= PENALTY_MIN_FAILURES &&
      this.windowSuccesses(url) === 0
    );
  }

  /**
   * Order a relay set for fetching: penalized relays last, then known relays
   * by average latency (fastest first), unknown relays in between (original
   * relative order preserved within each group — stable sort).
   */
  public sortByScore(urls: string[]): string[] {
    const rank = (url: string): number => {
      if (this.isPenalized(url)) return 2;
      const avg = this.windowAvgLatency(url);
      return avg === null ? 1 : 0;
    };
    return urls
      .map((url, i) => ({
        url,
        i,
        rank: rank(url),
        latency: this.windowAvgLatency(url),
      }))
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.rank === 0 && a.latency !== null && b.latency !== null) {
          return a.latency - b.latency;
        }
        return a.i - b.i;
      })
      .map(e => e.url);
  }

  // ── Display API ──────────────────────────────────────────────

  /**
   * Manually record latency measurement
   */
  public recordLatency(url: string, latency: number): void {
    this.observeSuccess(url, latency);
  }

  /**
   * Get health metrics for a specific relay
   */
  public getMetrics(url: string): RelayHealthMetrics | null {
    return this.metrics.get(this.canonical(url)) || null;
  }

  /**
   * Get health metrics for all relays
   */
  public getAllMetrics(): RelayHealthMetrics[] {
    return Array.from(this.metrics.values());
  }

  /**
   * Get health summary (for UI display)
   * Uses configured relays as source of truth, not just metrics.
   * Healthy = newest evidence positive ('connected' or 'reachable').
   */
  public async getHealthSummary(): Promise<{
    healthy: number;
    total: number;
    warnings: string[];
  }> {
    // Get all configured relays from RelayConfig
    const { RelayConfig } = await import('./RelayConfig');
    const relayConfig = RelayConfig.getInstance();
    const configuredRelays = relayConfig.getAllRelays();

    const total = configuredRelays.length;
    let healthy = 0;
    const warnings: string[] = [];

    // Check each configured relay's health status
    const threeHoursAgo = Date.now() - 3 * 60 * 60 * 1000;

    configuredRelays.forEach(relay => {
      const metrics = this.getMetrics(relay.url);

      if (metrics?.status === 'connected' || metrics?.status === 'reachable') {
        healthy++;
      } else if (metrics?.lastDisconnected) {
        // Relay has metrics but is unreachable
        const offlineTime = metrics.lastDisconnected.getTime();
        if (offlineTime < threeHoursAgo) {
          const hoursOffline = Math.floor(
            (Date.now() - offlineTime) / (1000 * 60 * 60)
          );
          warnings.push(
            `${relay.url} unreachable for ${hoursOffline}h - consider replacing`
          );
        }
      }
      // No metrics (unknown) → counted as not-yet-healthy, no warning
    });

    return { healthy, total, warnings };
  }

  /**
   * Clear metrics for a specific relay (when removed)
   */
  public clearMetrics(url: string): void {
    const key = this.canonical(url);
    this.metrics.delete(key);
    this.observations.delete(key);
    this.probeCache.delete(key);
  }

  /**
   * Reset all metrics
   */
  public reset(): void {
    this.metrics.clear();
    this.observations.clear();
    this.probeCache.clear();
  }
}

// ── Standalone probe exports (module-level convenience) ────────
// Thin delegates so consumers (facade re-export, wizard seeding, tests)
// don't need the singleton boilerplate. Status feedback + cache live in
// the class methods above.

export function checkRelayReachable(
  url: string,
  timeoutMs = 4000
): Promise<boolean> {
  return RelayHealthMonitor.getInstance().checkRelayReachable(url, timeoutMs);
}

export function probeRelayReachability(
  urls: string[],
  timeoutMs = 4000
): Promise<Map<string, boolean>> {
  return RelayHealthMonitor.getInstance().probeRelayReachability(
    urls,
    timeoutMs
  );
}
