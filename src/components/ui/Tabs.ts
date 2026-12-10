/**
 * Tabs — central UI component for every `.tabs` row (Focus UI only).
 *
 * v2 phone: when the tab buttons don't fit their container, the row
 * collapses into an NnDropdown (the app's standard select design); when
 * room returns, the button row comes back. Selection works both ways —
 * picking an option clicks the underlying tab (all existing caller
 * wiring keeps working), and external active-class changes sync back
 * into the dropdown label.
 *
 * v2 desktop: the plain tab row ALWAYS stays — the v1 tab rows carry
 * over and overflow falls back to the `.tabs--scrollable` strip; a
 * dropdown on desktop is a deliberate native NnDropdown, never an
 * automatic collapse.
 *
 * The collapse variant is v2-only: v1 (classic interface) keeps the
 * classic `.tabs--scrollable` strip — the mode gates read the documented
 * `ui--focus` html class and the html::after mode sentinel (attach
 * skips in v1, check() flips live).
 *
 * JS lives here, all styling in styles/molecules/_tabs.scss — one central
 * component, same pattern as Tooltip / NnDropdown / Switch.
 *
 * Self-wiring: `Tabs.install()` (called once at boot) picks up every
 * `.tabs` element already in the DOM and everything mounted after it
 * (views, addons, lists, focus surfaces) — no call-site changes anywhere.
 * Per container a ResizeObserver drives the fit check; a detached
 * container disconnects itself.
 */

import { NnDropdown } from './NnDropdown';
import { escapeHtmlAttr } from '../../helpers/escapeHtml';

const OVERFLOW_TOLERANCE_PX = 1;
const COLLAPSED_CLASS = 'tabs--collapsed';
const DROPDOWN_CLASS = 'tabs__dropdown';

/**
 * The v2 mode gate, read as the documented html class (focusUiSetting:
 * "Gating works via the `ui--focus` class on <html>"). Read directly
 * instead of importing the helper — focusUiSetting drags the whole shell
 * mount into this component's boot chunk.
 */
const focusUiActive = (): boolean =>
  document.documentElement.classList.contains('ui--focus');

/**
 * The phone/wide gate, read CSS-as-truth from the canonical
 * src/styles/base/_screensize.scss sentinel (html::after: 'phone'
 * <768, 'tablet' 768–1023, 'desktop' ≥1024 — LayoutService reads the
 * same value): FV phone = the screensize phone tier, FV wide = tablet
 * + desktop. JS never measures the viewport.
 */
const PHONE_CONTENT = '"phone"';
const phoneMode = (): boolean =>
  getComputedStyle(document.documentElement, '::after').content ===
  PHONE_CONTENT;

/**
 * Forced-collapse flag (data-tabs-collapse="phone" on the container):
 * under 768px ($breakpoint-md — read via html::after, CSS-as-truth) the
 * dropdown shows REGARDLESS of fit. Short labels (Edit/Preview/Drafts)
 * always fit their row, so the fit-check alone would never collapse
 * them; the composer wants the typing area instead.
 */
const FORCED_COLLAPSE_ATTR = 'data-tabs-collapse';
/** The html::after value (with quotes) that forces the collapse. */
const PHONE_MEDIA_CONTENT = '"phone"';

export class Tabs {
  /** The document-level installer (mount watcher). */
  private static watcher: MutationObserver | null = null;
  /** Containers already wired (weak: removal lets them be collected). */
  private static wired = new WeakSet<HTMLElement>();

  /**
   * Start the global watcher. Idempotent — call once at boot; it covers
   * every .tabs element already in the DOM and everything mounted after.
   */
  static install(): void {
    if (Tabs.watcher) return;
    document.querySelectorAll<HTMLElement>('.tabs').forEach(el => {
      Tabs.attach(el);
    });
    Tabs.watcher = new MutationObserver(mutations => {
      for (const m of mutations) {
        m.addedNodes.forEach(node => {
          if (!(node instanceof HTMLElement)) return;
          if (node.classList.contains('tabs')) Tabs.attach(node);
          node
            .querySelectorAll<HTMLElement>('.tabs')
            .forEach(el => Tabs.attach(el));
        });
      }
    });
    Tabs.watcher.observe(document.body, { childList: true, subtree: true });
  }

  /**
   * Wire one `.tabs` container. Returns the disposer (used internally on
   * detachment; tests may use it too).
   */
  static attach(container: HTMLElement): () => void {
    if (Tabs.wired.has(container)) return () => {};
    // The collapse-to-dropdown variant is v2-only: v1 keeps the classic
    // horizontally-scrollable tab strip (.tabs--scrollable). Unwired rows
    // in v1 stay plain; rows wired under v2 drop their dropdown via the
    // live gate in check() when the interface flips.
    if (!focusUiActive()) return () => {};
    Tabs.wired.add(container);
    // Environments without ResizeObserver (tests): no wiring, the row
    // keeps its plain scroll behavior there.
    if (typeof ResizeObserver === 'undefined') return () => {};

    let dropdown: NnDropdown | null = null;
    let host: HTMLElement | null = null;
    let scheduled = false;
    let measurer: HTMLElement | null = null;
    // Identity marker (data-dropdown-identity on the container): the
    // value is a class name this row's collapsed dropdown carries ON
    // TOP of the generic chrome (host slot + NnDropdown root) — the
    // stable JS identification hook for callers that must tell one
    // tabs row's dropdown from another (e.g. the timeline's feed
    // filter). JS identifies via it; styling stays with the generic
    // classes.
    const identityClass = container.dataset.dropdownIdentity || '';

    const tabs = (): HTMLElement[] => [
      ...container.querySelectorAll<HTMLElement>(':scope > .tab'),
    ];

    /** One check per frame — the DOM writes here re-trigger the observers. */
    const schedule = (): void => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        check();
      });
    };

    /**
     * Dropdown label of one tab. Text tabs answer with their text; a tab
     * whose visible content is an image (the emoji picker's custom-emoji
     * tab) has none — its label would collapse to '' and both the menu
     * entry and the mirrored trigger render empty. There the label IS
     * the image (innerHTML — NnDropdown renders labels as HTML), so the
     * collapsed row still shows the emoji it stands for.
     */
    const tabLabel = (t: HTMLElement): string => {
      const img = t.querySelector('img');
      if (img) {
        const src = img.getAttribute('src') ?? '';
        const alt = img.getAttribute('alt') ?? '';
        return `<img class="custom-emoji" src="${escapeHtmlAttr(src)}" alt="${escapeHtmlAttr(alt)}" />`;
      }
      return (t.textContent || '').trim();
    };

    const buildDropdown = (): void => {
      const list = tabs();
      if (!list.length) return;
      const activeIndex = list.findIndex(t =>
        t.classList.contains('tab--active')
      );
      container.classList.add(COLLAPSED_CLASS);
      host = document.createElement('div');
      host.className = identityClass
        ? `${DROPDOWN_CLASS} ${identityClass}`
        : DROPDOWN_CLASS;
      container.appendChild(host);
      dropdown = new NnDropdown({
        options: list.map((t, i) => ({
          value: String(i),
          label: tabLabel(t),
        })),
        selectedValue: String(Math.max(0, activeIndex)),
        // Auto-width, like every dropdown: the collapsed pill hugs its
        // label instead of stretching over the whole row.
        width: 'auto',
        className: identityClass
          ? `${DROPDOWN_CLASS} ${identityClass}`
          : DROPDOWN_CLASS,
        // Selecting an option clicks the real tab — the caller's own
        // listener does the switching, Tabs only mirrors the result.
        onChange: value => tabs()[Number(value)]?.click(),
      });
      host.appendChild(dropdown.getElement());
    };

    const teardownDropdown = (): void => {
      dropdown?.destroy();
      dropdown = null;
      host?.remove();
      host = null;
      container.classList.remove(COLLAPSED_CLASS);
    };

    const syncActive = (): void => {
      if (!dropdown) return;
      const idx = tabs().findIndex(t => t.classList.contains('tab--active'));
      if (idx < 0) return;
      // Only write on an actual change: setValue rewrites the label/items,
      // and an unconditional write here would feed the MutationObserver
      // below its own tail (rAF loop, visual jitter).
      if (dropdown.getValue() !== String(idx)) dropdown.setValue(String(idx));
    };

    /**
     * Natural width of the plain button row, measured off-flow. While the
     * row is collapsed the live scrollWidth always equals clientWidth
     * (the dropdown fills the container), so the plain fit check would
     * tear the dropdown down, re-show the tabs, overflow, rebuild — an
     * oscillation that shakes the whole view. Cloning the tabs into a
     * hidden measurer (outside the observed container → no observer
     * feedback) answers "would the buttons fit again?" without touching
     * the live row.
     */
    const naturalRowWidth = (): number => {
      const list = tabs();
      if (!list.length) return 0;
      if (!measurer) {
        measurer = document.createElement('div');
        measurer.className = 'tabs tabs--measure';
      }
      measurer.replaceChildren(...list.map(t => t.cloneNode(true)));
      document.body.appendChild(measurer);
      const width = measurer.offsetWidth;
      measurer.remove();
      return width;
    };

    /** Forced mode (see FORCED_COLLAPSE_ATTR): phone widths collapse the
     * row no matter what fits. */
    const forcedByMedia = (): boolean =>
      container.getAttribute(FORCED_COLLAPSE_ATTR) === 'phone' &&
      getComputedStyle(document.documentElement, '::after').content ===
        PHONE_MEDIA_CONTENT;

    const check = (): void => {
      if (!container.isConnected) {
        // Self-cleanup: the row left the DOM (view re-render, teardown).
        ro.disconnect();
        mo.disconnect();
        if (onWindowResize) {
          window.removeEventListener('resize', onWindowResize);
        }
        Tabs.wired.delete(container);
        measurer?.remove();
        measurer = null;
        teardownDropdown();
        return;
      }
      // Live mode gate: the row stayed wired across an interface flip to
      // v1 — drop the dropdown and idle (the wiring survives a flip back
      // to v2; the fit-check resumes there).
      if (!focusUiActive()) {
        if (dropdown) teardownDropdown();
        return;
      }
      // v2 desktop: the plain tab row STAYS — the v1 tab rows carry over
      // and overflow falls back to the scrollable strip; a dropdown on
      // desktop is a deliberate native NnDropdown, never an automatic
      // collapse (the 646px content cap would otherwise collapse the
      // timeline row permanently at EVERY window size). The collapse
      // transform is the phone mechanism: forced rows always, other
      // phone rows via the fit-check below.
      if (!phoneMode()) {
        if (dropdown) teardownDropdown();
        return;
      }
      // Not yet laid out (hidden view at mount time): wait for a box.
      if (container.clientWidth === 0 && container.scrollWidth === 0) return;
      if (!dropdown) {
        const overflows =
          container.scrollWidth > container.clientWidth + OVERFLOW_TOLERANCE_PX;
        if (overflows || forcedByMedia()) buildDropdown();
      } else if (
        !forcedByMedia() &&
        naturalRowWidth() <= container.clientWidth + OVERFLOW_TOLERANCE_PX
      ) {
        // Room came back — restore the plain button row.
        teardownDropdown();
      } else {
        syncActive();
      }
    };

    const ro = new ResizeObserver(schedule);
    ro.observe(container);
    // Breakpoint crossings don't resize every container — forced rows
    // re-check on window resizes too (plain rows keep the fit-check
    // alone; a resize that matters always resizes the container).
    let onWindowResize: (() => void) | null = null;
    if (container.getAttribute(FORCED_COLLAPSE_ATTR) === 'phone') {
      onWindowResize = (): void => schedule();
      window.addEventListener('resize', onWindowResize);
    }
    // Active tab switches are class changes; rebuilds add/remove tabs.
    const mo = new MutationObserver(schedule);
    mo.observe(container, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    check();

    return () => {
      ro.disconnect();
      mo.disconnect();
      if (onWindowResize) {
        window.removeEventListener('resize', onWindowResize);
      }
      Tabs.wired.delete(container);
      measurer?.remove();
      measurer = null;
      teardownDropdown();
    };
  }
}
