/**
 * SelfHealService — one-shot self-heal registry.
 *
 * Regression tests for the 2026-12-06 v2 first-publish bug: stale NDK
 * dexie/profile caches hid freshly published follow lists until the user
 * manually cleared caches. The heal routine must (a) run each pending step
 * once per account, (b) never re-run a consumed step, (c) consume new steps
 * for accounts that already consumed older ones, and (d) NOT mark a failed
 * step as consumed (it must retry on the next boot).
 */

/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const authState = vi.hoisted(() => ({
  currentUser: { pubkey: 'aa'.repeat(32), npub: 'npub1testuser' },
}));

const dexieClear = vi.fn(async () => undefined);
const wipePersisted = vi.fn(async () => undefined);

vi.mock('./AuthService', () => ({
  AuthService: {
    getInstance: () => ({
      getCurrentUser: () => authState.currentUser,
    }),
  },
}));

vi.mock('@nostr-dev-kit/ndk-cache-dexie', () => ({
  db: {
    events: { clear: dexieClear },
    profiles: { clear: async () => undefined },
    eventTags: { clear: async () => undefined },
    nip05: { clear: async () => undefined },
    lnurl: { clear: async () => undefined },
    relayStatus: { clear: async () => undefined },
  },
}));

vi.mock('./UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({ wipePersisted }),
  },
}));

// DiagnosticLogger touches indexedDB — stub to keep the test local.
vi.mock('./DiagnosticLogger', () => ({
  diagLog: vi.fn(),
}));

import { PerAccountLocalStorage, StorageKeys } from './PerAccountLocalStorage';
import { SelfHealService, HEAL_STEPS } from './SelfHealService';

describe('SelfHealService', () => {
  beforeEach(() => {
    localStorage.clear();
    dexieClear.mockClear();
    wipePersisted.mockClear();
  });

  it('runs a pending heal step once and marks it consumed', async () => {
    await SelfHealService.getInstance().runPendingHeals();

    expect(dexieClear).toHaveBeenCalledTimes(1);
    expect(wipePersisted).toHaveBeenCalledTimes(1);
    expect(SelfHealService.getInstance().isCompleted(HEAL_STEPS[0]!.id)).toBe(
      true
    );

    const markers = PerAccountLocalStorage.getInstance().get<
      Record<string, number>
    >(StorageKeys.SELF_HEAL_COMPLETED, {});
    expect(Object.keys(markers)).toContain(HEAL_STEPS[0]!.id);
  });

  it('never re-runs a consumed step', async () => {
    await SelfHealService.getInstance().runPendingHeals();
    await SelfHealService.getInstance().runPendingHeals();

    expect(dexieClear).toHaveBeenCalledTimes(1);
    expect(wipePersisted).toHaveBeenCalledTimes(1);
  });

  it('does not mark a FAILED step as consumed (retries next boot)', async () => {
    wipePersisted.mockRejectedValueOnce(new Error('boom'));

    await SelfHealService.getInstance().runPendingHeals();
    expect(SelfHealService.getInstance().isCompleted(HEAL_STEPS[0]!.id)).toBe(
      false
    );

    // Next boot: the step runs again and succeeds now.
    await SelfHealService.getInstance().runPendingHeals();
    expect(dexieClear).toHaveBeenCalledTimes(2);
    expect(wipePersisted).toHaveBeenCalledTimes(2);
    expect(SelfHealService.getInstance().isCompleted(HEAL_STEPS[0]!.id)).toBe(
      true
    );
  });

  it('runs NEW steps for an account that consumed older ones', async () => {
    // Account already consumed some earlier heal step (registry growth case).
    PerAccountLocalStorage.getInstance().set<Record<string, number>>(
      StorageKeys.SELF_HEAL_COMPLETED,
      { '2026-01-01-some-old-heal': 1000 }
    );

    await SelfHealService.getInstance().runPendingHeals();
    expect(dexieClear).toHaveBeenCalledTimes(1);
  });
});
