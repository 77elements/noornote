/**
 * Touch arming for hover-revealed affordances.
 *
 * v2 reveals chrome on :hover (the circles' move/hide handles) — touch
 * has no hover (sticky emulation only, and the tap fires the click in
 * the same breath, so the briefly-revealed buttons are unreachable).
 * The contract: a LONG-PRESS (~500ms, the nn-tooltip touch constant) on
 * the container ARMS it — the `is-touch-armed` state class makes the
 * hover-gated elements visible and they STAY after the release; taps
 * then use them normally. A tap on the armed container itself disarms
 * (no open, no accidental action); a press outside disarms. The pointer
 * type gates everything — mouse users keep the untouched hover behavior.
 *
 * CSS convention (one per consumer, see _focus-shell.scss): the reveal
 * rules live under `@media (hover: hover)` (real hover devices only),
 * the armed twin under `@media (hover: none)`. Optical hover effects
 * (color/transform) are NOT wrapped — they are harmless on touch.
 */

export interface TouchArming {
  destroy(): void;
  /** True while the container is armed (its tap = disarm, not open). */
  isArmed(): boolean;
  /** Force-disarm (the consumer's click handler decides). */
  disarm(): void;
  /** Alive check for consumer-side pruning (circles re-create on hide). */
  isConnected(): boolean;
}

const LONG_PRESS_MS = 500; // nn-tooltip touch long-press parity
const MOVE_SLOP_PX = 10; // a drag/scroll, not an arming press

export function attachTouchArming(el: HTMLElement): TouchArming {
  let timer: number | null = null;
  let startX = 0;
  let startY = 0;
  let armed = false;

  const arm = (): void => {
    armed = true;
    el.classList.add('is-touch-armed');
    // The outside-disarm listener exists ONLY while armed — a destroyed/
    // detached container holds no global footprint once disarmed.
    document.addEventListener('pointerdown', onDocumentPointerDown);
  };

  const disarm = (): void => {
    armed = false;
    el.classList.remove('is-touch-armed');
    document.removeEventListener('pointerdown', onDocumentPointerDown);
  };

  const clearTimer = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    startX = e.clientX;
    startY = e.clientY;
    clearTimer();
    timer = window.setTimeout(() => {
      timer = null;
      arm();
    }, LONG_PRESS_MS);
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (timer === null) return;
    if (
      Math.abs(e.clientX - startX) > MOVE_SLOP_PX ||
      Math.abs(e.clientY - startY) > MOVE_SLOP_PX
    ) {
      clearTimer();
    }
  };

  const onPointerEnd = (): void => clearTimer();

  const onDocumentPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    if (el.contains(e.target as Node)) return; // presses on the circle keep it armed
    disarm();
  };

  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('pointermove', onPointerMove);
  el.addEventListener('pointerup', onPointerEnd);
  el.addEventListener('pointercancel', onPointerEnd);

  return {
    destroy(): void {
      clearTimer();
      disarm();
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('pointermove', onPointerMove);
      el.removeEventListener('pointerup', onPointerEnd);
      el.removeEventListener('pointercancel', onPointerEnd);
    },
    isArmed: () => armed,
    disarm,
    isConnected: () => el.isConnected,
  };
}
