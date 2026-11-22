/**
 * LayoutService - Central Layout Mode Management
 *
 * Single source of truth for layout state:
 * - Manages current layout mode ('default' | 'right-pane' | 'wide' | 'phone')
 *   — 'wide' is the tablet mode (kept value for localStorage compatibility;
 *   UI and CSS class say tablet)
 * - Sets CSS class on <html> element for CSS-driven styling
 * - Emits 'layout:changed' event for reactive updates
 * - Handles Electron window resize for phone mode
 *
 * Platform Priority:
 * - Desktop (≥1024px): User preference applies
 * - Tablet (768-1023px): Forces 'wide' (tablet) mode
 * - Phone (<768px): Forces 'phone' mode
 *
 * @service LayoutService
 * @purpose Centralize layout mode logic, reduce scattered getLayoutMode() calls
 */

import {
  PerAccountLocalStorage,
  type LayoutMode,
} from './PerAccountLocalStorage';
import { TypedEventBus } from '../core/TypedEventBus';
import { isFocusUiEnabled } from '../helpers/focusUiSetting';
import { PlatformService } from './PlatformService';

/** The breakpoint tiers of the html::after sentinel (CSS-as-truth):
 *  phone <768 | tablet <1024 | desktop ≥1024 — type + raw read live in
 *  helpers/screenSize.ts (re-exported here for the established import
 *  paths); this service caches the tier and broadcasts changes. */
export type { ScreenSize } from '../helpers/screenSize';
import { readScreenSizeSentinel, type ScreenSize } from '../helpers/screenSize';

export class LayoutService {
  private static instance: LayoutService;
  private storage: PerAccountLocalStorage;
  private eventBus: TypedEventBus;
  private userPreference: LayoutMode = 'default';
  private effectiveMode: LayoutMode = 'default';
  private currentScreenSize: ScreenSize = 'desktop';
  private previousWindowWidth: number | null = null;
  private resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor() {
    this.storage = PerAccountLocalStorage.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    this.userPreference = this.storage.getLayoutMode();
    this.currentScreenSize = this.detectScreenSize();
    this.effectiveMode = this.calculateEffectiveMode();
    this.applyLayoutClass();
    this.setupResizeListener();
  }

  public static getInstance(): LayoutService {
    if (!LayoutService.instance) {
      LayoutService.instance = new LayoutService();
    }
    return LayoutService.instance;
  }

  /**
   * Get current effective layout mode (after platform priority applied)
   */
  public getCurrentMode(): LayoutMode {
    return this.effectiveMode;
  }

  /**
   * Get user's preferred mode (ignoring platform constraints)
   */
  public getUserPreference(): LayoutMode {
    return this.userPreference;
  }

  /**
   * Get current screen size category
   */
  public getScreenSize(): ScreenSize {
    return this.currentScreenSize;
  }

  /**
   * Check if user preference is being overridden by platform
   */
  public isForced(): boolean {
    const normalizedPref =
      this.userPreference === 'right-pane-rss'
        ? 'right-pane'
        : this.userPreference;
    return normalizedPref !== this.effectiveMode;
  }

  /**
   * Set user's preferred layout mode
   * - Updates storage
   * - Recalculates effective mode
   * - Applies CSS class
   * - Emits event
   * - Handles window resize for phone
   */
  public async setMode(mode: LayoutMode): Promise<void> {
    const previousMode = this.effectiveMode;
    this.userPreference = mode;
    this.storage.setLayoutMode(mode);

    // Recalculate effective mode based on platform
    this.effectiveMode = this.calculateEffectiveMode();
    this.applyLayoutClass();

    // Handle window resize for phone mode
    const _p = PlatformService.getInstance();
    if (_p.isDesktop) {
      await this.handleWindowResize(previousMode, this.effectiveMode);
    }

    // Emit event for components that need to react
    this.eventBus.emit('layout:changed', {
      mode: this.effectiveMode,
      previousMode,
    });
  }

  /**
   * Refresh mode from storage (e.g., after account switch)
   * Emits layout:changed when the effective mode changed — listeners own the
   * SCC mount/unmount and tab manager lifecycle, so a silent switch would
   * leave a blank (or stale-mounted) secondary column.
   */
  public refresh(): void {
    const previousMode = this.effectiveMode;
    this.userPreference = this.storage.getLayoutMode();
    this.currentScreenSize = this.detectScreenSize();
    this.effectiveMode = this.calculateEffectiveMode();
    this.applyLayoutClass();
    if (this.effectiveMode !== previousMode) {
      this.eventBus.emit('layout:changed', {
        mode: this.effectiveMode,
        previousMode,
      });
    }
  }

  /**
   * Check if current mode is phone
   */
  public isPhone(): boolean {
    return this.effectiveMode === 'phone';
  }

  /**
   * Check if current mode is tablet
   * (The stored preference value and LayoutMode stay 'wide' for localStorage
   * compatibility — UI and CSS class say tablet.)
   */
  public isTablet(): boolean {
    return this.effectiveMode === 'wide';
  }

  /**
   * Check if current mode is right-pane
   */
  public isRightPane(): boolean {
    return this.effectiveMode === 'right-pane';
  }

  /**
   * Check if current mode is default
   */
  public isDefault(): boolean {
    return this.effectiveMode === 'default';
  }

  /**
   * Check if secondary content should be visible
   * (Hidden in tablet ('wide') and 'phone' modes)
   */
  public isSecondaryVisible(): boolean {
    return this.effectiveMode !== 'wide' && this.effectiveMode !== 'phone';
  }

  /**
   * Check if sidebar should be visible
   * (Hidden in 'phone' mode)
   */
  public isSidebarVisible(): boolean {
    return this.effectiveMode !== 'phone';
  }

  /**
   * Detect screen size from the CSS pseudo-element sentinel — the shared
   * read lives in helpers/screenSize.ts. An unreadable sentinel keeps the
   * previous tier (no phantom crossings during the early-boot window); at
   * init there is no previous yet, so the historical 'desktop' fallback
   * applies.
   */
  private detectScreenSize(): ScreenSize {
    return readScreenSizeSentinel() ?? this.currentScreenSize ?? 'desktop';
  }

  /**
   * Calculate effective mode based on platform priority
   * - Desktop: User preference
   * - Tablet: Force wide
   * - Phone: Force phone
   */
  private calculateEffectiveMode(): LayoutMode {
    switch (this.currentScreenSize) {
      case 'phone':
        return 'phone';
      case 'tablet':
        return 'wide';
      case 'desktop':
      default:
        // RSS mode behaves exactly like right-pane; the compact timeline is a CSS-only marker.
        return this.userPreference === 'right-pane-rss'
          ? 'right-pane'
          : this.userPreference;
    }
  }

  /**
   * Apply CSS class to <html> element
   * Removes all layout classes, then adds current one
   */
  private applyLayoutClass(): void {
    const html = document.documentElement;
    const layoutClasses = [
      'layout--default',
      'layout--right-pane',
      'layout--tablet',
      'layout--phone',
      'layout--rss',
    ];

    // Remove all layout classes
    layoutClasses.forEach(cls => html.classList.remove(cls));

    // Focus UI (v2): the shell owns the layout and is responsive on its own —
    // the classic layout modes have no effect while it is active. The shell
    // mounts via the `ui--focus` gate class (helpers/focusUiSetting.ts).
    if (isFocusUiEnabled()) return;

    // Add current layout class (mode value 'wide' renders as the tablet class)
    html.classList.add(
      `layout--${this.effectiveMode === 'wide' ? 'tablet' : this.effectiveMode}`
    );

    // RSS variant behaves as right-pane; this marker only drives the compact timeline CSS.
    if (
      this.userPreference === 'right-pane-rss' &&
      this.effectiveMode === 'right-pane'
    ) {
      html.classList.add('layout--rss');
    }
  }

  /**
   * Setup window resize listener for responsive platform detection
   */
  private setupResizeListener(): void {
    window.addEventListener('resize', () => {
      // Debounce resize events
      if (this.resizeDebounceTimer) {
        clearTimeout(this.resizeDebounceTimer);
      }
      this.resizeDebounceTimer = setTimeout(() => {
        void this.handleScreenSizeChange();
      }, 150);
    });
  }

  /**
   * Handle screen size change (e.g., window resize)
   */
  private async handleScreenSizeChange(): Promise<void> {
    const newScreenSize = this.detectScreenSize();
    if (newScreenSize === this.currentScreenSize) return;

    const previousScreenSize = this.currentScreenSize;
    const previousMode = this.effectiveMode;
    this.currentScreenSize = newScreenSize;
    this.effectiveMode = this.calculateEffectiveMode();

    if (this.effectiveMode !== previousMode) {
      this.applyLayoutClass();

      // Emit event for components that need to react
      this.eventBus.emit('layout:changed', {
        mode: this.effectiveMode,
        previousMode,
        screenSize: this.currentScreenSize,
        forced: this.isForced(),
      });
    }

    // Tier crossings are their OWN contract: components that render
    // mobile/desktop DOM variants re-evaluate here — even when the
    // effective layout mode stayed the same (the tier is the CSS
    // sentinel truth, the mode is a layout decision). Without this
    // event, a platform-static variant decision would survive the
    // breakpoint (e.g. an orientation change dragging a phone-merged
    // control into the tablet/desktop tiers).
    this.eventBus.emit('layout:screen-size', {
      screenSize: newScreenSize,
      previousScreenSize,
    });
  }

  /**
   * Handle window resize when switching to/from phone mode
   */
  private async handleWindowResize(
    previousMode: LayoutMode,
    newMode: LayoutMode
  ): Promise<void> {
    try {
      const platform = PlatformService.getInstance();

      if (platform.isElectron) {
        if (newMode === 'phone' && previousMode !== 'phone') {
          const [width, height] = await window.electronAPI!.getWindowSize();
          this.previousWindowWidth = width;
          await window.electronAPI!.setWindowSize(390, height);
        } else if (newMode !== 'phone' && previousMode === 'phone') {
          const [, height] = await window.electronAPI!.getWindowSize();
          const restoreWidth = this.previousWindowWidth || 1200;
          await window.electronAPI!.setWindowSize(restoreWidth, height);
          this.previousWindowWidth = null;
        }
      }
    } catch {
      // Silently fail if window API not available (browser dev mode)
    }
  }
}
