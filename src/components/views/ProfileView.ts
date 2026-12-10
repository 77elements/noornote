/**
 * ProfileView Component
 * Displays user profile (NIP-01 + NIP-24) with user timeline
 * Timeline is rendered using TimelineUI component with author filter
 * Includes profile search functionality (results in GlobalSearchView)
 */

import { View } from './View';
import { _, formatNumber } from '../../i18n';
import {
  isShowReactionsFor,
  setShowReactionsFor,
} from '../../helpers/reactionsFeedSetting';
import {
  UserProfileService,
  type UserProfile,
} from '../../services/UserProfileService';
import { AuthService } from '../../services/AuthService';
import { UserService } from '../../services/UserService';
import { FollowVerificationService } from '../../services/FollowVerificationService';
import { RemoteMuteCheckService } from '../../services/RemoteMuteCheckService';
import { Timeline } from '../timeline/Timeline';
import { profileTimelineConfig } from '../timeline/TimelineConfig';
import { ProfileSearchComponent } from '../profile/ProfileSearchComponent';
import { ProfileFollowManager } from '../../lists/follows';
import { ProfileMuteManager } from '../../lists/mutes';
import { SoftMuteService } from '../../services/SoftMuteService';
import {
  isHighlightHiddenFor,
  setHighlightHiddenFor,
} from '../../helpers/highlightSetting';
import { delegateToFocusUi } from '../../helpers/focusUiNavigation';
import { isFocusDomainHidden } from '../../helpers/focusUiSetting';
import { QRCodeModal } from '../qrcode/QRCodeModal';
import { decodeNip19 } from '../../services/NostrToolsAdapter';
import { linkifyUrls } from '../../helpers/linkifyUrls';
import { renderNostrReferenceLinks } from '../../helpers/renderNostrReferenceLinks';
import { convertLineBreaks } from '../../helpers/convertLineBreaks';
import { npubToUsername } from '../../helpers/npubToUsername';
import { ContentProcessor } from '../../services/ContentProcessor';
import { ClipboardActionsService } from '../../services/ClipboardActionsService';
import { Router } from '../../services/Router';
import { NoteUI } from '../ui/NoteUI';
import { RelayConfig } from '../../services/RelayConfig';
import { TypedEventBus } from '../../core/TypedEventBus';
import { AuthGuard } from '../../services/AuthGuard';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import type { ProfileListsComponent } from '../profile/ProfileListsComponent';
import { ProfileArticlesCarousel } from '../profile/ProfileArticlesCarousel';
import { ProfileVideosCarousel } from '../profile/ProfileVideosCarousel';
import { ProfileListingsCarousel } from '../profile/ProfileListingsCarousel';
import { ProfileNsitesCarousel } from '../profile/ProfileNsitesCarousel';
import { isProfileListingsEnabled } from '../../addons/marketplace/index';
import type { ProfileModuleApi } from '../../modules/profile/contracts';
import { AddonLoader } from '../../addons/AddonLoader';
import type { ProfileRecognitionRuntime } from '../../addons/profile-recognition/runtime';

// Lazy-loaded types for profile recognition
// Types only (erased at build time) — live runtime accessed via AddonLoader
type ProfileBlinkerType =
  import('../../addons/profile-recognition/profileBlinking').ProfileBlinker;
type TextBlinkerType =
  import('../../addons/profile-recognition/profileBlinking').TextBlinker;
// ProfileOrchestrator accessed via profile module API
import dayjs from 'dayjs';
import calendarSystems from '@calidy/dayjs-calendarsystems';
import HijriCalendarSystem from '@calidy/dayjs-calendarsystems/calendarSystems/HijriCalendarSystem';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { NnDropdown } from '../ui/NnDropdown';
import { ToastService } from '../../services/ToastService';
import { isTribesEnabled } from '../../addons/tribes/index';
import { HIJRI_MONTHS } from '../../helpers/formatTimestamp';
import { diagLog } from '../../services/DiagnosticLogger';
import {
  escapeHtml,
  escapeHtmlAttr,
  escapeCssUrl,
  safeHttpUrl,
} from '../../helpers/escapeHtml';
import { extractDisplayName } from '../../helpers/extractDisplayName';
import { getTag } from '../../helpers/tagUtils';
import { Tooltip } from '../ui/Tooltip';

// Initialize dayjs calendar system
dayjs.extend(calendarSystems);
dayjs.registerCalendarSystem('hijri', new HijriCalendarSystem());

// Shared promise map to prevent duplicate profile loads on rapid navigation
type ProfileLoadResult = {
  profile: UserProfile;
  following: string[];
  followsYou: boolean;
  mutedYou: boolean;
};
const loadingProfiles: Map<string, Promise<ProfileLoadResult>> = new Map();

/** Per-pubkey cache: does this profile offer a booking page? (PV icon check) */
const bookingPageCache: Map<string, boolean> = new Map();

export class ProfileView extends View {
  private container: HTMLElement;
  private npub: string;
  private pubkey: string;
  private userProfileService: UserProfileService;
  private authService: AuthService;
  private userService: UserService;
  private followVerification: FollowVerificationService;
  private remoteMuteCheck: RemoteMuteCheckService;
  private eventBus: TypedEventBus;
  private timeline: Timeline | null = null;
  private followingCount: number = 0;
  private followerCount: number = 0;
  private isLoadingFollowers: boolean = false;
  private joinedDate: string | null = null;
  private isLoadingJoinedDate: boolean = false;
  private followsYou: boolean = false;
  private mutedYou: boolean = false; // Target has PUBLICLY muted the current user
  private isInitialRender: boolean = true; // Track if this is first render
  private lastKnownMuteStatus: boolean = false; // Track mute status for change detection
  private lastKnownFollowStatus: boolean = false; // Track follow status for change detection

  // Managers
  private followManager: ProfileFollowManager;
  private muteManager: ProfileMuteManager;

  // Search component
  private searchComponent: ProfileSearchComponent | null = null;
  /** The search trigger's nn-tooltip disposer (unmount + destroy path). */
  private searchTooltipDispose: (() => void) | null = null;

  // Profile lists component (mounted bookmark folders)
  private profileListsComponent: ProfileListsComponent | null = null;

  // Articles carousel component
  private articlesCarousel: ProfileArticlesCarousel | null = null;
  private listingsCarousel: ProfileListingsCarousel | null = null;

  // Videos carousel component
  private videosCarousel: ProfileVideosCarousel | null = null;
  private nsitesCarousel: ProfileNsitesCarousel | null = null;
  private carouselObservers: IntersectionObserver[] = [];

  // Lightning address (for profile zap buttons)
  private lud16: string = '';

  // Services
  private _profileModuleApi?: ProfileModuleApi | null;
  private get profileModuleApi(): ProfileModuleApi | null {
    return (this._profileModuleApi ??=
      ModuleLoader.getInstance().getApi<ProfileModuleApi>('profile'));
  }

  // Profile recognition blinker instances — service + classes live in the
  // addon runtime, looked up fresh via AddonLoader at use time.
  private blinker: ProfileBlinkerType | null = null;
  private nameBlinker: TextBlinkerType | null = null;
  private profileUnsubscribe: (() => void) | null = null;

  // Tribe dropdown
  private tribeDropdown: NnDropdown | null = null;
  private tribeDropdownCleanupHandlers: Array<
    (e: MouseEvent | KeyboardEvent) => void
  > = [];

  // TypedEventBus subscription IDs for cleanup
  private eventBusSubscriptions: string[] = [];

  // nn-tooltip disposers for the header icon row
  private tooltipDisposers: Array<() => void> = [];
  /** Disposer for the petname-note tooltip (re-attached on each render()). */
  private petnoteTooltipDispose: (() => void) | null = null;
  /** Disposer for the public petname tooltip (re-attached on each render). */
  private petTooltipDispose: (() => void) | null = null;

  constructor(npub: string) {
    super(); // Call View base class constructor
    this.npub = npub;
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--profile';
    this.userProfileService = UserProfileService.getInstance();
    this.authService = AuthService.getInstance();
    this.userService = UserService.getInstance();
    this.followVerification = FollowVerificationService.getInstance();
    this.remoteMuteCheck = RemoteMuteCheckService.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    // Decode npub or nprofile to pubkey
    try {
      const decoded = decodeNip19(npub);
      if (decoded.type === 'npub') {
        this.pubkey = decoded.data;
      } else if (decoded.type === 'nprofile') {
        this.pubkey = (decoded.data as { pubkey: string }).pubkey;
      } else {
        throw new Error('Invalid npub/nprofile');
      }
    } catch (_error) {
      console.error('❌ PV: Invalid npub/nprofile', _error);
      this.pubkey = '';
    }

    // Initialize managers
    this.followManager = new ProfileFollowManager(this.pubkey);
    this.muteManager = new ProfileMuteManager(this.pubkey);

    // Listen for profile updates
    this.setupProfileUpdateListener();

    // Listen for user switches
    this.setupUserSwitchListener();
    this.setupObjectsHiddenListener();

    // Listen for calendar system changes
    this.setupCalendarSystemListener();

    // Listen for mute changes (from MuteList or other sources)
    this.setupMuteChangeListener();

    // Listen for follow changes (from FollowList or other sources)
    this.setupFollowChangeListener();

    // Live updates when bookmark folder mount state changes (Profile checkbox)
    this.setupProfileMountsChangeListener();
    this.setupPinChangeListener();

    // No more async recognition-load dance — the addon runtime is owned by
    // AddonLoader and looked up fresh via getRecognitionRuntime() at use time.
    void this.render();
  }

  /** Fetch the current profile-recognition runtime, or null if addon is OFF. */
  private getRecognitionRuntime(): ProfileRecognitionRuntime | null {
    return AddonLoader.getInstance().getRuntime<ProfileRecognitionRuntime>(
      'profile-recognition'
    );
  }

  /**
   * Setup listener for profile updates (after save in ProfileEditModal)
   */
  private setupProfileUpdateListener(): void {
    const id = this.eventBus.on(
      'profile:updated',
      (data: { pubkey: string }) => {
        if (
          this.authService.isCurrentUser(data.pubkey) &&
          this.authService.isCurrentUser(this.pubkey)
        ) {
          // Reload own profile after edit
          void this.refreshProfile();
        }
      }
    );
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Soft dependency (hidden-objects graph): the profile object is always
   * visible (login/identity), but its "search in this user's timeline"
   * icon needs the Search object — while Search is hidden the icon must
   * not appear. One constructor-time subscription; the mount state is
   * applied live (hide/unhide in ED-b) and per render.
   */
  private setupObjectsHiddenListener(): void {
    const id = this.eventBus.on('focus:objects-hidden-changed', () => {
      this.syncSearchComponent();
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Setup listener for user switches (reload profile view to update Edit button visibility)
   */
  private setupUserSwitchListener(): void {
    const id = this.eventBus.on('user:login', () => {
      // Reset initial render flag and re-render to update Edit Profile button visibility
      this.isInitialRender = true;
      void this.render();
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Setup listener for calendar system changes (reload joined date with new format)
   */
  private setupCalendarSystemListener(): void {
    const id = this.eventBus.on('settings:calendar-system-changed', () => {
      // Reload joined date with new calendar format
      if (this.joinedDate) {
        void this.loadJoinedDate();
      }
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Setup listener for mute changes (re-render if this profile's mute status changed)
   */
  private setupMuteChangeListener(): void {
    const id = this.eventBus.on('mute:updated', async () => {
      // Only re-render if this profile's mute status actually changed
      const wasMuted = this.lastKnownMuteStatus;
      const muteStatus = await this.muteManager.checkMuteStatus();
      const isMuted = muteStatus.public || muteStatus.private;

      if (wasMuted !== isMuted) {
        this.lastKnownMuteStatus = isMuted;
        this.isInitialRender = true;
        void this.render();
      }
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Setup listener for follow changes. When this profile's follow status
   * changed (because the follow/unfollow happened elsewhere — e.g. the
   * followers list, another tab, or the extended-follows list), refresh the
   * follow button INLINE instead of a full re-render, so the profile never
   * blanks out ("Loading profile...") just to flip a button. A direct click on
   * this PV's own button is already handled optimistically by handleFollow +
   * refreshFollowButtonInline, so this listener becomes a no-op for it.
   */
  private setupFollowChangeListener(): void {
    const id = this.eventBus.on('follow:updated', async () => {
      // Only refresh if this profile's follow status actually changed
      const wasFollowing = this.lastKnownFollowStatus;
      const isFollowing = await this.followManager.checkFollowStatus();

      if (wasFollowing !== isFollowing) {
        this.lastKnownFollowStatus = isFollowing;
        this.refreshFollowButtonInline();
      }
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Re-render PV inline mounts whenever the user toggles a folder's "Profile" checkbox
   */
  private setupProfileMountsChangeListener(): void {
    const id = this.eventBus.on('profileMounts:changed', () => {
      const currentUser = this.authService.getCurrentUser();
      if (!currentUser || currentUser.pubkey !== this.pubkey) return;
      void this.loadProfileLists();
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Re-render the pinned-note slot when the viewed user's pin changed
   * (pin/unpin from the note menu — possibly on another note or device).
   */
  private setupPinChangeListener(): void {
    const id = this.eventBus.on('pin:updated', (data: { pubkey: string }) => {
      if (data.pubkey !== this.pubkey) return;
      void this.mountPinnedNote();
    });
    this.eventBusSubscriptions.push(id);
  }

  /**
   * Refresh profile data (after edit)
   */
  private async refreshProfile(): Promise<void> {
    try {
      const profile = await this.userProfileService.getUserProfile(this.pubkey);
      this.renderProfileHeader(profile);
    } catch (_error) {
      console.error('❌ PV: Failed to refresh profile', _error);
    }
  }

  /**
   * Initial render - show loading, then load profile
   */
  private async render(): Promise<void> {
    if (!this.pubkey) {
      this.showError(_('Invalid profile ID'));
      return;
    }

    // Show loading state
    this.container.innerHTML = `
      <div class="profile-loading">
        <div class="loading-spinner"></div>
        <p>${_('Loading profile...')}</p>
      </div>
    `;

    try {
      // Get current logged-in user
      const currentUser = this.authService.getCurrentUser();

      // Check if this user is muted (only if logged in)
      if (currentUser) {
        const muteStatus = await this.muteManager.checkMuteStatus();
        const isMuted = muteStatus.public || muteStatus.private;
        this.lastKnownMuteStatus = isMuted;

        if (isMuted) {
          // Show muted profile placeholder
          await this.showMutedProfile();
          return;
        }
      }

      // Fetch profile data (uses shared promise to prevent duplicate requests)
      const { profile, following, followsYou, mutedYou } =
        await this.getProfileData();

      this.followingCount = following.length;

      // Check follow relationships (only for other profiles when logged in)
      if (currentUser && this.pubkey !== currentUser.pubkey) {
        this.followsYou = followsYou;
        this.mutedYou = mutedYou;
        const isFollowing = await this.followManager.checkFollowStatus();
        this.lastKnownFollowStatus = isFollowing;
      }

      // Render profile header
      this.renderProfileHeader(profile);

      // Load follower count (async, non-blocking)
      void this.loadFollowerCount();

      // Load joined date (async, non-blocking)
      void this.loadJoinedDate();

      // Subscribe to profile updates for live avatar/name updates.
      // Guard against stacking subscriptions if render() runs more than once.
      this.profileUnsubscribe?.();
      this.profileUnsubscribe = this.userProfileService.subscribeToProfile(
        this.pubkey,
        updatedProfile => {
          this.renderProfileHeader(updatedProfile);
        }
      );

      // Mount the search trigger (respects the Search object's hidden state)
      this.syncSearchComponent();

      // Mount timeline with author filter
      await this.mountTimeline();

      // Pinned note above the notes feed (own pin list, kind 10001)
      void this.mountPinnedNote();
    } catch (_error) {
      console.error('❌ PV: Failed to load profile', _error);
      this.showError(_('Failed to load profile'));
    }
  }

  /**
   * Load follower count (async, non-blocking)
   * Updates UI after each relay completes
   */
  private async loadFollowerCount(): Promise<void> {
    this.isLoadingFollowers = true;
    this.updateFollowerDisplay(); // Start pulsing

    try {
      const count = await (this.profileModuleApi?.getFollowerCount(
        this.pubkey,
        (currentCount, _relay) => {
          // Update UI after each relay
          this.followerCount = currentCount;
          this.updateFollowerDisplay();
        }
      ) ?? Promise.resolve(0));
      // Final update
      this.followerCount = count;
      this.isLoadingFollowers = false;
      this.updateFollowerDisplay(); // Stop pulsing, remove "+"
    } catch (error) {
      console.error('Failed to load follower count:', error);
      this.followerCount = 0;
      this.isLoadingFollowers = false;
      this.updateFollowerDisplay();
    }
  }

  /**
   * Update follower count display in DOM
   */
  private updateFollowerDisplay(): void {
    const followerEl = this.container.querySelector('#followers-count');
    if (followerEl) {
      // Show count with "+" while loading, pulse effect
      if (this.isLoadingFollowers) {
        followerEl.textContent =
          this.followerCount > 0
            ? `${formatNumber(this.followerCount)}+`
            : '...';
        followerEl.classList.add('pulsate');
      } else {
        // Final count, no pulse, no "+"
        followerEl.textContent = formatNumber(this.followerCount);
        followerEl.classList.remove('pulsate');
      }
    }
  }

  /**
   * Load joined date (async, non-blocking)
   * Fetches oldest event from user
   */
  private async loadJoinedDate(): Promise<void> {
    this.isLoadingJoinedDate = true;
    this.updateJoinedDateDisplay();

    try {
      const oldestTimestamp =
        (await this.profileModuleApi?.fetchOldestEvent(this.pubkey)) ?? null;

      if (oldestTimestamp) {
        // Format date based on calendar system setting
        const date = new Date(oldestTimestamp * 1000);
        const storage = PerAccountLocalStorage.getInstance();
        const calendarSystem = storage.get<string>(
          StorageKeys.CALENDAR_SYSTEM,
          'gregorian'
        );

        // Format date(s) based on calendar system
        this.joinedDate = this.formatJoinedDate(date, calendarSystem);
      } else {
        this.joinedDate = null;
      }

      this.isLoadingJoinedDate = false;
      this.updateJoinedDateDisplay();
    } catch (error) {
      console.error('Failed to load joined date:', error);
      this.joinedDate = null;
      this.isLoadingJoinedDate = false;
      this.updateJoinedDateDisplay();
    }
  }

  /**
   * Format joined date based on calendar system
   */
  private formatJoinedDate(date: Date, calendarSystem: string): string {
    const gregorianFormatted = `${date.toLocaleDateString('en-US', { month: 'short' })} ${date.getDate()}, ${date.getFullYear()}`;

    if (calendarSystem === 'gregorian') {
      return gregorianFormatted;
    }

    // Format Hijri date
    const hijriDate = dayjs(date).toCalendarSystem('hijri');
    const hijriFormatted = `${Number(hijriDate.date())}. ${HIJRI_MONTHS[hijriDate.month()]} ${hijriDate.year()}`;

    if (calendarSystem === 'hijri') {
      return hijriFormatted;
    }

    // 'both' - show both formats
    return `${gregorianFormatted}  |  ${hijriFormatted}`;
  }

  /**
   * Update joined date display in DOM
   */
  private updateJoinedDateDisplay(): void {
    const joinedEl = this.container.querySelector('#profile-joined-date');
    if (joinedEl) {
      if (this.isLoadingJoinedDate) {
        joinedEl.textContent = _('Loading...');
      } else if (this.joinedDate) {
        joinedEl.textContent = _('Joined Nostr on %s', this.joinedDate);
      } else {
        joinedEl.textContent = '';
      }
    }
  }

  /**
   * Fetch profile data with shared promise to prevent duplicate requests
   */
  private async fetchProfileData(): Promise<ProfileLoadResult> {
    try {
      const isSelf = this.authService.isCurrentUser(this.pubkey);
      const [profile, following, followsYouVerdict, mutedYouVerdict] =
        await Promise.all([
          this.userProfileService.getUserProfile(this.pubkey),
          this.userService.getUserFollowing(this.pubkey),
          isSelf
            ? Promise.resolve(null)
            : this.followVerification.verifyFollowsBack(this.pubkey),
          isSelf
            ? Promise.resolve(null)
            : this.remoteMuteCheck.verifyMutedByThem(this.pubkey),
        ]);

      const followsYou = followsYouVerdict?.status === 'follows';
      const mutedYou = mutedYouVerdict?.status === 'muted';
      return { profile, following, followsYou, mutedYou };
    } finally {
      // Remove from loading map after completion (success or error)
      loadingProfiles.delete(this.pubkey);
    }
  }

  /**
   * Get profile data, reusing in-flight request if available
   */
  private async getProfileData(): Promise<ProfileLoadResult> {
    let loadPromise = loadingProfiles.get(this.pubkey);
    if (!loadPromise) {
      loadPromise = this.fetchProfileData();
      loadingProfiles.set(this.pubkey, loadPromise);
    }
    return loadPromise;
  }

  /**
   * Render profile header section
   */
  private renderProfileHeader(profile: UserProfile): void {
    const displayName = extractDisplayName(profile) || 'Anonymous';
    const about = profile.about || '';
    const website = profile.website || '';
    const banner = profile.banner || '';
    const picture =
      profile.picture ||
      this.userProfileService.getProfilePicture(this.pubkey) ||
      '';
    // Multiple NIP-05: prefer nip05s from tags, fallback to single nip05 from content
    const nip05s =
      profile.nip05s && profile.nip05s.length > 0
        ? profile.nip05s
        : profile.nip05
          ? [profile.nip05]
          : [];
    const lud16 = profile.lud16 || '';
    this.lud16 = lud16;
    const isOwnProfile = this.authService.isCurrentUser(this.pubkey);
    const isBunker = this.authService.isBunkerAuth();

    // Process about text: escape HTML, convert line breaks, linkify URLs, turn
    // npub/nprofile mentions into clickable chips (same resolver as note content, so
    // the loading chips get upgraded in place once the profile loads), and rewrite
    // bare nevent/note/naddr references into single-line SNV links.
    const processedAbout = about
      ? npubToUsername(
          renderNostrReferenceLinks(
            linkifyUrls(convertLineBreaks(escapeHtml(about)))
          ),
          'html-multi',
          (hex: string) =>
            ContentProcessor.getInstance().getNonBlockingProfile(hex)
        )
      : '';

    const headerHTML = `
      <div class="profile-nip01">
        ${
          banner
            ? `
          <div class="profile-banner" style="background-image: url('${escapeCssUrl(banner)}')"></div>
        `
            : `
          <div class="profile-banner profile-banner-fallback"></div>
        `
        }
        <div class="profile-info">
          <div class="profile-avatar-wrapper">
            <img src="${escapeHtmlAttr(picture)}" alt="${escapeHtml(displayName)}" class="profile-pic profile-pic--big" />
            ${this.followsYou ? `<span class="badge badge--green">${_('Follows you')}</span>` : ''}
            ${this.mutedYou ? `<span class="badge badge--red">${_('Has muted you')}</span>` : ''}
          </div>

          <div class="profile-meta">
            <h1 class="profile-name">${escapeHtml(displayName)}<span class="profile-petname" data-role="petname"></span><span class="profile-petname-note" data-role="petname-note"></span></h1>
            ${nip05s.length > 0 ? `<p class="profile-nip05">${nip05s.map(n => escapeHtml(n)).join(', ')}</p>` : ''}
            <p class="profile-status${isOwnProfile ? ' profile-status--editable' : ''}" data-role="status" ${isOwnProfile ? '' : 'hidden'}></p>

            ${
              lud16
                ? `
              <div class="profile-lightning">
                <svg class="lightning-icon"><use href="#icon-lightning-filled"/></svg>
                <span>${escapeHtml(lud16)}</span>
              </div>
            `
                : ''
            }

            <div class="profile-stats">
              <div class="stat-item stat-item--clickable" id="following-count-link">
                <strong>${formatNumber(this.followingCount)}</strong>
                <span>${_('Following')}</span>
              </div>
              <div class="stat-item stat-item--clickable" id="followers-count-link">
                <strong id="followers-count">${this.followerCount ? formatNumber(this.followerCount) : '...'}</strong>
                <span>${_('Followers')}</span>
              </div>
            </div>

            <div class="profile-joined-date" id="profile-joined-date"></div>

            <div class="profile-npub">
              <button class="btn-v2 btn-v2--outline btn-v2--circle copy-btn" data-copy="${escapeHtml(this.npub)}" title="${_('Copy npub')}">
                <svg width="18" height="18"><use href="#icon-copy-24"/></svg>
              </button>
              <button class="btn-v2 btn-v2--outline btn-v2--circle qr-btn" title="${_('npub QR Code')}">
                <svg width="18" height="18"><use href="#icon-qr-code"/></svg>
              </button>
              ${this.renderTribeButton()}
              <button class="btn-v2 btn-v2--outline btn-v2--circle profile-book-btn" title="${_('Book a meeting')}" style="display:none">
                <svg width="18" height="18"><use href="#icon-calendar"/></svg>
              </button>
              <button class="btn-v2 btn-v2--outline btn-v2--circle profile-badge-btn" title="${_('Award Badge')}" style="display:none">
                <svg width="18" height="18"><use href="#icon-badge"/></svg>
              </button>
              ${
                !isOwnProfile
                  ? `
              <button class="btn-v2 btn-v2--outline btn-v2--circle profile-dm-btn"${isBunker ? ' disabled' : ''} title="${isBunker ? _('Switch to NoorSigner or browser extension to send messages') : _('Send message')}">
                <svg width="18" height="18"><use href="#icon-message"/></svg>
              </button>
              `
                  : ''
              }
              ${
                lud16 && !isOwnProfile
                  ? `
              <button class="btn-v2 btn-v2--outline btn-v2--circle lightning-qr-btn" title="${_('Lightning QR Code')}">
                <svg width="18" height="18"><use href="#icon-lightning-qr"/></svg>
              </button>
              <button class="btn-v2 btn-v2--outline btn-v2--circle profile-zap-btn" title="${_('Zap this user')}">
                <svg width="18" height="18"><use href="#icon-lightning-filled"/></svg>
              </button>
              `
                  : ''
              }
              <div class="textinput-overlay-mount"></div>
              <span class="copy-feedback">${_('Copied!')}</span>
            </div>

            <div class="profile-actions">
              ${this.renderEditButton()}
              ${this.renderFollowButton()}
              ${this.renderMuteButton()}
            </div>

            ${processedAbout ? `<p class="profile-about section">${processedAbout}</p>` : ''}
            ${website && safeHttpUrl(website) ? `<p class="profile-website section"><a href="${escapeHtmlAttr(safeHttpUrl(website))}" rel="noopener noreferrer">${escapeHtml(website)}</a></p>` : ''}
          </div>
        </div>

      </div>

      <div class="profile-tabs tabs tabs--scrollable" data-tabs-collapse="phone">
        <button class="tab tab--active" data-tab="notes" type="button">${_('Notes')}</button>
        <button class="tab" data-tab="articles" type="button" hidden>${_('Articles')}</button>
        <button class="tab" data-tab="videos" type="button" hidden>${_('Videos')}</button>
        <button class="tab" data-tab="products" type="button" hidden>${_('Products')}</button>
        <button class="tab" data-tab="zapstore" type="button" hidden>Zapstore</button> <!-- i18n-ok brand -->
        <button class="tab" data-tab="websites" type="button" hidden>${_('Websites')}</button>
        <button class="tab" data-tab="calendar" type="button" hidden>${_('Calendar')}</button>
        <button class="tab" data-tab="badges" type="button" hidden>${_('Badges')}</button>
      </div>

      <div class="profile-badges-mount profile-section" data-section="badges" hidden></div>
      <div class="profile-calendar-mount profile-section" data-section="calendar" hidden></div>
      <div class="profile-articles-mount profile-section" data-section="articles" hidden></div>
      <div class="profile-videos-mount profile-section" data-section="videos" hidden></div>
      <div class="profile-listings-mount profile-section" data-section="products" hidden></div>
      <div class="profile-zapstore-mount profile-section" data-section="zapstore" hidden></div>
      <div class="profile-nsites-mount profile-section" data-section="websites" hidden></div>
      <div class="profile-pinned-mount profile-section" data-section="pinned"></div>
      <div class="profile-timeline profile-section" data-section="notes">
        <h2 class="profile-timeline-heading visually-hidden">${_('Notes')}</h2>
      </div>
    `;

    // Only use innerHTML on first render to avoid destroying mounted timeline
    if (this.isInitialRender) {
      this.container.innerHTML = headerHTML;
      this.isInitialRender = false;

      // Setup copy button handlers
      this.setupCopyButtons();

      // Load profile lists (mounted bookmark folders)
      void this.loadProfileLists();

      // Below-the-fold carousels: lazy-load each when its mount scrolls near
      // the viewport, so opening a profile doesn't fire every carousel's relay
      // fetch at once (staggers the initial relay burst). Each loader still
      // self-gates (mount/preference checks).
      // Profile content tabs: Notes is the default; the other sections load the
      // first time their tab is opened (replaces the old scroll-lazy carousels).
      this.setupProfileTabs();

      // Setup QR code button handler
      this.setupQRButton();

      // Setup Lightning QR + Profile Zap buttons
      this.setupLightningButtons();

      // Setup DM button (foreign profiles only, navigates to messages)
      this.setupDmButton();

      // Setup tribe button handler
      this.setupTribeButton();

      // Setup badge award button (visible when addon enabled + foreign profile)
      this.setupBadgeButton();

      // Setup booking button (visible when the profile offers a booking page)
      this.setupBookingButton();

      // Setup petname display + click-to-edit
      this.setupPetname();

      // Setup NIP-38 status line (display for others, inplace edit for own)
      this.setupStatus();

      // Setup edit button handler
      this.setupEditButton();

      // Setup follow button handler
      this.setupFollowButton();

      // Setup profile image click handler (zoom to full size)
      this.setupProfileImageClick(picture, banner);

      // Setup profile blinking (initial render)
      this.setupProfileBlinking(displayName, picture);

      // Replace the icon row's native title tooltips with nn-tooltips
      this.attachIconTooltips();
    } else {
      // On subsequent renders (profile updates), only update dynamic parts without destroying timeline

      // Update avatar and name with blinking logic
      const avatar = this.container.querySelector(
        '.profile-pic--big'
      ) as HTMLImageElement;
      const nameEl = this.container.querySelector(
        '.profile-name'
      ) as HTMLElement;
      if (avatar && nameEl) {
        this.updateProfileWithBlinking(avatar, nameEl, displayName, picture);
      }

      // Update NIP-05(s)
      const nip05El = this.container.querySelector('.profile-nip05');
      if (nip05s.length > 0 && nip05El) {
        nip05El.textContent = nip05s.join(', ');
      } else if (nip05s.length === 0 && nip05El) {
        nip05El.remove();
      }

      // Update about
      const aboutEl = this.container.querySelector('.profile-about');
      if (processedAbout && aboutEl) {
        aboutEl.innerHTML = processedAbout;
      } else if (!processedAbout && aboutEl) {
        aboutEl.remove();
      }

      // Update banner
      const bannerEl = this.container.querySelector(
        '.profile-banner'
      ) as HTMLElement;
      if (bannerEl && banner) {
        bannerEl.style.backgroundImage = `url('${escapeCssUrl(banner)}')`;
        bannerEl.classList.remove('profile-banner-fallback');
      }
    }

    // Setup mute button handler
    this.setupMuteButton();

    // Setup following count click handler
    this.setupFollowingCountLink();
    this.setupFollowersCountLink();
  }

  /**
   * Setup following count click handler
   */
  private setupFollowingCountLink(): void {
    const followingLink = this.container.querySelector('#following-count-link');
    if (!followingLink) return;

    // Remove old listeners to prevent duplicates
    const newLink = followingLink.cloneNode(true);
    followingLink.parentNode?.replaceChild(newLink, followingLink);

    newLink.addEventListener('click', () => {
      // Pass pubkey to show this profile's follows (not own follows)
      TypedEventBus.getInstance().emit('list:open', {
        listType: 'follows',
        pubkey: this.pubkey,
      });
    });
  }

  /**
   * Setup followers count click handler — opens the list of users who follow
   * this profile (mirrors the Following list, different data source).
   */
  private setupFollowersCountLink(): void {
    const followersLink = this.container.querySelector('#followers-count-link');
    if (!followersLink) return;

    // Remove old listeners to prevent duplicates
    const newLink = followersLink.cloneNode(true);
    followersLink.parentNode?.replaceChild(newLink, followersLink);

    newLink.addEventListener('click', () => {
      TypedEventBus.getInstance().emit('list:open', {
        listType: 'followers',
        pubkey: this.pubkey,
      });
    });
  }

  /**
   * Render Edit Profile button (only if viewing own profile)
   */
  private renderEditButton(): string {
    const currentUser = this.authService.getCurrentUser();
    if (!currentUser || currentUser.pubkey !== this.pubkey) {
      return '';
    }

    return `
      <button class="btn-v2 btn-v2--filled" data-action="edit-profile" title="${_('Edit your profile')}">
        <svg width="16" height="16"><use href="#icon-edit"/></svg>
        Edit Profile
      </button>
    `;
  }

  /**
   * Setup edit profile button event handler
   */
  private setupEditButton(): void {
    const editBtn = this.container.querySelector(
      '[data-action="edit-profile"]'
    );
    if (!editBtn) return;

    editBtn.addEventListener('click', async () => {
      // Check authentication with AuthGuard
      const isAuthenticated = AuthGuard.requireAuth('edit profile');
      if (!isAuthenticated) return;

      // Focus UI (v2): the flat profile editor view (/profile/edit) —
      // same seam as the note composer.
      delegateToFocusUi('profile-edit');
    });
  }

  /**
   * Render Follow/Unfollow button (only if logged in and not own profile)
   */
  private renderFollowButton(): string {
    return this.followManager.renderFollowButton();
  }

  /**
   * Render mute button (public/private dropdown when enabled) and article notification checkbox
   */
  private renderMuteButton(): string {
    const muteButton = this.muteManager.renderMuteButton();

    // Add article notification checkbox (only if logged in and not own profile)
    if (
      !this.authService.getCurrentUser() ||
      this.authService.isCurrentUser(this.pubkey)
    ) {
      return muteButton;
    }

    const softMuteButton = this.renderSoftMuteButton();

    const articlesApi =
      ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
    const isSubscribed =
      articlesApi?.isSubscribedToArticleNotifications(this.pubkey) ?? false;

    const articleNotifCheckbox = `
      <label class="nn-checkbox" title="${_('Get notified when this user posts a new article')}">
        <input type="checkbox" id="article-notif-toggle" ${isSubscribed ? 'checked' : ''} />
        <span>${_('Article alerts')}</span>
      </label>
    `;

    const showReactionsCheckbox = `
      <label class="nn-checkbox" title="${_("Show this user's reactions (likes) as entries in your timeline")}">
        <input type="checkbox" id="reactions-toggle" ${isShowReactionsFor(this.pubkey) ? 'checked' : ''} />
        <span>${_('Show reactions')}</span>
      </label>
    `;

    const highlightsCheckbox = `
      <label class="nn-checkbox" title="${_("Hide this user's website highlights and reposts of them from your timelines")}">
        <input type="checkbox" id="highlights-toggle" ${isHighlightHiddenFor(this.pubkey) ? 'checked' : ''} />
        <span>${_('Turn off Highlights')}</span>
      </label>
    `;

    return `${muteButton}${softMuteButton}<div class="profile-actions__toggles">${articleNotifCheckbox}${showReactionsCheckbox}${highlightsCheckbox}</div>`;
  }

  /**
   * Render the Soft Mute button — suppresses only notifications from this user's
   * interactions with your notes. Their posts / replies / PV stay fully visible.
   * Text swaps in place between "Soft mute" and "Soft muted"; no class change.
   */
  private renderSoftMuteButton(): string {
    const isSoftMuted = SoftMuteService.getInstance().isSoftMuted(this.pubkey);
    const label = isSoftMuted ? _('Soft muted') : _('Soft mute');
    return `<button class="btn-v2 btn-v2--outline soft-mute-btn" data-action="soft-mute" title="${_("Only suppresses notifications from this user's interactions with your notes")}">${label}</button>`;
  }

  /**
   * Render Tribe button (only if logged in and not own profile)
   */
  private renderTribeButton(): string {
    // Don't show if not logged in or on own profile
    if (
      !this.authService.getCurrentUser() ||
      this.authService.isCurrentUser(this.pubkey)
    ) {
      return '';
    }

    return `
      <button class="btn-v2 btn-v2--outline btn-v2--circle tribe-btn" title="${_('Add to Tribe')}" style="display:none">
        <svg width="16" height="16"><use href="#icon-tribe-profile"/></svg>
      </button>
      <div class="tribe-dropdown-mount"></div>
    `;
  }

  /**
   * Setup follow button event handler
   */
  private setupFollowButton(): void {
    this.followManager.setupFollowButton(this.container, () => {
      this.refreshFollowButtonInline();
    });
  }

  /**
   * Swap the follow/unfollow button in place to reflect the current follow
   * state, without a full profile re-render. Finds the existing follow control
   * anywhere in the profile header and replaces it with a freshly rendered one,
   * then re-attaches its handlers. Shared by the direct-click path
   * (setupFollowButton's onStateChange) and the follow:updated listener so
   * neither path blanks the profile. Querying the whole container (rather than
   * a specific sub-section) keeps this robust regardless of where the button
   * lives in the header markup.
   */
  private refreshFollowButtonInline(): void {
    const existingButton = this.container.querySelector(
      '[data-action="follow"], [data-action="unfollow"], .follow-dropdown-container'
    ) as HTMLElement | null;
    if (!existingButton) return;
    const html = this.renderFollowButton();
    if (!html) return;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html.trim();
    const newButton = wrapper.firstElementChild as HTMLElement | null;
    if (newButton) {
      existingButton.replaceWith(newButton);
      this.setupFollowButton();
    }
  }

  /**
   * Setup mute button event handler
   */
  private setupMuteButton(): void {
    this.muteManager.setupMuteButton(this.container, () => {
      // Force full re-render (mute state changes HTML structure completely)
      this.isInitialRender = true;
      void this.render();
    });

    // Setup soft-mute button handler
    this.setupSoftMuteButton();

    // Setup article notification checkbox handler.
    // Clone the node first to drop any listeners attached by earlier
    // renderProfileHeader() passes — setupMuteButton() runs on every
    // re-render while the element is only recreated on the first.
    const articleNotifCheckbox = this.container.querySelector(
      '#article-notif-toggle'
    ) as HTMLInputElement;
    if (articleNotifCheckbox) {
      const freshArticleNotif = articleNotifCheckbox.cloneNode(
        true
      ) as HTMLInputElement;
      articleNotifCheckbox.parentNode?.replaceChild(
        freshArticleNotif,
        articleNotifCheckbox
      );
      freshArticleNotif.addEventListener('change', () => {
        const articlesApi =
          ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
        articlesApi?.toggleArticleNotifications(this.pubkey);
      });
    }

    // Setup highlights toggle handler — hides this user's highlights
    // (kind 9802 with web source) from all timelines.
    // Same clone-to-dedup pattern as the article checkbox above.
    const highlightsCheckbox = this.container.querySelector(
      '#highlights-toggle'
    ) as HTMLInputElement;
    if (highlightsCheckbox) {
      const freshHighlights = highlightsCheckbox.cloneNode(
        true
      ) as HTMLInputElement;
      highlightsCheckbox.parentNode?.replaceChild(
        freshHighlights,
        highlightsCheckbox
      );
      freshHighlights.addEventListener('change', () => {
        setHighlightHiddenFor(this.pubkey, freshHighlights.checked);
        this.eventBus.emit('settings:hide-highlights-changed', {
          hidden: freshHighlights.checked,
        });
        ToastService.show(
          freshHighlights.checked
            ? _("This user's highlights are now hidden")
            : _("This user's highlights are shown again"),
          'success'
        );
      });
    }

    // Setup show-reactions toggle handler — shows this user's reactions
    // (kind 7) as entries in your main timeline.
    // Same clone-to-dedup pattern as the checkboxes above.
    const reactionsCheckbox = this.container.querySelector(
      '#reactions-toggle'
    ) as HTMLInputElement;
    if (reactionsCheckbox) {
      const freshReactions = reactionsCheckbox.cloneNode(
        true
      ) as HTMLInputElement;
      reactionsCheckbox.parentNode?.replaceChild(
        freshReactions,
        reactionsCheckbox
      );
      freshReactions.addEventListener('change', () => {
        setShowReactionsFor(this.pubkey, freshReactions.checked);
        this.eventBus.emit('settings:show-reactions-changed', {
          shown: freshReactions.checked,
          pubkey: this.pubkey,
        });
        ToastService.show(
          freshReactions.checked
            ? _("This user's reactions now appear in your timeline")
            : _("This user's reactions are hidden from your timeline again"),
          'success'
        );
      });
    }
  }

  /**
   * Bind the Soft Mute button — toggles SoftMuteService and swaps the label
   * in place (no class change, no full re-render).
   */
  private setupSoftMuteButton(): void {
    const btn = this.container.querySelector(
      '.soft-mute-btn'
    ) as HTMLButtonElement | null;
    if (!btn) return;
    // Idempotent: renderProfileHeader() runs again on profile updates and
    // would otherwise stack another click listener on the same node each
    // pass — the toggles then cancel each other out and the button appears
    // dead. A data flag (not cloning — that would drop the attached
    // nn-tooltip) keeps exactly one listener for the node's lifetime.
    if (btn.dataset.softMuteBound === '1') return;
    btn.dataset.softMuteBound = '1';
    btn.addEventListener('click', () => {
      SoftMuteService.getInstance().toggleSoftMute(this.pubkey);
      const muted = SoftMuteService.getInstance().isSoftMuted(this.pubkey);
      btn.textContent = muted ? _('Soft muted') : _('Soft mute');
      ToastService.show(
        muted
          ? _('Soft muted, their interactions no longer notify you')
          : _('Soft mute lifted'),
        'success'
      );
    });
  }

  /**
   * Setup copy button event handlers
   */
  private setupCopyButtons(): void {
    const clipboardService = ClipboardActionsService.getInstance();
    const copyButtons = this.container.querySelectorAll('.copy-btn');

    copyButtons.forEach(button => {
      button.addEventListener('click', async e => {
        e.preventDefault();
        const textToCopy = (button as HTMLElement).dataset.copy;
        if (textToCopy) {
          const success = await clipboardService.copyText(
            textToCopy,
            'ID',
            true
          );
          if (success) {
            clipboardService.addVisualFeedback(button as HTMLElement);
          }
        }
      });
    });
  }

  /**
   * Convert the header icon row's native `title` tooltips into nn-tooltips:
   * read each icon's title, drop it, and attach the shared Tooltip popup. The
   * title text stays the single source of the label.
   */
  private attachIconTooltips(): void {
    // Search link is handled in initializeSearchComponent() — it mounts later.
    const selectors = [
      '.copy-btn',
      '.qr-btn',
      '.tribe-btn',
      '.profile-book-btn',
      '.profile-badge-btn',
      '.profile-dm-btn',
      '.lightning-qr-btn',
      '.profile-zap-btn',
      '.soft-mute-btn',
      // Checkbox labels in the mute row still carry native titles — convert
      // them too (loop skips elements without a title attribute).
      '.profile-actions .nn-checkbox',
    ];
    selectors.forEach(sel => {
      // querySelectorAll: some selectors (e.g. the mute-row checkbox labels)
      // match several elements — every match gets its own tooltip.
      this.container.querySelectorAll(sel).forEach(node => {
        const el = node as HTMLElement;
        const label = el.getAttribute('title');
        if (!label) return;
        el.removeAttribute('title');
        this.tooltipDisposers.push(Tooltip.attach(el, label));
      });
    });
  }

  /**
   * Setup QR code button event handler
   */
  private setupQRButton(): void {
    const qrButton = this.container.querySelector('.qr-btn');
    if (qrButton) {
      qrButton.addEventListener('click', e => {
        e.preventDefault();
        const qrModal = QRCodeModal.getInstance();
        void qrModal.show(this.npub);
      });
    }
  }

  /**
   * Setup Lightning QR and Profile Zap button handlers
   */
  private setupLightningButtons(): void {
    const lightningQrBtn = this.container.querySelector('.lightning-qr-btn');
    if (lightningQrBtn) {
      lightningQrBtn.addEventListener('click', e => {
        e.preventDefault();
        if (this.lud16) {
          const qrModal = QRCodeModal.getInstance();
          void qrModal.showLightning(this.lud16);
        }
      });
    }

    const profileZapBtn = this.container.querySelector('.profile-zap-btn');
    if (profileZapBtn) {
      profileZapBtn.addEventListener('click', async e => {
        e.preventDefault();
        if (!AuthGuard.requireAuth('zap')) return;
        const { ZapModal } = await import('../modals/ZapModal');
        const zapModal = new ZapModal({
          authorPubkey: this.pubkey,
        });
        void zapModal.show();
      });
    }
  }

  /**
   * Setup DM button — foreign profiles only, navigates to /messages/{npub}.
   * Disabled when the viewer is on Bunker auth (NIP-04/44 unsupported).
   */
  private setupDmButton(): void {
    const dmBtn = this.container.querySelector(
      '.profile-dm-btn'
    ) as HTMLButtonElement | null;
    if (!dmBtn || dmBtn.disabled) return;
    dmBtn.addEventListener('click', e => {
      e.preventDefault();
      Router.getInstance().navigate(`/messages/${this.npub}`);
    });
  }

  /**
   * Booking button: reveal when the profile owner publishes a booking config
   * (NIP-78 kind 30078). Shown on foreign AND own profiles (own = 1-click
   * preview of the booking page). Results are cached per pubkey so
   * re-renders and timeline revisits don't re-query relays.
   */
  private setupBookingButton(): void {
    const bookBtn = this.container.querySelector(
      '.profile-book-btn'
    ) as HTMLElement | null;
    if (!bookBtn) return;

    const pubkey = this.pubkey;
    const cached = bookingPageCache.get(pubkey);
    if (cached === false) return;

    if (cached === true) {
      this.revealBookingButton(bookBtn, this.npub);
      return;
    }

    void import('../../addons/calendar/BookingService').then(
      ({ BookingService }) =>
        BookingService.getInstance()
          .fetchConfigForPubkey(pubkey)
          .then(config => {
            const hasPage = !!config?.enabled;
            bookingPageCache.set(pubkey, hasPage);
            if (hasPage && bookBtn.isConnected) {
              this.revealBookingButton(bookBtn, this.npub);
            }
          })
          .catch(() => {
            bookingPageCache.set(pubkey, false);
          })
    );
  }

  private revealBookingButton(bookBtn: HTMLElement, npub: string): void {
    bookBtn.style.display = '';
    bookBtn.addEventListener('click', e => {
      e.preventDefault();
      // v2: detached render in the focused column (booking-calendar.md —
      // the public booking page); classic Router navigation stays as
      // the fallback.
      if (delegateToFocusUi('profile-booking', npub)) return;
      Router.getInstance().navigate(`/profile/${npub}/book`);
    });
  }

  private setupBadgeButton(): void {
    const badgeBtn = this.container.querySelector(
      '.profile-badge-btn'
    ) as HTMLElement | null;
    if (!badgeBtn) return;

    // Only show for foreign profiles when addon is enabled
    const isOwnProfile =
      this.authService.getCurrentUser()?.pubkey === this.pubkey;
    if (isOwnProfile) return;

    void import('../../addons/badges/index').then(({ isBadgesEnabled }) => {
      if (!isBadgesEnabled()) return;
      badgeBtn.style.display = '';

      badgeBtn.addEventListener('click', async e => {
        e.preventDefault();
        if (!AuthGuard.requireAuth('award badge')) return;

        const { BadgeService } = await import(
          '../../addons/badges/BadgeService'
        );
        const service = BadgeService.getInstance();
        const defs = await service.fetchOwnDefinitions();

        if (defs.length === 0) {
          ToastService.show(
            _('No badges created yet. Create one in Addons → Badges.'),
            'info'
          );
          return;
        }

        const { ModalService } = await import('../../services/ModalService');
        const content = document.createElement('div');
        content.className = 'badge-picker';
        content.innerHTML = defs
          .map(d => {
            const img = d.imageUrl
              ? `<img src="${escapeHtmlAttr(d.imageUrl)}" alt="${escapeHtmlAttr(d.name)}" />`
              : '<span class="badge-picker__emoji">🏅</span>';
            return `<div class="badge-picker__card" data-slug="${escapeHtmlAttr(d.slug)}">
            <div class="badge-picker__name">${escapeHtml(d.name)}</div>
            <div class="badge-picker__image">${img}</div>
          </div>`;
          })
          .join('');
        content.insertAdjacentHTML(
          'beforeend',
          `
        <div class="l-row--right">
          <button class="btn-v2 btn-v2--outline" type="button" data-action="cancel">${_('Cancel')}</button>
        </div>
      `
        );

        content.addEventListener('click', async ev => {
          const item = (ev.target as HTMLElement).closest(
            '[data-slug]'
          ) as HTMLElement | null;
          if (!item) return;
          const slug = item.dataset.slug!;
          const def = defs.find(d => d.slug === slug);
          if (!def) return;

          const issuerPubkey = this.authService.getCurrentUser()?.pubkey;
          if (!issuerPubkey) return;
          const coordinate = `30009:${issuerPubkey}:${slug}`;
          const recipientPubkey = this.pubkey;
          if (!recipientPubkey) return;

          const success = await service.awardBadge(coordinate, [
            recipientPubkey,
          ]);
          if (success) ModalService.getInstance().hide();
        });

        content
          .querySelector('[data-action="cancel"]')
          ?.addEventListener('click', () => ModalService.getInstance().hide());

        ModalService.getInstance().show({
          title: _('Award Badge'),
          content,
          width: '360px',
          height: 'auto',
        });
      });
    });
  }

  private setupPetname(): void {
    this.setupPublicPetname();
    this.setupPrivateNote();
  }

  /**
   * Public NIP-02 petname (4th p-tag element of the contact list). Only shown
   * for users you publicly follow — NIP-02 has no slot for a petname otherwise.
   * Publicly readable by anyone who reads your contact list.
   */
  private setupPublicPetname(): void {
    const petnameEl = this.container.querySelector(
      '[data-role="petname"]'
    ) as HTMLElement | null;
    if (!petnameEl) return;

    void import('../../lists/follows').then(
      ({ isFollowing, getFollowPetname, setFollowPetname }) => {
        const render = (): void => {
          if (!isFollowing(this.pubkey).public) {
            petnameEl.textContent = '';
            petnameEl.style.display = 'none';
            this.petTooltipDispose?.();
            this.petTooltipDispose = null;
            return;
          }
          petnameEl.style.display = '';
          const petname = getFollowPetname(this.pubkey);
          petnameEl.textContent = petname ? ` (${petname})` : ' (+)';
          // nn-tooltip instead of a native title: descriptive, consistent
          // with the private-note icon. Re-attach per render (state changed).
          this.petTooltipDispose?.();
          this.petTooltipDispose = Tooltip.attach(
            petnameEl,
            petname
              ? _(
                  'Public petname — stored in your contact list (NIP-02), visible to everyone. Click to edit.'
                )
              : _(
                  'Public petname — click to set one. Stored in your contact list (NIP-02), visible to everyone.'
                )
          );
        };
        render();

        // The follow list can land AFTER this PV's first render (post-login
        // sync from files/relays replaces the storage). Re-render on follow
        // changes so the (+)/petname appears as soon as the data is there —
        // not only after navigating to another profile.
        const subId = this.eventBus.on('follow:updated', () => render());
        this.eventBusSubscriptions.push(subId);

        petnameEl.addEventListener('click', async e => {
          e.preventDefault();
          if (!isFollowing(this.pubkey).public) return;
          const { ModalService } = await import('../../services/ModalService');
          const current = getFollowPetname(this.pubkey) ?? '';
          const result = await ModalService.getInstance().prompt({
            title: _('Set Petname'),
            message: _(
              '⚠️ Public label, stored in your contact list (NIP-02). Anyone who reads your follow list can see it.'
            ),
            defaultValue: current,
            placeholder: _('e.g. Bob from work'),
            allowEmpty: true,
          });
          if (result === null) return;
          await setFollowPetname(this.pubkey, result.trim());
          render();
        });
      }
    );
  }

  /**
   * Private encrypted note (NIP-78, NIP-44 self-encrypted). Gated behind the
   * "Private petnames" Privacy setting. Empty = peach icon, filled = warning orange.
   */
  private setupPrivateNote(): void {
    const noteEl = this.container.querySelector(
      '[data-role="petname-note"]'
    ) as HTMLElement | null;
    if (!noteEl) return;

    void import('../../services/PetnameService').then(({ PetnameService }) => {
      const service = PetnameService.getInstance();

      const render = (): void => {
        if (!service.isPrivateNotesEnabled()) {
          noteEl.style.display = 'none';
          this.petnoteTooltipDispose?.();
          this.petnoteTooltipDispose = null;
          return;
        }
        noteEl.style.display = '';

        const note = service.getPetname(this.pubkey);
        const filled = !!note;
        noteEl.classList.toggle('profile-petname-note--filled', filled);
        // nn-tooltip instead of a native title: the element renders late (after
        // PetnameService import), so attachIconTooltips() never sees it. Dispose
        // any previous attachment before re-attaching (render() re-runs).
        const label = filled
          ? _('Edit private note')
          : _('Add private note. Only readable by you under this npub.');
        this.petnoteTooltipDispose?.();
        this.petnoteTooltipDispose = Tooltip.attach(noteEl, label);
        noteEl.innerHTML =
          '<svg width="18" height="18"><use href="#icon-note"/></svg>';
      };
      render();

      // Live gate: the "Private petnames" toggle (gear/privacy settings) or a
      // note mutation (local or relay sync) flips the state — the icon
      // appears/disappears without a PV re-render.
      const subId = this.eventBus.on('petname-notes:changed', () => render());
      this.eventBusSubscriptions.push(subId);

      noteEl.addEventListener('click', async e => {
        e.preventDefault();
        const { ModalService } = await import('../../services/ModalService');
        const current = service.getPetname(this.pubkey) ?? '';
        const result = await ModalService.getInstance().prompt({
          title: _('Private Note'),
          message: _(
            '🔒 Encrypted note about this user. Only you can decrypt and read it.'
          ),
          defaultValue: current,
          placeholder: _(
            'Write anything you want to remember about this user…'
          ),
          allowEmpty: true,
          multiline: true,
        });
        if (result === null) return;
        await service.setPetname(this.pubkey, result.trim());
        render();
      });
    });
  }

  /**
   * NIP-38 general status (kind 30315, d=general). One line under the NIP-05.
   * Foreign profiles: read-only, hidden while empty. Own profile: click to
   * edit in place (Enter/blur saves, Esc cancels, saving empty clears).
   * Saves are optimistic: the new text renders immediately, the relay publish
   * runs in the background and reverts the UI on failure.
   */
  private setupStatus(): void {
    const statusEl = this.container.querySelector(
      '[data-role="status"]'
    ) as HTMLElement | null;
    if (!statusEl) return;

    void import('../../services/UserStatusService').then(
      ({ UserStatusService }) => {
        const service = UserStatusService.getInstance();
        const editable = statusEl.classList.contains(
          'profile-status--editable'
        );
        let current = '';
        // Set once the initial relay fetch resolves. A late fetch must not
        // overwrite an optimistic edit made before it arrived.
        let fetched = false;

        const render = (): void => {
          const hasText = !!current;
          statusEl.classList.toggle('profile-status--empty', !hasText);
          statusEl.textContent = hasText ? current : '';
          if (!editable) statusEl.hidden = !hasText;
        };

        void service.getStatus(this.pubkey).then(text => {
          if (fetched) return; // optimistic edit already won
          current = text ?? '';
          render();
          fetched = true;
        });

        if (!editable) return;

        statusEl.addEventListener('click', () => {
          if (statusEl.querySelector('input')) return; // already editing

          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'input profile-status__input';
          input.placeholder = _('Set status…');
          input.maxLength = 140;

          let done = false;
          const finish = (save: boolean): void => {
            if (done) return;
            done = true;
            const value = input.value.trim();
            input.remove();
            if (!save || value === current) {
              render();
              return;
            }

            // Optimistic: show the new status immediately, publish in the
            // background. Revert if the publish fails (Toast/diagLog come from
            // the service). Concurrent edits are safe: kind 30315 is
            // replaceable, the relay keeps the latest created_at.
            const previous = current;
            current = value;
            fetched = true;
            render();
            void service.setStatus(value).then(ok => {
              if (!ok) {
                current = previous;
                render();
              }
            });
          };

          input.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              finish(true);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              finish(false);
            }
          });
          input.addEventListener('blur', () => finish(true));

          statusEl.classList.remove('profile-status--empty');
          statusEl.textContent = '';
          statusEl.appendChild(input);
          input.value = current;
          input.focus();
          input.select();
        });
      }
    );
  }

  /**
   * Setup tribe button event handler
   */
  private setupTribeButton(): void {
    const tribeButton = this.container.querySelector(
      '.tribe-btn'
    ) as HTMLElement;
    if (!tribeButton) return;
    if (!isTribesEnabled()) return;

    // Show button (hidden by default in HTML)
    tribeButton.style.display = '';

    tribeButton.addEventListener('click', async e => {
      e.preventDefault();

      // Check authentication
      const isAuthenticated = AuthGuard.requireAuth('add to tribe');
      if (!isAuthenticated) return;

      // Get all tribes
      const tribes = await import('../../lists/tribes');
      const tribeFolders = tribes.getFolders();

      if (tribeFolders.length === 0) {
        ToastService.show(
          _('No tribes found. Create a tribe first in the Tribe view.'),
          'info'
        );
        return;
      }

      // Build dropdown options with placeholder first
      const options = [
        { value: '', label: _('Choose a tribe') },
        ...tribeFolders.map(folder => ({
          value: folder.id,
          label: folder.name,
        })),
      ];

      // Show dropdown
      this.showTribeDropdown(options);
    });
  }

  /**
   * Show tribe selection dropdown
   */
  private showTribeDropdown(options: { value: string; label: string }[]): void {
    // Cleanup existing dropdown and listeners
    this.cleanupTribeDropdown();

    const dropdownMount = this.container.querySelector('.tribe-dropdown-mount');
    if (!dropdownMount) return;

    // Create dropdown
    this.tribeDropdown = new NnDropdown({
      options,
      selectedValue: '',
      onChange: folderId => {
        // Close dropdown if placeholder selected
        if (!folderId) {
          this.cleanupTribeDropdown();
          return;
        }
        void this.handleTribeSelection(folderId);
      },
      className: 'tribe-dropdown',
      width: '200px',
    });

    // Mount dropdown
    dropdownMount.appendChild(this.tribeDropdown.getElement());

    // Auto-open dropdown
    const trigger = this.tribeDropdown
      .getElement()
      .querySelector('.nn-dropdown__trigger') as HTMLElement;
    if (trigger) {
      trigger.click();
    }

    // Cleanup dropdown when clicking outside or ESC
    const cleanupHandler = (e: MouseEvent | KeyboardEvent) => {
      const dropdownEl = this.tribeDropdown?.getElement();
      if (!dropdownEl) return;

      const isClickOutside =
        e instanceof MouseEvent && !dropdownEl.contains(e.target as Node);
      const isEscape = e instanceof KeyboardEvent && e.key === 'Escape';

      if (isClickOutside || isEscape) {
        this.cleanupTribeDropdown();
      }
    };

    // Store handlers for cleanup
    this.tribeDropdownCleanupHandlers = [cleanupHandler];

    // Add listeners after a small delay to avoid immediate trigger
    setTimeout(() => {
      document.addEventListener('click', cleanupHandler);
      document.addEventListener('keydown', cleanupHandler);
    }, 0);
  }

  /**
   * Cleanup tribe dropdown and event listeners
   */
  private cleanupTribeDropdown(): void {
    // Remove event listeners
    this.tribeDropdownCleanupHandlers.forEach(handler => {
      document.removeEventListener('click', handler);
      document.removeEventListener('keydown', handler);
    });
    this.tribeDropdownCleanupHandlers = [];

    // Destroy dropdown
    if (this.tribeDropdown) {
      this.tribeDropdown.destroy();
      this.tribeDropdown = null;
    }
  }

  /**
   * Handle tribe selection - adds profile user to selected tribe
   */
  private async handleTribeSelection(folderId: string): Promise<void> {
    try {
      const tribes = await import('../../lists/tribes');
      // Get folder details
      const folder = tribes.getFolder(folderId);
      if (!folder) {
        ToastService.show(_('Tribe not found'), 'error');
        return;
      }

      // Check if user is already in THIS specific tribe
      const allMembers = tribes.getMembers();
      const isInThisTribe = allMembers.some(
        m => m.pubkey === this.pubkey && m.category === folder.name
      );

      if (isInThisTribe) {
        ToastService.show(
          _('User is already in tribe "%s"', folder.name),
          'info'
        );
        return;
      }

      // Add member to tribe (public member)
      // IMPORTANT: Use folder.name as category (for NIP-51), but folder.id for FolderService
      tribes.addMember(
        this.pubkey,
        false, // isPrivate = false
        folder.name, // category = tribe name (for NIP-51)
        folder.id // folderId for FolderService assignment
      );

      // Explicitly emit event to trigger auto-sync in Easy Mode
      // (addMember calls setMembers which emits, but being explicit for safety)
      this.eventBus.emit('tribe:updated');

      ToastService.show(_('Added to tribe "%s"', folder.name), 'success');
    } catch (error) {
      console.error('Failed to add to tribe:', error);
      ToastService.show(_('Failed to add to tribe'), 'error');
    } finally {
      // Cleanup dropdown
      this.cleanupTribeDropdown();
    }
  }

  /**
   * Setup profile image click handler (open in ImageViewer)
   */
  private setupProfileImageClick(picture: string, banner: string): void {
    // Make profile avatar clickable
    const avatar = this.container.querySelector('.profile-pic--big');
    if (avatar) {
      avatar.classList.add('clickable');
      avatar.addEventListener('click', async () => {
        const { getImageViewer } = await import('../ui/ImageViewer');
        const imageViewer = getImageViewer();
        imageViewer.open({ images: [picture] });
      });
    }

    // Make banner clickable (if exists)
    if (banner) {
      const bannerEl = this.container.querySelector('.profile-banner');
      if (bannerEl && !bannerEl.classList.contains('profile-banner-fallback')) {
        bannerEl.classList.add('clickable');
        bannerEl.addEventListener('click', async () => {
          const { getImageViewer } = await import('../ui/ImageViewer');
          const imageViewer = getImageViewer();
          imageViewer.open({ images: [banner] });
        });
      }
    }
  }

  /**
   * Mount timeline with author filter
   */
  private async mountTimeline(): Promise<void> {
    const timelineContainer = this.container.querySelector('.profile-timeline');
    if (!timelineContainer) {
      console.error('❌ PV: Timeline container not found');
      return;
    }

    try {
      // Get current user (optional - reading doesn't require login)
      const currentUser = this.authService.getCurrentUser();

      // Use logged-in user's pubkey if available, otherwise use profile's pubkey
      // (TimelineUI needs first param, but when filterAuthorPubkey is set, following list is not used)
      const userPubkey = currentUser ? currentUser.pubkey : this.pubkey;

      // Create the timeline for a single author's complete feed
      this.timeline = new Timeline(
        userPubkey,
        profileTimelineConfig(this.pubkey)
      );

      // Mount timeline
      timelineContainer.appendChild(this.timeline.getElement());
    } catch (_error) {
      console.error('❌ PV: Failed to mount timeline', _error);
    }
  }

  /**
   * Fetch the viewed user's pinned note (kind 10001 pin list) and render it
   * above the notes feed. No pinned note → slot stays empty/hidden.
   */
  private async mountPinnedNote(): Promise<void> {
    const mount = this.container.querySelector(
      '.profile-pinned-mount'
    ) as HTMLElement | null;
    if (!mount) return;

    try {
      const { fetchPinnedNoteId } = await import('../../lists/pins');
      const pinnedId = await fetchPinnedNoteId(this.pubkey, true);

      if (!pinnedId) {
        mount.innerHTML = '';
        mount.hidden = true;
        return;
      }

      // Fetch the pinned note itself (any kind the author pinned)
      const { fetchNostrEvents } = await import(
        '../../services/FetchNostrEvents'
      );
      const relays = [
        ...new Set([
          ...RelayConfig.getInstance().getReadRelays(),
          ...RelayConfig.getInstance().getAggregatorRelays(),
        ]),
      ];
      const result = await fetchNostrEvents({
        relays,
        ids: [pinnedId],
        timeout: 5000,
      });

      const pinnedEvent = result.events[0];
      if (!pinnedEvent) {
        mount.innerHTML = '';
        mount.hidden = true;
        return;
      }

      mount.innerHTML = '';
      mount.hidden = false;
      const noteElement = NoteUI.createNoteElement(pinnedEvent, {
        collapsible: true,
        islFetchStats: true,
        isLoggedIn: this.authService.getCurrentUser() !== null,
        headerSize: 'medium',
        depth: 0,
      });
      noteElement.classList.add('profile-pinned-note');
      mount.appendChild(noteElement);
    } catch (_error) {
      console.error('❌ PV: Failed to mount pinned note', _error);
    }
  }

  /**
   * Show error message
   */
  private showError(message: string): void {
    this.container.innerHTML = `
      <div class="profile-error">
        <p>❌ ${escapeHtml(message)}</p>
      </div>
    `;
  }

  /**
   * Show muted profile placeholder with unmute options
   */
  private async showMutedProfile(): Promise<void> {
    this.container.innerHTML =
      await this.muteManager.renderMutedProfile(escapeHtml);
    this.muteManager.setupUnmuteButton(this.container, () => {
      // Reload profile after unmute
      void this.render();
    });
  }

  /**
   * Apply the search trigger's mount state: mounted only while the
   * Search object is visible (soft dependency — see
   * setupObjectsHiddenListener).
   */
  private syncSearchComponent(): void {
    this.unmountSearchComponent();
    if (!isFocusDomainHidden('search')) this.mountSearchComponent();
  }

  /** Tear the trigger down: component destroy (doc listeners + DOM) + tooltip. */
  private unmountSearchComponent(): void {
    if (this.searchComponent) {
      this.searchComponent.destroy();
      this.searchComponent = null;
    }
    this.searchTooltipDispose?.();
    this.searchTooltipDispose = null;
  }

  private mountSearchComponent(): void {
    // Create search component with the existing search behaviour moved into
    // the onSubmit closure — the component itself is now behaviour-agnostic.
    this.searchComponent = new ProfileSearchComponent({
      onSubmit: async (searchTerms, helpers) => {
        if (!searchTerms) return;
        const profileApi = this.profileModuleApi;
        if (!profileApi) {
          helpers.showStatus(_('Profile module not available'), 'error');
          return;
        }

        helpers.setButtonState('loading');
        try {
          const result = await profileApi.searchUserNotes({
            pubkeyHex: this.pubkey,
            searchTerms,
            onProgress: message => helpers.showStatus(message, 'info'),
          });

          // v2: no persistent search view listens here — stash the
          // payload and open the Search object; its attach consumes the
          // handoff and renders the results (result click → SNV).
          window.__noornote_profile_search = {
            query: searchTerms,
            results: result.events,
            meta: `${result.matchCount} match${result.matchCount !== 1 ? 'es' : ''} found (searched ${result.totalNotes} note${result.totalNotes !== 1 ? 's' : ''} from ${result.dateRange.start} to ${result.dateRange.end})`,
          };
          Router.getInstance().navigate('/search');

          helpers.hideStatus();
          helpers.setButtonState('idle');
          helpers.collapse();
        } catch (error) {
          console.error('[ProfileSearch] Search failed:', error);
          helpers.showStatus(_('Search failed: %s', String(error)), 'error');
          helpers.setButtonState('idle');
        }
      },
    });

    // Mount search component in header
    const searchMount = this.container.querySelector(
      '.textinput-overlay-mount'
    );
    if (searchMount && this.searchComponent) {
      searchMount.appendChild(this.searchComponent.getElement());

      // The search trigger mounts after attachIconTooltips() ran, so give it its
      // nn-tooltip here (drop the native title, attach the shared popup).
      const searchLink = searchMount.querySelector(
        '.textinput-overlay__link'
      ) as HTMLElement | null;
      const label = searchLink?.getAttribute('title');
      if (searchLink && label) {
        searchLink.removeAttribute('title');
        this.searchTooltipDispose = Tooltip.attach(searchLink, label);
      }
    }
  }

  /**
   * Load profile lists (mounted bookmark folders) — inline on PV
   * Re-runnable: destroys the previous component before re-rendering.
   */
  private async loadProfileLists(): Promise<void> {
    // Anchor for ProfileListsComponent — it inserts the rendered Portfolio
    // sibling AFTER this element. `.profile-nip01` is the profile-header
    // wrapper; rendering after it lands the Portfolio between the header
    // and the articles/timeline sections (same position as before the
    // dedicated mount div was removed).
    const anchor = this.container.querySelector('.profile-nip01');
    if (!anchor) return;

    // Sanctioned gate helper (focusUiSetting): addon flag AND — v2 only —
    // the bookmarks object not hidden. A hidden bookmarks object must not
    // keep the Portfolio alive: it fetches bookmarks from relays on mount
    // (fetchBookmarksFromRelays), which would sync a hidden feature.
    const { isBookmarksUiActive } = await import(
      '../../helpers/focusUiSetting'
    );
    if (!isBookmarksUiActive()) return;

    if (this.profileListsComponent) {
      this.profileListsComponent.destroy();
      this.profileListsComponent = null;
    }

    const { ProfileListsComponent: PLC } = await import(
      '../profile/ProfileListsComponent'
    );
    this.profileListsComponent = new PLC(this.pubkey);
    await this.profileListsComponent.render(anchor);
  }

  /**
   * Wire the profile content tabs. No empty tabs: every section loads
   * ONCE at mount and a tab is revealed only when its section has
   * content (the carousels self-gate empty results to display:none);
   * sections without anything never get a tab. Notes is the default and
   * always visible (timeline-backed). A failed load reveals its tab so
   * the click-retry stays reachable — a retry-then-empty shows the hint
   * instead of a blank area. Trades the old "fetch on first click"
   * laziness for the no-empty-tabs requirement (user decision
   * 2026-11-24): the ~6 extra author-filters run at profile open.
   */
  private setupProfileTabs(): void {
    const tabRow = this.container.querySelector('.profile-tabs');
    if (!tabRow) return;

    const activate = (tab: string): void => {
      tabRow.querySelectorAll('.tab').forEach(btn => {
        btn.classList.toggle(
          'tab--active',
          (btn as HTMLElement).dataset.tab === tab
        );
      });
      this.container.querySelectorAll('.profile-section').forEach(sec => {
        (sec as HTMLElement).hidden =
          (sec as HTMLElement).dataset.section !== tab;
      });
    };

    // Each non-notes section loads exactly once, on its first tab open.
    const sections: Array<{ tab: string; loader: () => Promise<void> }> = [
      { tab: 'articles', loader: () => this.loadArticlesCarousel() },
      { tab: 'videos', loader: () => this.loadVideosCarousel() },
      { tab: 'products', loader: () => this.loadListingsCarousel() },
      { tab: 'zapstore', loader: () => this.loadZapstoreApps() },
      { tab: 'websites', loader: () => this.loadNsitesCarousel() },
      { tab: 'calendar', loader: () => this.loadCalendarSection() },
      { tab: 'badges', loader: () => this.loadBadgesCarousel() },
    ];
    const loadState = new Map<string, 'loading' | 'loaded'>();

    const loadSection = (tab: string, loader: () => Promise<void>): void => {
      if (loadState.has(tab)) return;
      loadState.set(tab, 'loading');
      void loader()
        .then(() => {
          loadState.set(tab, 'loaded');
          const btn = tabRow.querySelector(`.tab[data-tab="${tab}"]`);
          const wasRevealed = !!btn && !btn.hasAttribute('hidden');
          const section = this.container.querySelector(
            `.profile-section[data-section="${tab}"]`
          );
          const hasItems =
            !!section &&
            [...section.children].some(
              c => (c as HTMLElement).style.display !== 'none'
            );
          if (hasItems) {
            btn?.removeAttribute('hidden');
          } else if (wasRevealed) {
            // Revealed by an earlier failed load, now confirmed empty:
            // show the hint so the activated tab does not sit on a blank
            // area (first-load empties just keep the tab hidden).
            if (section && !section.querySelector('.setting__desc')) {
              const hint = document.createElement('p');
              hint.className = 'setting__desc';
              hint.textContent = _(
                'Nothing published here yet, or not available on your relays.'
              );
              section.appendChild(hint);
            }
          }
        })
        .catch(() => {
          // Transient failure — reveal the tab so the click-retry path
          // stays reachable (retry-then-empty shows the hint).
          loadState.delete(tab);
          tabRow
            .querySelector(`.tab[data-tab="${tab}"]`)
            ?.removeAttribute('hidden');
        });
    };

    /**
     * No empty tabs: every section loads once at mount (NOT on first
     * click) — only a section with content gets its tab (reveal happens
     * in loadSection above). The click listeners below stay for the
     * retry path only.
     */
    for (const { tab, loader } of sections) {
      loadSection(tab, loader);
    }

    tabRow.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = (btn as HTMLElement).dataset.tab;
        if (!tab) return;
        activate(tab);
        const entry = sections.find(s => s.tab === tab);
        if (entry) loadSection(tab, entry.loader);
      });
    });

    // Soft dependency live-wired: the booking page switch flips the
    // calendar tab on an OPEN profile view instantly (the section load
    // state is cached per view instance — without this the stale tab
    // would survive until the next reload). Own profile only: the switch
    // exists solely in the account's own booking manager.
    const bookingSubId = this.eventBus.on(
      'calendar:booking-page-changed',
      ({ enabled }) => {
        const currentUser = this.authService.getCurrentUser()?.pubkey;
        if (!currentUser || currentUser !== this.pubkey) return;
        const calTab = tabRow.querySelector('.tab[data-tab="calendar"]');
        if (!calTab) return;
        if (!enabled) {
          calTab.setAttribute('hidden', '');
          const activeSection = this.container.querySelector(
            '.profile-section[data-section="calendar"]'
          ) as HTMLElement | null;
          if (activeSection && !activeSection.hidden) activate('notes');
          return;
        }
        const calEntry = sections.find(s => s.tab === 'calendar');
        if (!calEntry) return;
        if (!loadState.has('calendar')) {
          loadSection('calendar', calEntry.loader);
        } else {
          // Already loaded: reveal only when the section actually has
          // visible content (same no-empty-tabs rule as loadSection).
          const section = this.container.querySelector(
            '.profile-section[data-section="calendar"]'
          );
          const hasItems =
            !!section &&
            [...section.children].some(
              c => (c as HTMLElement).style.display !== 'none'
            );
          if (hasItems) calTab.removeAttribute('hidden');
        }
      }
    );
    this.eventBusSubscriptions.push(bookingSubId);
  }

  /**
   * Load this author's public calendar content (phase 2.5): own calendar
   * events (31922/31923) + published collections (31924) as full cards.
   * Private events (32678/32123) are NEVER fetched here — they belong to the
   * author's own addon grid only.
   *
   * Documented architecture exception: direct NostrTransport access —
   * ProfileView is on the M2 allowlist (see /build-validate Step 28).
   */
  private async loadCalendarSection(): Promise<void> {
    const mount = this.container.querySelector('.profile-calendar-mount');
    if (!mount) return;

    try {
      // Soft dependency (dependency graph): the PV calendar tab needs the
      // calendar object ACTIVE and the booking page enabled. Own profile:
      // the addon flag covers both shells (v1 Enable switch / v2 hidden
      // store drives the same flag) and the LOCALLY persisted switch
      // position is the instant truth (no relay lag) — null falls back
      // to the published config. Foreign profiles gate on the owner's
      // published kind-30078 config. OFF or hidden → no tab, no fetch.
      const isOwnProfile =
        this.authService.getCurrentUser()?.pubkey === this.pubkey;
      const { BookingService } = await import(
        '../../addons/calendar/BookingService'
      );
      if (isOwnProfile) {
        const { isCalendarEnabled } = await import('../../addons/calendar');
        if (!isCalendarEnabled()) return;
        const localEnabled =
          BookingService.getInstance().getLocalBookingPageEnabled();
        if (localEnabled === false) return;
        if (localEnabled === null) {
          const config = await BookingService.getInstance()
            .fetchConfigForPubkey(this.pubkey)
            .catch(() => null);
          if (!config?.enabled) return;
        }
      } else {
        const config = await BookingService.getInstance()
          .fetchConfigForPubkey(this.pubkey)
          .catch(() => null);
        if (!config?.enabled) return;
      }

      const { NostrTransport } = await import(
        '../../services/transport/NostrTransport'
      );
      const { RelayConfig } = await import('../../services/RelayConfig');
      const transport = NostrTransport.getInstance();
      const relayConfig = RelayConfig.getInstance();
      const relays = [
        ...new Set([
          ...relayConfig.getReadRelays(),
          ...relayConfig.getAggregatorRelays(),
        ]),
      ];

      const events = await transport.fetchDirect(
        relays,
        [
          {
            kinds: [31924],
            authors: [this.pubkey],
            limit: 200,
          } as import('@nostr-dev-kit/ndk').NDKFilter<number>,
        ],
        8000,
        'ProfileCalendar'
      );
      if (events.length === 0) return;

      const { CalendarEventProcessor } = await import(
        '../ui/note-processing/CalendarEventProcessor'
      );
      const { CalendarEventCardRenderer } = await import(
        '../ui/note-rendering/CalendarEventCardRenderer'
      );

      const section = document.createElement('div');
      section.className = 'profile-calendar-carousel section';
      section.innerHTML = `<h2>${_('Calendar')}</h2><div class="profile-calendar-carousel__list"></div>`;
      mount.appendChild(section);

      const list = section.querySelector('.profile-calendar-carousel__list')!;

      // Only published event calendars (kind 31924) — individual events are
      // not listed here; they surface via their calendar / the grid.
      const collections = events
        .filter(e => e.kind === 31924)
        .sort((a, b) => b.created_at - a.created_at);

      for (const ev of collections) {
        try {
          const processed = CalendarEventProcessor.process(ev);
          const card = CalendarEventCardRenderer.renderCollection(processed, {
            collapsible: false,
            depth: 1,
          });
          card.style.marginBottom = 'var(--gap)';
          list.appendChild(card);
        } catch {
          // Skip malformed events.
        }
      }
    } catch (error) {
      // Empty tab stays hidden (revealTabIfHasItems).
      console.debug('Profile calendar load failed:', error);
    }
  }

  private async loadBadgesCarousel(): Promise<void> {
    const badgesMount = this.container.querySelector('.profile-badges-mount');
    if (!badgesMount) return;

    // Fetch kind:10008 (new) and kind:30008 (legacy) for this profile via the
    // profile module (relay broadening lives in the badge orchestrator).
    const events =
      (await this.profileModuleApi?.fetchProfileBadgeEvents(this.pubkey)) ?? [];

    if (events.length === 0) return;

    // Prefer kind:10008 over kind:30008
    const profileBadges =
      events.find(e => e.kind === 10008) || events.find(e => e.kind === 30008);
    if (!profileBadges) return;

    // Parse alternating a+e tag pairs, deduplicate by coordinate
    const pairs: { coordinate: string; awardId: string }[] = [];
    const seenCoordinates = new Set<string>();
    const tags = profileBadges.tags;
    for (let i = 0; i < tags.length - 1; i++) {
      if (tags[i]![0] === 'a' && tags[i + 1]![0] === 'e') {
        const coord = tags[i]![1]!;
        if (!seenCoordinates.has(coord)) {
          seenCoordinates.add(coord);
          pairs.push({ coordinate: coord, awardId: tags[i + 1]![1]! });
        }
        i++;
      }
    }

    if (pairs.length === 0) return;

    const section = document.createElement('div');
    section.className = 'profile-badges-carousel section';
    section.innerHTML = `<h2>${_('Badges')}</h2><div class="profile-badges-carousel__list"></div>`;
    badgesMount.appendChild(section);

    const list = section.querySelector('.profile-badges-carousel__list')!;
    const shown = pairs.slice(0, 8);
    const defsMap =
      (await this.profileModuleApi?.fetchBadgeDefinitions(
        shown.map(p => p.coordinate)
      )) ?? new Map<string, never>();
    for (const pair of shown) {
      const def = defsMap.get(pair.coordinate);
      if (!def) continue;

      const thumb = document.createElement('div');
      thumb.className = 'profile-badges-carousel__thumb';
      thumb.title = def.name;

      if (def.thumb || def.image) {
        thumb.innerHTML = `<img src="${escapeHtmlAttr(def.thumb || def.image || '')}" alt="${escapeHtmlAttr(def.name)}" loading="lazy" />`;
      } else {
        thumb.textContent = '🏅';
        thumb.classList.add('profile-badges-carousel__thumb--emoji');
      }

      const capturedDef = def;
      thumb.addEventListener('click', async () => {
        const { ModalService } = await import('../../services/ModalService');
        const content = document.createElement('div');
        const imgHtml =
          capturedDef.thumb || capturedDef.image
            ? `<img src="${escapeHtmlAttr(capturedDef.image || capturedDef.thumb || '')}" alt="${escapeHtmlAttr(capturedDef.name)}" />`
            : '<div>🏅</div>';
        const issuerName = (
          await import('../../services/UserProfileService')
        ).UserProfileService.getInstance().getDisplayName(
          capturedDef.issuerPubkey
        );
        const issuerNpub = (await import('../../helpers/nip19')).hexToNpub(
          capturedDef.issuerPubkey
        );
        content.innerHTML = `
          <div>${imgHtml}</div>
          ${capturedDef.description ? `<p>${escapeHtml(capturedDef.description)}</p>` : ''}
          <p>${_('by')} <a href="/profile/${issuerNpub}" class="mention-link">${escapeHtml(issuerName)}</a></p>
          <div class="l-row--right">
            <button class="btn-v2 btn-v2--outline" type="button" data-action="close">${_('Close')}</button>
          </div>
        `;
        content
          .querySelector('[data-action="close"]')
          ?.addEventListener('click', () => ModalService.getInstance().hide());
        ModalService.getInstance().show({
          title: capturedDef.name,
          content,
          width: '360px',
          height: 'auto',
        });
      });

      list.appendChild(thumb);
    }

    if (pairs.length > 8) {
      const more = document.createElement('span');
      more.textContent = `+${pairs.length - 8}`;
      more.className = 'profile-badges-carousel__more';
      list.appendChild(more);
    }
  }

  /**
   * Load articles carousel (user's long-form articles)
   */
  /** Carousel-styled "Loading …" placeholder shown while the (now wait-for-all) fetch runs. */
  private appendCarouselLoading(
    mount: Element,
    title: string,
    label: string
  ): HTMLElement {
    const el = document.createElement('div');
    el.className = 'nn-scroll-carousel';
    el.innerHTML = `<div class="nn-scroll-carousel__header"><h2 class="nn-scroll-carousel__title">${title}</h2></div><div class="nn-scroll-carousel__loading pulsate">${label}</div>`;
    mount.appendChild(el);
    return el;
  }

  private async loadArticlesCarousel(): Promise<void> {
    const articlesMount = this.container.querySelector(
      '.profile-articles-mount'
    );
    if (!articlesMount) return;

    const loading = this.appendCarouselLoading(
      articlesMount,
      _('Articles'),
      _('Loading articles…')
    );
    this.articlesCarousel = new ProfileArticlesCarousel(this.pubkey);
    const element = await this.articlesCarousel.render();
    loading.remove();
    articlesMount.appendChild(element);
  }

  /**
   * Load videos carousel (user's video notes)
   */
  private async loadVideosCarousel(): Promise<void> {
    const videosMount = this.container.querySelector('.profile-videos-mount');
    if (!videosMount) return;

    const loading = this.appendCarouselLoading(
      videosMount,
      _('Videos'),
      _('Loading videos…')
    );
    this.videosCarousel = new ProfileVideosCarousel(this.pubkey);
    const element = await this.videosCarousel.render();
    loading.remove();
    videosMount.appendChild(element);
  }

  /**
   * Load the user's NIP-5A static websites (nsite manifests) card grid
   */
  private async loadNsitesCarousel(): Promise<void> {
    const nsitesMount = this.container.querySelector('.profile-nsites-mount');
    if (!nsitesMount) return;

    const loading = this.appendCarouselLoading(
      nsitesMount,
      _('Websites'),
      _('Loading websites…')
    );
    this.nsitesCarousel = new ProfileNsitesCarousel(this.pubkey);
    const element = await this.nsitesCarousel.render();
    loading.remove();
    nsitesMount.appendChild(element);
  }

  /**
   * Load NIP-99 listings carousel — gated by the viewer's local
   * `isProfileListingsEnabled()` preference. Applies uniformly to own
   * and foreign profiles. Listings are public events, no NIP-78 sync
   * required.
   */
  private async loadListingsCarousel(): Promise<void> {
    if (!isProfileListingsEnabled()) return;

    const mount = this.container.querySelector('.profile-listings-mount');
    if (!mount) return;

    this.listingsCarousel = new ProfileListingsCarousel(this.pubkey);
    const element = await this.listingsCarousel.render();
    mount.appendChild(element);
  }

  /**
   * Load Zapstore apps for this user.
   *
   * Documented architecture exception: direct NostrTransport access — the
   * zapstore relay is a dedicated-relay protocol (see ZapstoreAppView).
   */
  private async loadZapstoreApps(): Promise<void> {
    const mount = this.container.querySelector('.profile-zapstore-mount');
    if (!mount) {
      diagLog('system', 'ZapstoreApps: mount element not found', {
        pubkey: this.pubkey.slice(0, 8),
      });
      return;
    }

    try {
      const { NostrTransport } = await import(
        '../../services/transport/NostrTransport'
      );
      const transport = NostrTransport.getInstance();

      diagLog('system', 'ZapstoreApps: fetching', {
        pubkey: this.pubkey.slice(0, 8),
      });

      const events = await transport.fetch(
        ['wss://relay.zapstore.dev'],
        [
          {
            kinds: [32267],
            authors: [this.pubkey],
            limit: 10,
          } as import('@nostr-dev-kit/ndk').NDKFilter<number>,
        ],
        8000,
        false,
        'ZapstoreApps'
      );

      diagLog('system', `ZapstoreApps: fetch result`, {
        pubkey: this.pubkey.slice(0, 8),
        eventCount: events.length,
      });

      if (events.length === 0) return;

      const { encodeNaddr } = await import('../../services/NostrToolsAdapter');
      const { escapeHtml, escapeHtmlAttr } = await import(
        '../../helpers/escapeHtml'
      );

      // Each app renders as a Note-Card-style card: icon + name + summary header,
      // description, and a row of screenshots. No interactions / replies (those
      // live on the app's detail page, opened by clicking the card).
      const cards = events.map(event => {
        const tags = event.tags || [];
        const name = getTag(tags, 'name', 'Untitled');
        const summary = getTag(tags, 'summary');
        const icon = getTag(tags, 'icon');
        const description = event.content || '';
        const images = tags
          .filter(t => t[0] === 'image')
          .map(t => t[1] || '')
          .filter(Boolean);
        const identifier = getTag(tags, 'd');
        const naddr = encodeNaddr({
          kind: 32267,
          pubkey: event.pubkey,
          identifier,
          relays: ['wss://relay.zapstore.dev'],
        });

        const iconHtml = icon
          ? `<img class="profile-zapstore-app__icon" src="${escapeHtmlAttr(icon)}" alt="" loading="lazy" />`
          : '';
        const shotsHtml = images.length
          ? `<div class="profile-zapstore-app__shots">${images.map(img => `<img src="${escapeHtmlAttr(img)}" alt="" loading="lazy" />`).join('')}</div>`
          : '';

        return `
          <div class="profile-zapstore-app" data-route="/zapstore/${escapeHtmlAttr(naddr)}">
            <div class="profile-zapstore-app__header">
              ${iconHtml}
              <div class="profile-zapstore-app__id">
                <span class="profile-zapstore-app__name">${escapeHtml(name)}</span>
                ${summary ? `<span class="profile-zapstore-app__summary">${escapeHtml(summary)}</span>` : ''}
              </div>
            </div>
            ${description ? `<p class="profile-zapstore-app__desc">${escapeHtml(description)}</p>` : ''}
            ${shotsHtml}
          </div>
        `;
      });

      mount.innerHTML = `<div class="profile-zapstore-apps">${cards.join('')}</div>`;

      // Click handlers for internal navigation
      const { Router } = await import('../../services/Router');
      mount.querySelectorAll('.profile-zapstore-app').forEach(card => {
        card.addEventListener('click', () => {
          // v2: detached render in the focused column
          // (zapstore-integration.md); classic Router navigation stays
          // as the fallback (seam not mounted).
          const naddr = (card as HTMLElement).dataset.route?.slice(
            '/zapstore/'.length
          );
          if (naddr && delegateToFocusUi('zapstore', naddr)) return;
          const route = (card as HTMLElement).dataset.route;
          if (route) Router.getInstance().navigate(route);
        });
      });
    } catch (error) {
      diagLog('system', 'ZapstoreApps: fetch failed', {
        pubkey: this.pubkey.slice(0, 8),
        error: String(error),
      });
    }
  }

  /**
   * Save view state (implements View base class)
   */
  public override saveState(): void {
    // Delegate to the inner timeline — it owns the correct scroll container
    // (.primary-content for ProfileView) via its ScrollPositionManager.
    this.timeline?.saveState();
  }

  /**
   * Restore view state (implements View base class)
   */
  public override restoreState(): void {
    this.timeline?.restoreState();
  }

  /**
   * Setup profile blinking on initial render
   */
  private setupProfileBlinking(displayName: string, picture: string): void {
    const avatar = this.container.querySelector(
      '.profile-pic--big'
    ) as HTMLImageElement;
    const nameEl = this.container.querySelector('.profile-name') as HTMLElement;
    if (!avatar || !nameEl) return;

    this.updateProfileWithBlinking(avatar, nameEl, displayName, picture);
  }

  /**
   * Update avatar and name with blinking logic (for both initial and subsequent renders)
   */
  private updateProfileWithBlinking(
    avatar: HTMLImageElement,
    nameEl: HTMLElement,
    currentName: string,
    currentPicture: string
  ): void {
    // Don't apply profile recognition to your own profile
    if (this.authService.isCurrentUser(this.pubkey)) {
      avatar.src = currentPicture;
      this.setNamePreservingPetname(nameEl, currentName);
      return;
    }

    const rt = this.getRecognitionRuntime();
    const encounter = rt?.service?.getEncounter(this.pubkey);

    // Check if we need to update lastKnown metadata
    if (
      encounter &&
      (currentPicture !== encounter.lastKnownPictureUrl ||
        currentName !== encounter.lastKnownName)
    ) {
      rt?.service?.updateLastKnown(this.pubkey, currentName, currentPicture);
    }

    // Determine if blinking should be active
    const shouldBlink =
      encounter && rt?.service?.hasChangedWithinWindow(this.pubkey);

    // Update avatar with blinking
    if (shouldBlink && encounter) {
      // Start avatar blinking
      if (!this.blinker && rt?.ProfileBlinker) {
        this.blinker = new rt.ProfileBlinker(avatar);
      }
      if (this.blinker && !this.blinker.isBlinking()) {
        this.blinker.start(currentPicture, encounter.firstPictureUrl);
      }
    } else {
      // Stop blinking or just set image
      if (this.blinker && this.blinker.isBlinking()) {
        this.blinker.stop(currentPicture);
      } else {
        avatar.src = currentPicture;
      }
    }

    // Update name with blinking
    if (shouldBlink && encounter) {
      // Start name blinking
      if (!this.nameBlinker && rt?.TextBlinker) {
        this.nameBlinker = new rt.TextBlinker(nameEl);
      }
      if (this.nameBlinker && !this.nameBlinker.isBlinking()) {
        this.nameBlinker.start(currentName, encounter.firstName);
      }
    } else {
      // Stop blinking or just set text
      if (this.nameBlinker && this.nameBlinker.isBlinking()) {
        this.nameBlinker.stop(currentName);
      } else {
        this.setNamePreservingPetname(nameEl, currentName);
      }
    }
  }

  private setNamePreservingPetname(nameEl: HTMLElement, name: string): void {
    const petnameSpan = nameEl.querySelector('[data-role="petname"]');
    const noteSpan = nameEl.querySelector('[data-role="petname-note"]');
    nameEl.textContent = name;
    if (petnameSpan) nameEl.appendChild(petnameSpan);
    if (noteSpan) nameEl.appendChild(noteSpan);
  }

  /**
   * Get the npub for this profile
   */
  public getNpub(): string {
    return this.npub;
  }

  /**
   * Get the profile view element
   */
  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Cleanup resources (implements View base class)
   */
  public destroy(): void {
    // Detach header icon tooltips
    this.tooltipDisposers.forEach(dispose => dispose());
    this.tooltipDisposers = [];
    this.petnoteTooltipDispose?.();
    this.petnoteTooltipDispose = null;
    this.petTooltipDispose?.();
    this.petTooltipDispose = null;

    // Cleanup profile subscription
    this.profileUnsubscribe?.();
    this.profileUnsubscribe = null;

    // Cleanup TypedEventBus subscriptions
    this.eventBusSubscriptions.forEach(id => this.eventBus.off(id));
    this.eventBusSubscriptions = [];

    if (this.blinker) {
      this.blinker.destroy();
      this.blinker = null;
    }
    if (this.nameBlinker) {
      this.nameBlinker.destroy();
      this.nameBlinker = null;
    }
    this.cleanupTribeDropdown();
    if (this.timeline) {
      this.timeline.destroy();
    }
    this.unmountSearchComponent();
    if (this.profileListsComponent) {
      this.profileListsComponent.destroy();
    }
    if (this.articlesCarousel) {
      this.articlesCarousel.destroy();
    }
    if (this.videosCarousel) {
      this.videosCarousel.destroy();
    }
    if (this.nsitesCarousel) {
      this.nsitesCarousel.destroy();
      this.nsitesCarousel = null;
    }
    if (this.listingsCarousel) {
      this.listingsCarousel.destroy();
      this.listingsCarousel = null;
    }
    for (const observer of this.carouselObservers) observer.disconnect();
    this.carouselObservers = [];
    this.container.remove();
  }
}
