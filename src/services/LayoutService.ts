/**
 * LayoutService - Screen-size tier broadcasting (v2)
 *
 * The classic layout modes ('default' | 'right-pane' | 'wide' | 'phone')
 * died with MainLayout (WP2 Phase B, docs/todos/v2-focus-ui.md): the Focus
 * shell owns the layout and is responsive on its own. What survives is the
 * screen-size tier cache — read from the html::after CSS sentinel
 * (CSS-as-truth, helpers/screenSize.ts) — and the 'layout:screen-size'
 * broadcast for tier-crossing consumers (InteractionStatusLine,
 * DataSaverService).
 */

import { TypedEventBus } from '../core/TypedEventBus';

/** The breakpoint tiers of the html::after sentinel:
 *  phone <768 | tablet <1024 | desktop ≥1024 — type + raw read live in
 *  helpers/screenSize.ts (re-exported here for the established import
 *  paths); this service caches the tier and broadcasts changes. */
export type { ScreenSize } from '../helpers/screenSize';
import { readScreenSizeSentinel, type ScreenSize } from '../helpers/screenSize';

export class LayoutService {
  private static instance: LayoutService;
  private eventBus: TypedEventBus;
  private currentScreenSize: ScreenSize = 'desktop';
  private resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor() {
    this.eventBus = TypedEventBus.getInstance();
    // At init there is no previous tier, so the historical 'desktop'
    // fallback applies (see detectScreenSize).
    this.currentScreenSize = readScreenSizeSentinel() ?? 'desktop';
    this.setupResizeListener();
  }

  public static getInstance(): LayoutService {
    if (!LayoutService.instance) {
      LayoutService.instance = new LayoutService();
    }
    return LayoutService.instance;
  }

  /**
   * Get current screen size category
   */
  public getScreenSize(): ScreenSize {
    return this.currentScreenSize;
  }

  /**
   * An unreadable sentinel keeps the previous tier (no phantom crossings
   * during the early-boot window).
   */
  private detectScreenSize(): ScreenSize {
    return readScreenSizeSentinel() ?? this.currentScreenSize;
  }

  /**
   * Setup window resize listener for responsive tier detection
   */
  private setupResizeListener(): void {
    window.addEventListener('resize', () => {
      // Debounce resize events
      if (this.resizeDebounceTimer) {
        clearTimeout(this.resizeDebounceTimer);
      }
      this.resizeDebounceTimer = setTimeout(() => {
        this.handleScreenSizeChange();
      }, 150);
    });
  }

  /**
   * Handle screen size change (e.g., window resize). Tier crossings are
   * their OWN contract: components that render mobile/desktop DOM variants
   * re-evaluate here — even when nothing else changed. Without this
   * event, a platform-static variant decision would survive the
   * breakpoint (e.g. an orientation change dragging a phone-merged
   * control into the tablet/desktop tiers).
   */
  private handleScreenSizeChange(): void {
    const newScreenSize = this.detectScreenSize();
    if (newScreenSize === this.currentScreenSize) return;

    const previousScreenSize = this.currentScreenSize;
    this.currentScreenSize = newScreenSize;

    this.eventBus.emit('layout:screen-size', {
      screenSize: newScreenSize,
      previousScreenSize,
    });
  }
}
