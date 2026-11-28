/**
 * ViewNavigationController - Central Authority for View Navigation
 *
 * Single Responsibility: Route ALL view navigation requests
 * - Check LAYOUT_MODE setting (ONE place)
 * - Analyze click events (single/double/middle/modifier)
 * - Delegate to Tab System OR Router
 *
 * Benefits:
 * - Click handlers stay simple (ONE method call)
 * - Setting check in ONE place (not scattered)
 * - Easy to test (mock controller)
 * - No code duplication
 *
 * @service ViewNavigationController
 */

import { Router } from './Router';
import { viewTypeToPath } from '../helpers/sccRoute';
import { delegateToFocusUi } from '../helpers/focusUiNavigation';

export type ViewType =
  | 'single-note'
  | 'article'
  | 'follow-pack'
  | 'listing'
  | 'profile'
  | 'notifications'
  | 'messages';

export class ViewNavigationController {
  private static instance: ViewNavigationController;
  private router: Router;

  private constructor() {
    this.router = Router.getInstance();
  }

  public static getInstance(): ViewNavigationController {
    if (!ViewNavigationController.instance) {
      ViewNavigationController.instance = new ViewNavigationController();
    }
    return ViewNavigationController.instance;
  }

  /**
   * CENTRAL navigation method - called by ALL click handlers.
   * Focus UI (v2): while the shell is mounted, content renders inside its
   * focused surface column (no Router navigation). The seam is a plain
   * injected handler — see helpers/focusUiNavigation.ts. Unclaimed views
   * (auth/onboarding) navigate via Router as before.
   */
  public openView(
    viewType: ViewType,
    param?: string,
    event?: MouseEvent
  ): void {
    if (delegateToFocusUi(viewType, param, event)) return;
    this.navigateViaRouter(viewType, param);
  }

  /**
   * Delegate to Router
   */
  private navigateViaRouter(viewType: ViewType, param?: string): void {
    const path = this.buildRoutePath(viewType, param);
    this.router.navigate(path);
  }

  /**
   * Build route path for Router navigation
   */
  private buildRoutePath(viewType: ViewType, param?: string): string {
    return viewTypeToPath(viewType, param);
  }
}

/**
 * Singleton export for convenience
 */
export function getViewNavigationController(): ViewNavigationController {
  return ViewNavigationController.getInstance();
}
