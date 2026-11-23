/**
 * Screen-size tier — the html::after sentinel truth (CSS-as-truth).
 *
 * The breakpoint tiers live ONLY in _screensize.scss (`html::after { content:
 * 'phone' | 'tablet' | 'desktop' }`). LayoutService owns the stateful side
 * (cached tier + 'layout:screen-size' events); this helper is the shared,
 * dependency-free READ for modules that must not import LayoutService (its
 * import graph reaches the whole shell — see focusUiSetting → focusShell).
 */

/** The breakpoint tiers of the html::after sentinel: phone <768 | tablet <1024 | desktop ≥1024. */
export type ScreenSize = 'phone' | 'tablet' | 'desktop';

/**
 * Read the current tier straight from the sentinel. Returns null when the
 * sentinel is unreadable (no DOM — tests, early boot — or stylesheet not
 * applied yet). Callers decide the fallback: Lying 'desktop' here would get
 * CACHED by stateful readers and outlive the boot window (an unreadable
 * sentinel means no stylesheet, which for consumers like the Data Saver
 * switch means the opposite tier — the CSS hiding it isn't active either).
 */
export function readScreenSizeSentinel(): ScreenSize | null {
  try {
    const content = getComputedStyle(
      document.documentElement,
      '::after'
    ).content;
    // CSS content comes with quotes: '"desktop"' or "'desktop'"
    const size = content.replace(/['"]/g, '') as ScreenSize;
    if (size === 'desktop' || size === 'tablet' || size === 'phone') {
      return size;
    }
  } catch {
    // Unreadable — fall through to null
  }
  return null;
}
