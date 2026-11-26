/**
 * Auth/onboarding host seam — the v1↔v2 boundary helper for the classic
 * auth screens (sibling of focusUiNavigation.ts, same injected pattern:
 * v1-side code never imports src/shell).
 *
 * While the Focus Shell is mounted it owns the screen (`.main-layout` is
 * display:none under `html.ui--focus`), so the classic auth screens
 * (login, welcome, setup) must render into the shell's stage slot instead
 * of `.primary-content`. The shell registers its host element at mount
 * and clears the seam on unmount — with no host registered, consumers
 * fall back to the classic container, which keeps v1 behavior identical.
 */

let host: HTMLElement | null = null;

/** Register the shell's auth slot (mount), or null (unmount). */
export function setFocusUiAuthHost(el: HTMLElement | null): void {
  host = el;
}

/**
 * The render root for auth/onboarding screens: the shell's stage slot
 * under v2, null under classic (consumer falls back to .primary-content).
 */
export function getFocusUiAuthHost(): HTMLElement | null {
  return host;
}
