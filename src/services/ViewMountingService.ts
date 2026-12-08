/**
 * ViewMountingService
 *
 * Mounts the auth/onboarding views into the Focus UI stage's auth slot
 * (helpers/focusUiAuthHost). Since the 2.0 flip the shell owns the screen:
 * the classic view registry (timeline, settings, addons, …) died with
 * MainLayout — every non-auth viewType is a no-op here.
 */

import type { AuthComponent } from '../components/auth/AuthComponent';
import type { OnboardingComponent } from '../components/onboarding/OnboardingComponent';
import { SystemLogger } from './SystemLogger';

/**
 * View types that mount while the Focus UI (v2) is active: the
 * auth/onboarding flow has no v2 equivalent — without it nobody could
 * log in or out from the shell. Everything else is owned by the shell
 * (docs/todos/v2-focus-ui.md, WP2 Phase B).
 */
const FOCUS_UI_ALLOWED_VIEWS = new Set([
  'welcome',
  'create-account',
  'not-logged-in',
  'profile-setup',
]);

export class ViewMountingService {
  private static instance: ViewMountingService;

  private systemLogger = SystemLogger.getInstance();
  /** Auth/onboarding flow — MainLayout-independent since WP2 (the shell
   *  hosts these views via helpers/focusUiAuthHost). Lazy + cached: one
   *  instance per app run, so the welcome timeline created by
   *  showWelcomeScreen is the same one cleanupWelcome tears down. */
  private authComponent: AuthComponent | null = null;
  private onboardingComponent: OnboardingComponent | null = null;

  private constructor() {}

  public static getInstance(): ViewMountingService {
    if (!ViewMountingService.instance) {
      ViewMountingService.instance = new ViewMountingService();
    }
    return ViewMountingService.instance;
  }

  /**
   * Mount an auth/onboarding view. Auth/onboarding components pick their
   * render target themselves: the stage auth slot under the Focus UI
   * (helpers/focusUiAuthHost). Every other viewType is owned by the shell
   * and intentionally not mounted here (their constructors fetch feeds —
   * hidden mounting would run exactly the background fetching the Focus
   * UI exists to avoid).
   */
  public async mountView(viewType: string, param?: string): Promise<void> {
    if (!FOCUS_UI_ALLOWED_VIEWS.has(viewType)) return;

    this.systemLogger.clearPageLogs();

    // Cleanup welcome page resources when navigating away
    if (viewType !== 'welcome') {
      this.onboardingComponent?.restoreSCC();
      this.onboardingComponent?.destroyTimeline();
    }

    await this.mountLayoutView(viewType, param);
  }

  /** Auth/onboarding views. Returns true if the viewType was handled. */
  private async mountLayoutView(
    viewType: string,
    param?: string
  ): Promise<boolean> {
    switch (viewType) {
      case 'welcome':
        (await this.getOnboardingComponent()).showWelcomeScreen();
        return true;
      case 'create-account':
        (await this.getOnboardingComponent()).showCreateAccountScreen();
        return true;
      case 'not-logged-in':
        (await this.getAuthComponent()).showLoginScreen();
        return true;
      case 'profile-setup':
        void import('../components/onboarding/AccountSetupWizard').then(
          ({ AccountSetupWizard }) => {
            const wizard = new AccountSetupWizard();
            wizard.show(param);
          }
        );
        return true;
      default:
        return false;
    }
  }

  /** Lazy + dynamic: a static edge here would drag the auth/onboarding
   *  graph (→ lists/file.ts → SystemLogger) into every boot import chain
   *  and break module-init order (TDZ). Auth code loads on first auth view. */
  private async getAuthComponent(): Promise<AuthComponent> {
    if (!this.authComponent) {
      const { AuthComponent: C } = await import(
        '../components/auth/AuthComponent'
      );
      this.authComponent = new C();
    }
    return this.authComponent;
  }

  private async getOnboardingComponent(): Promise<OnboardingComponent> {
    if (!this.onboardingComponent) {
      const { OnboardingComponent: C } = await import(
        '../components/onboarding/OnboardingComponent'
      );
      this.onboardingComponent = new C();
    }
    return this.onboardingComponent;
  }
}
