/**
 * SelfHealService
 *
 * Central registry of ONE-SHOT self-heal steps. Some bugs corrupt or stale
 * client-side state in ways the code can no longer detect after the fix
 * (e.g. the v2 first-publish bug left stale NDK dexie / profile caches that
 * made freshly published follow lists invisible until the user manually
 * cleared the caches via SV → Settings). No user can be expected to do that
 * by hand — such state must heal itself on the next app start, on EVERY
 * platform, silently.
 *
 * Mechanics:
 * - Each step carries a unique `id`. A step runs once per ACCOUNT (markers
 *   live in PerAccountLocalStorage), then never again.
 * - `runPendingHeals()` is consumed at every login / session restore
 *   (PostLoginService.handleLogin — fires on every platform boot, since a
 *   persisted session re-emits user:login). New steps are consumed by every
 *   account on its next start.
 * - A step is marked done ONLY after its `run` resolved — a failed heal
 *   retries on the next boot instead of being swallowed.
 * - Silent by contract: diagLog only, no toasts, no UI. The refetch that
 *   follows a cache wipe is indistinguishable from a normal startup fetch.
 *
 * Adding a heal step: append to HEAL_STEPS with a new date-prefixed id and
 * a comment describing the bug it heals. Never reuse an id with different
 * semantics — consumed markers would skip it.
 */

import { PerAccountLocalStorage, StorageKeys } from './PerAccountLocalStorage';
import { diagLog } from './DiagnosticLogger';

export interface SelfHealStep {
  /** Date-prefixed unique id, stable forever (consumption marker). */
  id: string;
  /** Human-readable bug description (code comments / diag log only). */
  description: string;
  run: () => Promise<void>;
}

export const HEAL_STEPS: SelfHealStep[] = [
  {
    id: '2026-12-06-follows-first-publish-cache',
    description:
      'v2 first-publish bug: fresh accounts pushed no kind:3 for weeks while ' +
      'other clients kept stale NDK dexie/profile caches (Following 0, missing ' +
      'followers, notes missing from timelines). Wipe the NDK dexie tables and ' +
      'the persisted profile cache once so everything refetches from the relays.',
    run: async () => {
      const { db } = await import('@nostr-dev-kit/ndk-cache-dexie');
      await Promise.all([
        db.events.clear(),
        db.profiles.clear(),
        db.eventTags.clear(),
        db.nip05.clear(),
        db.lnurl.clear(),
        db.relayStatus.clear(),
      ]);
      const { UserProfileService } = await import('./UserProfileService');
      await UserProfileService.getInstance().wipePersisted();
    },
  },
];

export class SelfHealService {
  private static instance: SelfHealService;

  private constructor() {}

  public static getInstance(): SelfHealService {
    if (!SelfHealService.instance) {
      SelfHealService.instance = new SelfHealService();
    }
    return SelfHealService.instance;
  }

  /**
   * Run every heal step this account has not consumed yet. Steps run
   * sequentially (a cache wipe must not race a second wipe); the completion
   * marker for each step is written only after its run resolved.
   */
  public async runPendingHeals(): Promise<void> {
    const storage = PerAccountLocalStorage.getInstance();
    const completed =
      storage.get<Record<string, number>>(
        StorageKeys.SELF_HEAL_COMPLETED,
        {}
      ) ?? {};

    for (const step of HEAL_STEPS) {
      if (completed[step.id]) continue;
      try {
        await step.run();
        completed[step.id] = Math.floor(Date.now() / 1000);
        storage.set(StorageKeys.SELF_HEAL_COMPLETED, completed);
        diagLog('system', `Self-heal applied: ${step.id}`, {
          description: step.description,
        });
      } catch (error) {
        // Not marked → the step retries on the next boot. Repeated failures
        // must stay visible in the diagnostic log ('system' area).
        diagLog('system', `Self-heal FAILED: ${step.id}`, {
          error: String(error),
        });
      }
    }
  }

  /** Test helper: whether a step is consumed for the current account. */
  public isCompleted(stepId: string): boolean {
    const storage = PerAccountLocalStorage.getInstance();
    const completed =
      storage.get<Record<string, number>>(
        StorageKeys.SELF_HEAL_COMPLETED,
        {}
      ) ?? {};
    return !!completed[stepId];
  }
}
