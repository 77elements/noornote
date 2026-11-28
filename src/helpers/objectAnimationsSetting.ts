/**
 * Object-animations setting (SV switch, default on).
 *
 * Gates the v2 hide/unhide flights in `shell/focusHideFlight.ts` — the
 * pure eye candy (balls flying between the grid and the ED-b). People
 * who don't want the play can switch them off; hide/unhide still work,
 * just instantly (same instant paths the failure posture already uses).
 *
 * Read fresh at every flight entry — nothing caches the value, so no
 * change event is needed.
 */

import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../services/PerAccountLocalStorage';
import { diagLog } from '../services/DiagnosticLogger';

export function isObjectAnimationsEnabled(): boolean {
  return PerAccountLocalStorage.getInstance().get<boolean>(
    StorageKeys.OBJECT_ANIMATIONS,
    true
  );
}

export function setObjectAnimationsEnabled(enabled: boolean): void {
  PerAccountLocalStorage.getInstance().set(
    StorageKeys.OBJECT_ANIMATIONS,
    enabled
  );
  diagLog('system', 'Object-animations setting changed', { enabled });
}
