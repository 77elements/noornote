/**
 * Relay-Redundancy Guard facade — wizard suspension.
 *
 * While the onboarding wizard is still pending for the account
 * (NEEDS_PROFILE_SETUP), the guard must stay SILENT on every settle
 * point (login sync, relay:updated, health drops) — the user has not
 * even reached a relay step yet. The wizard's finish hook is the first
 * post-wizard evaluation. The trigger here is 'relays:sync-settled' on
 * the real event bus; the emitted 'relays:redundancy-issue' payload is
 * what the modal listens for.
 */

/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PK = 'aa'.repeat(32);

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn<() => { pubkey: string } | null>(),
  getForPubkey: vi.fn<() => boolean>(),
}));

vi.mock('../AuthService', () => ({
  AuthService: {
    getInstance: () => ({ getCurrentUser: mocks.getCurrentUser }),
  },
}));

vi.mock('../PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: {
    getInstance: () => ({
      getForPubkey: mocks.getForPubkey,
      // Real decline module rides on the same mock (module-load singletons).
      get: <T>(key: string, defaultValue: T): T => defaultValue,
      set: vi.fn(),
      remove: vi.fn(),
    }),
  },
  StorageKeys: {
    NEEDS_PROFILE_SETUP: 'noornote_needs_profile_setup_map',
    RELAY_REDUNDANCY_DECLINED: 'noornote_relay_redundancy_declined_map',
  },
}));

vi.mock('../RelayConfig', () => ({
  RelayConfig: {
    getInstance: () => ({
      // Thin set: one write relay → writeIssue (min is 2).
      getAllRelays: () => [
        {
          url: 'wss://thin.relay',
          types: ['write'],
          isPaid: false,
          requiresAuth: false,
          isActive: true,
        },
      ],
      getWriteRelays: () => ['wss://thin.relay'],
      getRelaysByType: () => [],
      loadLocalRelaySettings: () => ({ enabled: false }),
      getPublishedRelayCounts: () => ({}),
      getPendingRelayConsent: () => null,
    }),
  },
}));

vi.mock('../DiagnosticLogger', () => ({
  diagLog: vi.fn(),
}));

import type { RelayHealthMetrics } from '../RelayHealthMonitor';
import { TypedEventBus } from '../../core/TypedEventBus';
import { destroyRelayRedundancy, initRelayRedundancy } from './index';

describe('Relay-Redundancy Guard — wizard suspension', () => {
  let spy: ReturnType<typeof vi.fn>;
  let subIds: string[];

  beforeEach(() => {
    spy = vi.fn();
    subIds = [];
    subIds.push(TypedEventBus.getInstance().on('relays:redundancy-issue', spy));
    mocks.getCurrentUser.mockReturnValue({ pubkey: PK });
    initRelayRedundancy();
  });

  afterEach(() => {
    destroyRelayRedundancy();
    subIds.forEach(id => TypedEventBus.getInstance().off(id));
    subIds = [];
    vi.clearAllMocks();
  });

  it('wizard pending (NEEDS_PROFILE_SETUP) → guard stays silent', () => {
    mocks.getForPubkey.mockReturnValue(true);

    TypedEventBus.getInstance().emit('relays:sync-settled');

    expect(spy).not.toHaveBeenCalled();
    // The decision consults the SAME flag that routes the login into '/setup'.
    expect(mocks.getForPubkey).toHaveBeenCalledWith(
      'noornote_needs_profile_setup_map',
      PK,
      false
    );
  });

  it('wizard finished (flag cleared) → guard fires on the same settle point', () => {
    mocks.getForPubkey.mockReturnValue(false);

    TypedEventBus.getInstance().emit('relays:sync-settled');

    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0]![0] as {
      writeIssue: boolean;
      suggestions: unknown[];
    };
    expect(payload.writeIssue).toBe(true);
  });

  it('the flag is re-consulted on every evaluation', () => {
    // Fire once without the wizard…
    mocks.getForPubkey.mockReturnValue(false);
    TypedEventBus.getInstance().emit('relays:sync-settled');
    expect(spy).toHaveBeenCalledTimes(1);

    // …then the wizard opens (flag set): further settle points stay silent.
    mocks.getForPubkey.mockReturnValue(true);
    TypedEventBus.getInstance().emit('relays:updated');
    TypedEventBus.getInstance().emit('relay:error', {
      url: 'wss://thin.relay',
    });
    const metrics: RelayHealthMetrics = {
      url: 'wss://thin.relay',
      isConnected: false,
      status: 'unreachable',
      latency: null,
      lastConnected: null,
      lastDisconnected: null,
      errorCount: 1,
      uptimePercentage: 0,
    };
    TypedEventBus.getInstance().emit('relay:health:updated', {
      url: 'wss://thin.relay',
      metrics,
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('logged out → guard is inert regardless of the wizard flag', () => {
    mocks.getCurrentUser.mockReturnValue(null);
    mocks.getForPubkey.mockReturnValue(false);

    TypedEventBus.getInstance().emit('relays:sync-settled');

    expect(spy).not.toHaveBeenCalled();
  });
});
