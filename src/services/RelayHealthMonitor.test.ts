/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from 'vitest';
import { RelayHealthMonitor, PROBE_TTL_MS } from './RelayHealthMonitor';

describe('RelayHealthMonitor (centralized, docs/todos/relay-health-centralization.md)', () => {
  let monitor: RelayHealthMonitor;

  beforeEach(() => {
    monitor = RelayHealthMonitor.getInstance();
    monitor.reset();
  });

  describe('canonical URL keying', () => {
    it('treats trailing-slash and bare forms as ONE relay', () => {
      monitor.observeSuccess('wss://relay.primal.net');
      const bare = monitor.getMetrics('wss://relay.primal.net');
      const slash = monitor.getMetrics('wss://relay.primal.net/');
      expect(slash).not.toBeNull();
      expect(slash).toBe(bare);
    });

    it('failure evidence lands on the same canonical key', () => {
      monitor.observeSuccess('wss://relay.primal.net/');
      monitor.observeFailure('wss://relay.primal.net');
      const metrics = monitor.getMetrics('wss://relay.primal.net/');
      expect(metrics?.status).toBe('unreachable');
    });
  });

  describe('status model', () => {
    it('a fresh relay has no metrics entry — UI maps null to unknown (no stale-red)', () => {
      expect(monitor.getMetrics('wss://fresh.example')).toBeNull();
    });

    it('traffic success → connected; failure → unreachable', () => {
      monitor.observeSuccess('wss://a.example', 42);
      expect(monitor.getMetrics('wss://a.example')?.status).toBe('connected');
      expect(monitor.getMetrics('wss://a.example')?.latency).toBe(42);
      monitor.observeFailure('wss://a.example');
      expect(monitor.getMetrics('wss://a.example')?.status).toBe('unreachable');
    });

    it('probe success after failure → reachable (amber), with latency cleared of nothing', () => {
      monitor.observeFailure('wss://a.example');
      monitor.observeProbeSuccess('wss://a.example');
      expect(monitor.getMetrics('wss://a.example')?.status).toBe('reachable');
    });

    it('probe does NOT downgrade connected traffic evidence', () => {
      monitor.observeSuccess('wss://a.example');
      monitor.observeProbeFailure('wss://a.example');
      expect(monitor.getMetrics('wss://a.example')?.status).toBe('connected');
    });

    it('probe failure marks unknown relays unreachable', () => {
      monitor.observeProbeFailure('wss://dead.example');
      expect(monitor.getMetrics('wss://dead.example')?.status).toBe(
        'unreachable'
      );
    });

    it('isConnected derives from status (traffic only, not probe)', () => {
      monitor.observeProbeSuccess('wss://a.example');
      expect(monitor.getMetrics('wss://a.example')?.isConnected).toBe(false);
      monitor.observeSuccess('wss://a.example');
      expect(monitor.getMetrics('wss://a.example')?.isConnected).toBe(true);
    });
  });

  describe('probe results vs penalty window', () => {
    it('probe failures never enter the penalty window', () => {
      for (let i = 0; i < 5; i++) {
        monitor.observeProbeFailure('wss://a.example');
      }
      expect(monitor.isPenalized('wss://a.example')).toBe(false);
    });

    it('traffic failures DO penalize (unchanged semantics)', () => {
      for (let i = 0; i < 5; i++) {
        monitor.observeFailure('wss://b.example');
      }
      expect(monitor.isPenalized('wss://b.example')).toBe(true);
    });
  });

  describe('health summary', () => {
    it('counts connected AND reachable as healthy', async () => {
      const { RelayConfig } = await import('./RelayConfig');
      const cfg = RelayConfig.getInstance();
      cfg.addRelay({
        url: 'wss://a.example',
        types: ['read'],
        isPaid: false,
        requiresAuth: false,
        isActive: true,
      });
      cfg.addRelay({
        url: 'wss://b.example',
        types: ['read'],
        isPaid: false,
        requiresAuth: false,
        isActive: true,
      });
      monitor.observeSuccess('wss://a.example');
      monitor.observeProbeSuccess('wss://b.example');
      monitor.observeProbeFailure('wss://a.example'); // cache poisoning guard — must not flip b

      const summary = await monitor.getHealthSummary();
      expect(summary.healthy).toBe(2);
      expect(summary.total).toBe(2);
    });
  });

  describe('probe cache', () => {
    it('caches probe verdicts for the TTL window (shared by consumers)', async () => {
      // Derive the canonical cache key the way the monitor itself does
      // (metrics.url is the canonical form) — raw vs canonical keying was
      // exactly the bug class this service was centralized to fix.
      monitor.observeProbeSuccess('wss://cache.example');
      const canonical = monitor.getMetrics('wss://cache.example')!.url;
      const cache = (
        monitor as unknown as {
          probeCache: Map<string, { ok: boolean; t: number }>;
        }
      ).probeCache;
      cache.set(canonical, { ok: true, t: Date.now() });
      // Cache hit → resolves true WITHOUT opening a socket (a miss would
      // dial the nonexistent host and resolve false).
      const ok = await monitor.checkRelayReachable('wss://cache.example');
      expect(ok).toBe(true);
    });

    it('exports the TTL constant consumed by the doc contract', () => {
      expect(PROBE_TTL_MS).toBe(30 * 1000);
    });
  });

  describe('clear/reset', () => {
    it('clearMetrics drops canonical keys including probe cache', () => {
      monitor.observeSuccess('wss://a.example/');
      monitor.clearMetrics('wss://a.example');
      expect(monitor.getMetrics('wss://a.example')).toBeNull();
    });
  });
});
