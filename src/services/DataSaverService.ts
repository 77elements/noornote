/**
 * DataSaverService — Global data-saving mode for Android, phone tier
 *
 * When enabled (default ON on Android phones), reduces data usage:
 * - Media (images/videos) shown as tap-to-load placeholders
 * - Relay connections and polling intervals reduced
 *
 * Not an addon — a core platform feature gated by PlatformService.isAndroid
 * AND the phone screen tier (<768px). From the tablet tier on the switch
 * disappears and the mode is effectively OFF; the stored flag stays
 * UNTOUCHED, so a reload at any tier computes the same effective state —
 * switch toggles and tier crossings are reload-parity operations (see
 * initDataSaverTierSync).
 * On Desktop and Web, this service is a no-op (always returns false).
 */

import { PerAccountLocalStorage, StorageKeys } from './PerAccountLocalStorage';
import { PlatformService } from './PlatformService';
import { readScreenSizeSentinel, type ScreenSize } from '../helpers/screenSize';
import { TypedEventBus } from '../core/TypedEventBus';

/**
 * The tier the effective-state gate reads. Cached because isDataSaverEnabled
 * sits on hot render paths — the sentinel read happens once (first call) and
 * afterwards only on 'layout:screen-size' crossings (see
 * initDataSaverTierSync, which runs at app startup). Android is the only
 * platform that reaches this read. null = no coherent read yet (early boot):
 * NEVER cached as a tier — every call re-reads until the sentinel is
 * readable, so an invalid first read cannot poison the whole session.
 */
let tierCache: ScreenSize | null = null;

/**
 * Check if data saver mode is enabled (EFFECTIVE state).
 * True only on Android at the phone tier when the user hasn't explicitly
 * turned it off. On Desktop/Web and from the tablet tier on: false.
 */
export function isDataSaverEnabled(): boolean {
  if (!PlatformService.getInstance().isAndroid) return false;
  const tier = (tierCache ??= readScreenSizeSentinel());
  const stored = PerAccountLocalStorage.getInstance().get<boolean>(
    StorageKeys.DATA_SAVER_ENABLED,
    true
  );
  // No coherent sentinel yet: the stylesheet defining it is the same one
  // hiding the switch above 768px — unreadable means the row is visible,
  // i.e. phone-consistent. The stored flag decides, nothing is cached.
  if (tier === null) return stored;
  return tier === 'phone' && stored;
}

/**
 * Toggle data saver mode (Android phones only — the switches are hidden
 * elsewhere). Emits the EFFECTIVE state: the tier gate may veto the stored
 * flag, and consumers key on effective, not stored.
 */
export function setDataSaverEnabled(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.DATA_SAVER_ENABLED,
    enabled
  );
  TypedEventBus.getInstance().emit('data-saver:changed', {
    enabled: isDataSaverEnabled(),
  });
}

/**
 * Watch breakpoint tier crossings and re-emit 'data-saver:changed' whenever
 * the EFFECTIVE state flips (phone ↔ tablet/desktop on Android). Consumers
 * (media swap, poll/refresh timers) listen to that one event and re-apply,
 * so a tier crossing ends in the same DOM and timers a reload at the new
 * tier would produce. Call once at app startup.
 *
 * Boot adoption: while the sentinel is unreadable, isDataSaverEnabled
 * assumes phone (the switch row is visible then). If the readable tier ends
 * up ABOVE phone, consumers initialized during the unreadable window must
 * converge WITHOUT a tier-crossing event — the tier never "changed", it
 * only became readable, so LayoutService fires nothing. A bounded
 * rAF watch (exits on frame 1 on a healthy boot) emits the flip.
 */
export function initDataSaverTierSync(): void {
  let last = isDataSaverEnabled();
  if (readScreenSizeSentinel() === null) {
    let frames = 0;
    const adopt = (): void => {
      if (readScreenSizeSentinel() === null) {
        if (++frames < 120) requestAnimationFrame(adopt);
        return;
      }
      // Readable from here on — this read also caches the valid tier.
      const now = isDataSaverEnabled();
      if (now !== last) {
        last = now;
        TypedEventBus.getInstance().emit('data-saver:changed', {
          enabled: now,
        });
      }
    };
    requestAnimationFrame(adopt);
  }
  TypedEventBus.getInstance().on('layout:screen-size', payload => {
    tierCache = payload.screenSize;
    const now = isDataSaverEnabled();
    if (now === last) return;
    last = now;
    TypedEventBus.getInstance().emit('data-saver:changed', { enabled: now });
  });
}
