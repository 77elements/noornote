/**
 * NnDropdown Component
 * Minimal JS + CSS-based dropdown with custom styling
 * Fully parametrized and reusable across multiple components
 *
 * @example
 * ```typescript
 * const dropdown = new NnDropdown({
 *   options: [
 *     { value: 'option1', label: 'Option 1' },
 *     { value: 'option2', label: 'Option 2' }
 *   ],
 *   selectedValue: 'option1',
 *   onChange: (value) => console.debug('Selected:', value),
 *   className: 'my-custom-class',
 *   width: '200px',
 *   searchable: true,
 *   dataAttributes: { 'note-id': 'abc123', 'user-id': 'xyz789' }
 * });
 *
 * // Mount to DOM
 * document.body.appendChild(dropdown.getElement());
 * ```
 */

import { flipMenuToFreeSpace } from '../../helpers/dropdownPositioning';
import {
  claimPopup,
  nextPopupId,
  releasePopup,
} from '../../helpers/popupExclusion';

export interface DropdownOption {
  value: string;
  label: string;
}

export interface NnDropdownOptions {
  /** Dropdown options */
  options: DropdownOption[];
  /** Currently selected value */
  selectedValue: string;
  /** Callback when selection changes */
  onChange: (value: string) => void;
  /** Optional CSS class name(s) to add to container */
  className?: string;
  /** Optional custom width (e.g., "200px", "100%", "auto") */
  width?: string;
  /** Optional type-to-filter search box at the top of the menu (for long lists) */
  searchable?: boolean;
  /** Placeholder for the search box (default "Search…") */
  searchPlaceholder?: string;
  /**
   * Trigger label when no option matches selectedValue (e.g. a neutral
   * "nothing picked" state). Falls back to the first option's label —
   * the historic behavior.
   */
  placeholder?: string;
  /** Optional data-* attributes as key-value pairs (e.g., { "note-id": "abc123" }) */
  dataAttributes?: Record<string, string>;
  /**
   * Sprite symbol id (e.g. 'icon-globe') → the ICON-ONLY trigger variant
   * (.nn-dropdown--icon): the trigger renders as the 2rem v2 circle,
   * the arrow disappears and the selection label stays in the DOM
   * visually hidden — screen readers keep the state and the
   * setValue/setCustomLabel paths work unchanged. Omit for the labeled
   * pill trigger.
   */
  icon?: string;
  /**
   * Accessible name for the trigger button (aria-label) — the icon-only
   * variant renders no visible text, so screen readers (and the toolbar's
   * nn-tooltip pass) need the action label here. Omit for the labeled
   * pill trigger.
   */
  triggerAriaLabel?: string;
  /**
   * Lift the open menu to <body> (position: fixed, anchored to the trigger).
   * DEFAULT ON: as a direct child of <body> the menu's backdrop-filter samples
   * the whole page, so the marble glass always blurs what is behind it — inline
   * menus inside nested/composited layout (scroll containers, contain, …) sample
   * an unreliable backdrop in Chromium. It also frees the menu from any
   * scroll-overflow ancestor clip. Searchable menus stay inline; opt out
   * explicitly with menuPortal: false if a truly inline menu is required.
   */
  menuPortal?: boolean;
}

export class NnDropdown {
  private element: HTMLElement;
  private options: DropdownOption[];
  private selectedValue: string;
  private onChange: (value: string) => void;
  private searchable: boolean;
  private menuPortal: boolean;
  private isOpen = false;
  /** Teardown callbacks registered via onDestroy() — run in destroy(). */
  private extraDisposers: Array<() => void> = [];
  /** App-wide popup slot id (popupExclusion) — one popup open at a time. */
  private readonly popupId = nextPopupId('nn-dropdown');

  // Portal bookkeeping (only used when menuPortal is set).
  private menuEl: HTMLElement | null = null;
  private triggerEl: HTMLElement | null = null;
  private menuHome: HTMLElement | null = null;

  /** All dropdowns with a menu currently portaled to <body> (max one visible). */
  private static openPortaled = new Set<NnDropdown>();

  // Stored so destroy() can detach them — the ISL creates one dropdown per note,
  // so anonymous document listeners would leak on every timeline card recycle.
  private readonly onDocumentClick = (e: MouseEvent): void => {
    const target = e.target as Node;
    if (
      this.isOpen &&
      !this.element.contains(target) &&
      !this.menuEl?.contains(target)
    ) {
      this.close();
    }
  };
  private readonly onDocumentKeydown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && this.isOpen) {
      this.close();
    }
  };
  // A portaled menu is anchored to the trigger's viewport position; re-anchor it
  // on scroll/resize. (Closing instead would be killed by unrelated scrolls, e.g.
  // the auto-scrolling system-log panel right next to the scc dropdown.) If the
  // owning view went away mid-open (container detached), self-destruct — the
  // portaled menu would otherwise linger under <body> as a visible ghost.
  private readonly onPortalReflow = (): void => {
    if (!this.isOpen || !this.menuPortal) return;
    if (!this.element.isConnected) {
      this.destroy();
      return;
    }
    this.positionPortalMenu();
  };

  constructor(config: NnDropdownOptions) {
    this.options = config.options;
    this.selectedValue = config.selectedValue;
    this.onChange = config.onChange;
    this.searchable = config.searchable ?? false;
    this.menuPortal = config.menuPortal ?? !this.searchable;
    this.element = this.createElement(config);
    this.setupEventListeners();
  }

  /**
   * Create dropdown structure
   */
  private createElement(config: NnDropdownOptions): HTMLElement {
    const container = document.createElement('div');
    container.className =
      `nn-dropdown ${this.searchable ? 'nn-dropdown--searchable' : ''} ${config.icon ? 'nn-dropdown--icon' : ''} ${config.className || ''}`
        .replace(/\s+/g, ' ')
        .trim();

    // Apply custom width if provided
    if (config.width) {
      container.style.width = config.width;
    }

    // Apply data-* attributes if provided
    if (config.dataAttributes) {
      Object.entries(config.dataAttributes).forEach(([key, value]) => {
        container.dataset[key] = value;
      });
    }

    const selectedOption = this.options.find(
      opt => opt.value === this.selectedValue
    );
    const selectedLabel =
      selectedOption?.label ??
      config.placeholder ??
      this.options[0]?.label ??
      '';

    const searchHtml = this.searchable
      ? `<li class="nn-dropdown__search"><input type="text" class="nn-dropdown__search-input" placeholder="${config.searchPlaceholder ?? 'Search…'}" /></li>`
      : '';

    container.innerHTML = `
      <button class="nn-dropdown__trigger" type="button"${
        config.triggerAriaLabel
          ? ` aria-label="${config.triggerAriaLabel}"`
          : ''
      }>
        ${config.icon ? `<svg class="nn-dropdown__icon" aria-hidden="true"><use href="#${config.icon}"/></svg>` : ''}
        <span class="nn-dropdown__label">${selectedLabel}</span>
        <span class="nn-dropdown__arrow" aria-hidden="true"></span>
      </button>
      <ul class="nn-dropdown__menu" role="listbox">
        ${searchHtml}
        ${this.options
          .map(
            option => `
          <li
            class="nn-dropdown__item ${option.value === this.selectedValue ? 'nn-dropdown__item--selected' : ''}"
            data-value="${option.value}"
            role="option"
            aria-selected="${option.value === this.selectedValue}"
          >
            ${option.label}
          </li>
        `
          )
          .join('')}
      </ul>
    `;

    return container;
  }

  /**
   * Setup event listeners
   */
  private setupEventListeners(): void {
    const trigger = this.element.querySelector('.nn-dropdown__trigger');
    const items = this.element.querySelectorAll('.nn-dropdown__item');
    this.triggerEl = trigger as HTMLElement | null;
    this.menuEl = this.element.querySelector('.nn-dropdown__menu');

    // Toggle dropdown
    trigger?.addEventListener('click', e => {
      e.stopPropagation();
      this.toggle();
    });

    // Select option
    items.forEach(item => {
      item.addEventListener('click', e => {
        e.stopPropagation();
        const value = (item as HTMLElement).dataset.value;
        // Truthy check rejected legitimate empty-string values used by
        // "(default)" / "(none)" entries — picking them was meant to clear
        // the slot, but the click was silently dropped.
        if (value !== undefined) {
          this.selectOption(value);
        }
      });
    });

    // Type-to-filter search (long lists)
    if (this.searchable) {
      const input = this.element.querySelector(
        '.nn-dropdown__search-input'
      ) as HTMLInputElement | null;
      input?.addEventListener('click', e => e.stopPropagation());
      input?.addEventListener('keydown', e => e.stopPropagation());
      input?.addEventListener('input', () => this.filterItems(input.value));
    }

    // Close on click outside
    document.addEventListener('click', this.onDocumentClick);

    // Close on ESC key
    document.addEventListener('keydown', this.onDocumentKeydown);
  }

  /** Show only items whose label contains the query (case-insensitive). */
  private filterItems(query: string): void {
    const q = query.trim().toLowerCase();
    this.element.querySelectorAll('.nn-dropdown__item').forEach(item => {
      const label = (item.textContent || '').trim().toLowerCase();
      (item as HTMLElement).style.display =
        !q || label.includes(q) ? '' : 'none';
    });
  }

  /** Clear the search box and unhide all items. */
  private resetFilter(): void {
    if (!this.searchable) return;
    const input = this.element.querySelector(
      '.nn-dropdown__search-input'
    ) as HTMLInputElement | null;
    if (input) input.value = '';
    this.element.querySelectorAll('.nn-dropdown__item').forEach(item => {
      (item as HTMLElement).style.display = '';
    });
  }

  /**
   * Toggle dropdown
   */
  private toggle(): void {
    if (this.isOpen) {
      this.close();
    } else {
      this.open();
    }
  }

  /**
   * Open dropdown
   */
  private open(): void {
    // Claim the app-wide popup slot — closes any other open popup
    // (inline menus included; the openPortaled loop below stays for
    // portaled ghost cleanup).
    claimPopup(this.popupId, () => this.close(), this.element);
    this.isOpen = true;
    this.element.classList.add('nn-dropdown--open');

    if (this.menuPortal && this.menuEl) {
      // Only one portaled menu can be open app-wide: an earlier instance whose
      // close() never ran (view switch destroyed it mid-open) would otherwise
      // linger under <body> as a visible ghost panel.
      NnDropdown.openPortaled.forEach(d => {
        if (d !== this) d.close();
      });
      // Lift the menu out to <body> so an ancestor's scroll-overflow clip (e.g.
      // the horizontally-scrollable scc tab strip) can't hide it, then anchor it
      // to the trigger with fixed positioning.
      if (!this.menuHome) this.menuHome = this.menuEl.parentElement;
      document.body.appendChild(this.menuEl);
      this.menuEl.classList.add('nn-dropdown__menu--portaled');
      this.positionPortalMenu();
      NnDropdown.openPortaled.add(this);
      window.addEventListener('scroll', this.onPortalReflow, true);
      window.addEventListener('resize', this.onPortalReflow);
    } else {
      this.positionMenu();
    }

    if (this.searchable) {
      const input = (this.menuEl ?? this.element).querySelector(
        '.nn-dropdown__search-input'
      ) as HTMLInputElement | null;
      // Focus after the menu becomes visible.
      setTimeout(() => input?.focus(), 0);
    }
  }

  /**
   * Anchor a portaled (position: fixed) menu to the trigger's viewport rect.
   * Drops down / left-aligned by default; flips to right-align or drop-up when
   * that would overflow the viewport.
   */
  private positionPortalMenu(): void {
    const menu = this.menuEl;
    const trigger = this.triggerEl;
    if (!menu || !trigger) return;

    const t = trigger.getBoundingClientRect();
    const m = 8;
    const menuW = menu.offsetWidth;
    const menuH = menu.offsetHeight;

    let top = t.bottom + 4;
    let left = t.left;

    if (left + menuW > window.innerWidth - m) {
      left = Math.max(m, t.right - menuW);
    }
    if (top + menuH > window.innerHeight - m) {
      if (t.top - menuH - 4 > m) {
        top = t.top - menuH - 4;
      } else {
        // Neither side fits (long menu near the viewport bottom): clamp the
        // menu inside the viewport — its body scrolls (max-height + overflow-y).
        top = Math.max(m, window.innerHeight - m - menuH);
      }
    }

    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }

  /**
   * Flip the menu toward whichever side/vertical has room. The menu anchors to
   * the trigger's right edge and drops down by default (see SCSS); the shared
   * helper re-anchors left / drops up when that would overflow. Measured after
   * opening, so it adapts to any menu width without hardcoded guesses.
   */
  private positionMenu(): void {
    const menu = this.element.querySelector(
      '.nn-dropdown__menu'
    ) as HTMLElement | null;
    const trigger = this.element.querySelector(
      '.nn-dropdown__trigger'
    ) as HTMLElement | null;
    if (!menu || !trigger) return;

    flipMenuToFreeSpace(this.element, menu);
  }

  /**
   * Close dropdown
   */
  private close(): void {
    this.isOpen = false;
    releasePopup(this.popupId);
    this.element.classList.remove('nn-dropdown--open');

    if (this.menuPortal && this.menuEl) {
      this.menuEl.classList.remove('nn-dropdown__menu--portaled');
      this.menuEl.style.top = '';
      this.menuEl.style.left = '';
      // Return the menu to its home so the normal descendant CSS applies again.
      if (this.menuHome) this.menuHome.appendChild(this.menuEl);
      NnDropdown.openPortaled.delete(this);
      window.removeEventListener('scroll', this.onPortalReflow, true);
      window.removeEventListener('resize', this.onPortalReflow);
    }

    this.resetFilter();
  }

  /**
   * Select option
   */
  private selectOption(value: string): void {
    const selectedOption = this.options.find(opt => opt.value === value);
    if (!selectedOption) return;

    this.selectedValue = value;

    // Update label (innerHTML: labels may carry an <img> — see the
    // Tabs collapsed-row image labels; plain-text labels render
    // identically either way).
    const label = this.element.querySelector('.nn-dropdown__label');
    if (label) {
      label.innerHTML = selectedOption.label;
    }

    // Update selected state
    const items = this.element.querySelectorAll('.nn-dropdown__item');
    items.forEach(item => {
      const itemValue = (item as HTMLElement).dataset.value;
      if (itemValue === value) {
        item.classList.add('nn-dropdown__item--selected');
        item.setAttribute('aria-selected', 'true');
      } else {
        item.classList.remove('nn-dropdown__item--selected');
        item.setAttribute('aria-selected', 'false');
      }
    });

    // Close dropdown
    this.close();

    // Trigger onChange callback
    this.onChange(value);
  }

  /**
   * Set a custom display label without changing the selected value
   * Used for showing date ranges like "Mar 1 – Mar 3" while value stays "time-range"
   */
  public setCustomLabel(text: string): void {
    const label = this.element.querySelector('.nn-dropdown__label');
    if (label) {
      label.textContent = text;
    }
  }

  /**
   * Get selected value
   */
  public getValue(): string {
    return this.selectedValue;
  }

  /**
   * Set value programmatically (does NOT trigger onChange callback)
   */
  public setValue(value: string): void {
    const selectedOption = this.options.find(opt => opt.value === value);
    if (!selectedOption) return;

    this.selectedValue = value;

    // Update label (innerHTML: labels may carry an <img> — see the
    // Tabs collapsed-row image labels; plain-text labels render
    // identically either way).
    const label = this.element.querySelector('.nn-dropdown__label');
    if (label) {
      label.innerHTML = selectedOption.label;
    }

    // Update selected state
    const items = this.element.querySelectorAll('.nn-dropdown__item');
    items.forEach(item => {
      const itemValue = (item as HTMLElement).dataset.value;
      if (itemValue === value) {
        item.classList.add('nn-dropdown__item--selected');
        item.setAttribute('aria-selected', 'true');
      } else {
        item.classList.remove('nn-dropdown__item--selected');
        item.setAttribute('aria-selected', 'false');
      }
    });
  }

  /**
   * Get DOM element
   */
  public getElement(): HTMLElement {
    return this.element;
  }

  /**
   * Cleanup
   */
  /**
   * Register a teardown callback for destroy() — for mounters that attach
   * something to this dropdown's DOM (e.g. an nn-tooltip on the trigger).
   */
  public onDestroy(disposer: () => void): void {
    this.extraDisposers.push(disposer);
  }

  public destroy(): void {
    // Teardown callbacks registered by mounters (e.g. an nn-tooltip
    // attached to the trigger) — run BEFORE the element goes away.
    this.extraDisposers.forEach(dispose => dispose());
    this.extraDisposers = [];
    // A destroyed open dropdown must not leave its popup claim behind.
    if (this.isOpen) this.close();
    document.removeEventListener('click', this.onDocumentClick);
    document.removeEventListener('keydown', this.onDocumentKeydown);
    window.removeEventListener('scroll', this.onPortalReflow, true);
    window.removeEventListener('resize', this.onPortalReflow);
    NnDropdown.openPortaled.delete(this);
    // A portaled menu lives under <body>; drop it so it doesn't outlive us.
    if (this.menuEl && this.menuEl.parentElement === document.body) {
      this.menuEl.remove();
    }
    this.element.remove();
  }
}
