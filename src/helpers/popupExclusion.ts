/**
 * App-wide popup mutual exclusion — exactly ONE popup chain (emoji/GIF
 * picker, relay dropdown, NnDropdown menu) stays open at a time: opening
 * one closes the previously opened one, so a tap on a second composer
 * round button never leaves the first button's popup floating beside it.
 *
 * Claims form a NESTED CHAIN, anchored by each claimant's element: a
 * popup that lives INSIDE another one (the emoji picker's custom-emoji
 * pack NnDropdown) does not close its host — everything else does. The
 * chain keeps the teardown order correct too: hiding an outer popup
 * closes the inner ones first (a portaled inner menu would otherwise
 * linger under <body> as a ghost).
 *
 * Every popup claims the slot on open, carrying its own close; release
 * runs on the popup's own close/destroy paths.
 */
interface Claim {
  id: string;
  close: () => void;
  element: HTMLElement;
}

/** Open claims, outermost first — always a containment chain. */
const stack: Claim[] = [];

/** Per-instance ids — release() must never touch a sibling instance's claim. */
let seq = 0;

export function nextPopupId(prefix: string): string {
  return `${prefix}#${++seq}`;
}

export function claimPopup(
  id: string,
  close: () => void,
  element: HTMLElement
): void {
  // Close every open popup that does not CONTAIN the new one (mutual
  // exclusion); the ancestor tail of the chain hosts the new popup and
  // stays. Splice BEFORE closing — the close path releases its own id,
  // which must be a no-op by then.
  for (let i = stack.length - 1; i >= 0; i--) {
    const claim = stack[i]!;
    if (claim.element.contains(element)) break;
    stack.splice(i, 1);
    claim.close();
  }
  stack.push({ id, close, element });
}

export function releasePopup(id: string): void {
  const idx = stack.findIndex(claim => claim.id === id);
  if (idx === -1) return;
  // Drop the claim AND everything nested inside it (inner first) — a
  // host going away must take its children with it.
  for (let i = stack.length - 1; i >= idx; i--) {
    const claim = stack[i]!;
    stack.splice(i, 1);
    if (i > idx) claim.close();
  }
}

/**
 * Close EVERY open popup (outermost first, each claim's own close runs —
 * the close path's release() is a no-op by then, same as claimPopup's
 * splice-before-close). The central view-switch takedown: a popup whose
 * owning view went away must never ride along into the next view (the
 * SNV zap-pill ghost, 2026-11-30). Callers: FocusStage.open / close /
 * closeDetachedDetail — every object switch, object close and detail
 * unwind passes through one of them.
 */
export function closeAllPopups(): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    const claim = stack[i]!;
    stack.splice(i, 1);
    claim.close();
  }
}
