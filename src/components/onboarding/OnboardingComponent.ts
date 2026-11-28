/**
 * Onboarding Component
 * Handles the /welcome landing page:
 * - PCC: Hero section (benefits) + Public read-only timeline
 * - SCC: Onboarding carousel ("What is Nostr?") + CTA buttons
 */

import { GLOBAL_KEY_HAS_KEY } from '../../helpers/globalStorageKeys';
import { Router } from '../../services/Router';
import { setupCarouselNavigation } from '../../helpers/CarouselHelper';
import { getImageViewer } from '../ui/ImageViewer';
import { PublicTimelineComponent } from './PublicTimelineComponent';
import { getFocusUiAuthHost } from '../../helpers/focusUiAuthHost';
import { _ } from '../../i18n';

export class OnboardingComponent {
  private router: Router;
  private publicTimeline: PublicTimelineComponent | null = null;

  constructor() {
    this.router = Router.getInstance();
  }

  /**
   * Render root for the onboarding screens: the shell's stage slot under
   * v2 (helpers/focusUiAuthHost.ts), the classic `.primary-content`
   * container otherwise.
   */
  private renderTarget(): HTMLElement | null {
    return getFocusUiAuthHost() ?? document.querySelector('.primary-content');
  }

  /**
   * Show the marketing landing page (Hero + Public Timeline)
   * Renders into PCC (.primary-content)
   */
  public showWelcomeScreen(): void {
    const primaryContent = this.renderTarget();
    if (!primaryContent) return;

    // Cleanup previous timeline if any
    this.destroyTimeline();

    primaryContent.innerHTML = `
      <div class="view-content view-content--onboarding">
        <!-- HERO SECTION (Banner 02 - Benefits) -->
        <section class="welcome-hero">
          <span class="welcome-hero__brand" role="img" aria-label="NoorNote" title="NoorNote"> <!-- i18n-ok brand -->
            <svg class="welcome-hero__logo" aria-hidden="true"><use href="#nn-logo"/></svg>
            <span class="welcome-hero__wordmark" aria-hidden="true">oorNote</span> <!-- i18n-ok brand -->
          </span>
          <h1 class="welcome-hero__headline">${_('Your voice.<br><em>Unstoppable.</em>')}</h1>
          <p class="welcome-hero__tagline">${_('NoorNote is social media built on open protocol<br>no company controls it - not even us')}</p>

          <div class="welcome-hero__benefits">
            <div class="welcome-hero__benefit">
              <div class="welcome-hero__benefit-icon">🛡️</div>
              <div class="welcome-hero__benefit-title">${_("Can't be censored")}</div>
              <span class="welcome-hero__badge">${_('structurally impossible')}</span>
              <div class="welcome-hero__benefit-desc">${_('Your posts live on decentralized relays. No single entity can remove them.')}</div>
            </div>
            <div class="welcome-hero__benefit">
              <div class="welcome-hero__benefit-icon">🔑</div>
              <div class="welcome-hero__benefit-title">${_("Can't be deleted")}</div>
              <span class="welcome-hero__badge">${_('you hold the keys')}</span>
              <div class="welcome-hero__benefit-desc">${_('Your account is a cryptographic key. Nobody can suspend, ban, or take it away.')}</div>
            </div>
            <div class="welcome-hero__benefit">
              <div class="welcome-hero__benefit-icon">⚡</div>
              <div class="welcome-hero__benefit-title">${_('Earn with every post')}</div>
              <span class="welcome-hero__badge">${_('instant, no middleman')}</span>
              <div class="welcome-hero__benefit-desc">${_('Receive Bitcoin tips (Zaps) directly. No platform cut, no payout threshold.')}</div>
            </div>
          </div>

          <div class="welcome-hero__cta">
            <button class="btn-v2 btn-v2--filled" data-action="new-to-nostr">${_('Create my account')}</button>
            <button class="btn-v2 btn-v2--outline" data-action="has-key">${_('I already have a key')}</button>
          </div>
          <p class="welcome-hero__note">${_('Ready in 2 minutes. No email. No phone number.')}</p>
        </section>

        <!-- PUBLIC TIMELINE -->
        <section class="public-timeline">
          <div class="public-timeline__header">
            <h2>${_("See what's happening on NoorNote")}</h2>
            <div class="public-timeline__refresh-slot"></div>
          </div>
          <div class="public-timeline__container"></div>
        </section>
      </div>
    `;

    // Initialize public timeline
    const timelineContainer = primaryContent.querySelector(
      '.public-timeline__container'
    ) as HTMLElement;
    if (timelineContainer) {
      this.publicTimeline = new PublicTimelineComponent(timelineContainer);
    }

    this.setupWelcomeViewListeners();
    this.setupSCCOnboarding();
  }

  /**
   * Setup listeners for welcome view CTA buttons
   */
  private setupWelcomeViewListeners(): void {
    const primaryContent = this.renderTarget();
    if (!primaryContent) return;

    // "Create my account" button → Start wizard directly
    const newToNostrBtn = primaryContent.querySelector(
      '[data-action="new-to-nostr"]'
    );
    if (newToNostrBtn) {
      newToNostrBtn.addEventListener('click', async () => {
        const { AccountSetupWizard } = await import('./AccountSetupWizard');
        const wizard = new AccountSetupWizard();
        wizard.show();
      });
    }

    // "I already have a key" button
    const hasKeyBtn = primaryContent.querySelector('[data-action="has-key"]');
    if (hasKeyBtn) {
      hasKeyBtn.addEventListener('click', () => {
        localStorage.setItem(GLOBAL_KEY_HAS_KEY, 'true');
        this.router.navigate('/login');
      });
    }
  }

  /**
   * Setup the SCC (Secondary Content Column) with onboarding carousel
   * Replaces the system logs tab content on /welcome
   */
  private setupSCCOnboarding(): void {
    const sccBody = document.querySelector('.secondary-content-body');
    const sccTabs = document.querySelector('#sidebar-tabs');
    if (!sccBody || !sccTabs) return;

    // Save original SCC content for restoration
    const systemLogTab = sccTabs.querySelector(
      '[data-tab="system-log"]'
    ) as HTMLElement;
    if (systemLogTab) {
      systemLogTab.style.display = 'none';
    }

    // Create the onboarding tab
    const onboardingTab = document.createElement('button');
    onboardingTab.className = 'tab tab--active';
    onboardingTab.dataset.tab = 'welcome-onboarding';
    onboardingTab.textContent = _('Get Started');
    sccTabs.prepend(onboardingTab);

    // Deactivate system-log tab
    const systemLogContent = sccBody.querySelector(
      '[data-tab-content="system-log"]'
    ) as HTMLElement;
    if (systemLogContent) {
      systemLogContent.classList.remove('tab-content--active');
    }

    // Create onboarding content
    const onboardingContent = document.createElement('div');
    onboardingContent.className =
      'tab-content tab-content--active scc-onboarding';
    onboardingContent.dataset.tabContent = 'welcome-onboarding';
    onboardingContent.innerHTML = `
      <h3 class="scc-onboarding__title">${_('What is Nostr?')}</h3>
      <div class="scc-onboarding__carousel">
        <div class="nn-carousel">
          <div class="nn-carousel-slides">
            <div class="nn-carousel-slide active" data-slide="0">
              <img src="${import.meta.env.BASE_URL}images/nostr-illustration.jpeg" alt="${_('How Nostr works')}" class="nn-carousel-image" />
              <p class="mini" style="text-align: end; margin-top: 0;">${_('Nostr illustration by @awayuki')}</p>
              <p>${_('<strong>Nostr</strong> stands for "Notes and Other Stuff Transmitted by Relays". It\'s a simple, open protocol that enables truly decentralized social networking.')}</p>
            </div>
            <div class="nn-carousel-slide" data-slide="1">
              <h3>${_('Relays: The Network')}</h3>
              <p>${_("Unlike traditional platforms, Nostr doesn't have a central server. Instead, it uses <strong>relays</strong>, independent servers that store and forward your messages.")}</p>
              <p>${_('You can connect to multiple relays at once. If one goes down, your content lives on through others. No single point of failure.')}</p>
            </div>
            <div class="nn-carousel-slide" data-slide="2">
              <h3>${_('Keys: Your Identity')}</h3>
              <p>${_('Your identity on Nostr is a <strong>cryptographic key pair</strong>')}:</p>
              <ul>
                <li>${_('<strong>Public key (npub)</strong>, your username, shareable with anyone')}</li>
                <li>${_('<strong>Private key (nsec)</strong>, your password, never share this!')}</li>
              </ul>
              <p>${_('You own your identity. No company can ban you or delete your account.')}</p>
            </div>
            <div class="nn-carousel-slide" data-slide="3">
              <h3>${_('Why Nostr?')}</h3>
              <ul>
                <li>${_('<strong>Censorship-resistant</strong>, no central authority can silence you')}</li>
                <li>${_('<strong>Portable identity</strong>, take your followers anywhere')}</li>
                <li>${_('<strong>Interoperable</strong>, use any client you like')}</li>
                <li>${_('<strong>Simple</strong>, built on proven cryptography')}</li>
              </ul>
            </div>
          </div>
          <div class="nn-pager">
            <button class="btn-v2 btn-v2--circle btn-v2--light" type="button" data-action="prev-slide" disabled aria-label="${_('Previous')}"><svg width="20" height="20"><use href="#icon-caret-left"/></svg></button>
            <span class="nn-pager__dots"></span>
            <button class="btn-v2 btn-v2--circle btn-v2--light" type="button" data-action="next-slide" aria-label="${_('Next')}"><svg width="20" height="20"><use href="#icon-caret-right"/></svg></button>
          </div>
        </div>
      </div>
    `;

    sccBody.prepend(onboardingContent);

    // Setup carousel navigation
    const carousel = onboardingContent.querySelector(
      '.nn-carousel'
    ) as HTMLElement;
    if (carousel) {
      setupCarouselNavigation(carousel);
    }

    // Carousel image click to enlarge
    const carouselImage = onboardingContent.querySelector(
      '.nn-carousel-image'
    ) as HTMLImageElement;
    if (carouselImage) {
      carouselImage.style.cursor = 'pointer';
      carouselImage.addEventListener('click', () => {
        getImageViewer().open({ images: [carouselImage.src] });
      });
    }
  }

  /**
   * Restore the SCC to its default state (system logs)
   * Called when navigating away from /welcome
   */
  public restoreSCC(): void {
    const sccBody = document.querySelector('.secondary-content-body');
    const sccTabs = document.querySelector('#sidebar-tabs');
    if (!sccBody || !sccTabs) return;

    // Remove onboarding tab
    const onboardingTab = sccTabs.querySelector(
      '[data-tab="welcome-onboarding"]'
    );
    if (onboardingTab) {
      onboardingTab.remove();
    }

    // Remove onboarding content
    const onboardingContent = sccBody.querySelector(
      '[data-tab-content="welcome-onboarding"]'
    );
    if (onboardingContent) {
      onboardingContent.remove();
    }

    // Restore system log tab visibility and active state
    const systemLogTab = sccTabs.querySelector(
      '[data-tab="system-log"]'
    ) as HTMLElement;
    if (systemLogTab) {
      systemLogTab.style.display = '';
      systemLogTab.classList.add('tab--active');
    }

    const systemLogContent = sccBody.querySelector(
      '[data-tab-content="system-log"]'
    ) as HTMLElement;
    if (systemLogContent) {
      systemLogContent.classList.add('tab-content--active');
    }
  }

  /**
   * Cleanup the public timeline
   */
  public destroyTimeline(): void {
    if (this.publicTimeline) {
      this.publicTimeline.destroy();
      this.publicTimeline = null;
    }
  }

  /**
   * Redirect to wizard (for /createnewaccount route compatibility)
   */
  public showCreateAccountScreen(): void {
    void import('./AccountSetupWizard').then(({ AccountSetupWizard }) => {
      const wizard = new AccountSetupWizard();
      wizard.show();
    });
  }
}
