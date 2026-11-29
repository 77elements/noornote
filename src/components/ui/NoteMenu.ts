/**
 * NoteMenu Component
 * Reusable dropdown menu for note actions (Copy ID, Share, Mute, etc.)
 * Single responsibility: Provide context menu for any note in any view
 * Used in: Timeline View, Single Note View, Profile View
 */

import {
  type Event as NostrEvent,
  encodeNaddr,
  encodeNevent,
} from '../../services/NostrToolsAdapter';
import { ModuleLoader } from '../../core/ModuleLoader';
import { getMenuClipRect } from '../../helpers/dropdownPositioning';
import { canonicalShareUrl } from '../../helpers/canonicalShareUrl';
import { _ } from '../../i18n';
import type { TimelineModuleApi } from '../../modules/timeline/contracts';
import type { NotificationsModuleApi } from '../../modules/notifications/contracts';
import { RawEventModal } from '../raw-event/RawEventModal';
import { ReportModal } from '../report/ReportModal';
import { DeleteNoteModal } from '../delete/DeleteNoteModal';
import { AuthService } from '../../services/AuthService';
import { MuteOrchestrator } from '../../lists/mutes';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { AuthGuard } from '../../services/AuthGuard';
import { ToastService } from '../../services/ToastService';
import { TypedEventBus } from '../../core/TypedEventBus';
import { ClipboardActionsService } from '../../services/ClipboardActionsService';
import { RelayConfig } from '../../services/RelayConfig';
import { capRelayHints } from '../../helpers/capRelayHints';
import { getTag } from '../../helpers/tagUtils';
import { ModalService } from '../../services/ModalService';
import {
  isBookmarksUiActive,
  isTribesUiActive,
} from '../../helpers/focusUiSetting';

export interface NoteMenuOptions {
  eventId: string;
  authorPubkey: string;
  rawEvent?: NostrEvent;
  /**
   * 'minimal' shows only the data-safe actions (copy ids, view raw JSON) —
   * no bookmark / mute / report / share, which need kind context the
   * unsupported-kind fallback cards don't have. Default: 'full'.
   */
  mode?: 'full' | 'minimal';
}

// SVG sprite icon helper — references symbols from index.html sprite sheet
const icon = (id: string, size = 16) =>
  `<svg width="${size}" height="${size}"><use href="#icon-${id}"/></svg>`;

const ICONS = {
  copy: icon('copy'),
  bookmark: icon('bookmark'),
  tribe: icon('tribe'),
  code: icon('code'),
  trash: icon('trash'),
  report: icon('report'),
  mute: icon('mute'),
  muteThread: icon('mute-thread'),
  notification: icon('bell'),
  link: icon('link'),
  share: icon('share-link'),
  pin: icon('pin'),
} as const;

export class NoteMenu {
  private triggerElement: HTMLElement;
  private menuElement: HTMLElement;
  private options: NoteMenuOptions;
  private isOpen: boolean = false;
  private outsideClickHandler: (e: MouseEvent) => void;

  constructor(options: NoteMenuOptions) {
    this.options = options;
    this.triggerElement = this.createTrigger();
    this.menuElement = document.createElement('div'); // Placeholder, will be built on open
    // Capture phase: the shell's surfaces/headers stopPropagation clicks
    // in the BUBBLE phase — a bubble listener on document would never see
    // them and the menu would stay open. Own trigger/menu clicks are
    // ignored (the trigger's own handler owns the toggle).
    this.outsideClickHandler = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (this.menuElement.contains(target)) return;
      if (this.triggerElement.contains(target)) return;
      this.closeMenu();
    };
    this.setupEventListeners();
  }

  /**
   * Create the 3-dot menu trigger button
   */
  private createTrigger(): HTMLElement {
    const trigger = document.createElement('button');
    trigger.className = 'note-menu-trigger';
    trigger.setAttribute('aria-label', _('Note options'));
    trigger.innerHTML = `<svg width="16" height="16"><use href="#icon-menu-dots"/></svg>`;

    return trigger;
  }

  /**
   * Create the dropdown menu
   */
  private async createMenu(): Promise<HTMLElement> {
    const menu = document.createElement('div');
    menu.className = 'note-menu-dropdown';
    menu.style.display = 'none';

    // Minimal mode: only the actions that need no kind-specific data or
    // orchestration — used by unsupported-kind fallback cards.
    if (this.options.mode === 'minimal') {
      menu.innerHTML = `
        <button class="note-menu-item" data-action="copy-event-id">
          ${ICONS.copy}
          Copy event ID
        </button>

        <button class="note-menu-item" data-action="copy-user-id">
          ${ICONS.copy}
          Copy user ID
        </button>
        ${
          this.options.rawEvent
            ? `
        <button class="note-menu-item" data-action="view-raw-event">
          ${ICONS.code}
          View raw event
        </button>
        `
            : ''
        }
      `;
      document.body.appendChild(menu);
      return menu;
    }

    // Check if this is the current user's note
    const authService = AuthService.getInstance();
    const currentUser = authService.getCurrentUser();
    const isOwnNote = authService.isCurrentUser(this.options.authorPubkey);

    // Check bookmark status (only if addon enabled)
    let bookmarkButtons = '';
    if (isBookmarksUiActive()) {
      const { BookmarkOrchestrator } = await import('../../lists/bookmarks');
      const bookmarkOrch = BookmarkOrchestrator.getInstance();
      const privateBookmarksEnabled = bookmarkOrch.isPrivateBookmarksEnabled();

      let isPublicBookmarked = false;
      let isPrivateBookmarked = false;
      if (currentUser) {
        const status = bookmarkOrch.isBookmarked(
          this.options.eventId,
          currentUser.pubkey
        );
        isPublicBookmarked = status.public;
        isPrivateBookmarked = status.private;
      }

      bookmarkButtons = privateBookmarksEnabled
        ? `
        <button class="note-menu-item" data-action="bookmark-public">
          ${ICONS.bookmark}
          ${isPublicBookmarked ? _('Remove Public Bookmark') : _('Public Bookmark')}
        </button>
        <button class="note-menu-item" data-action="bookmark-private">
          ${ICONS.bookmark}
          ${isPrivateBookmarked ? _('Remove Private Bookmark') : _('Private Bookmark')}
        </button>
      `
        : `
        <button class="note-menu-item" data-action="bookmark-public">
          ${ICONS.bookmark}
          ${isPublicBookmarked ? _('Remove Bookmark') : _('Bookmark')}
        </button>
      `;
    }

    // Pinned-post state (own notes only): read the user's pin list so the
    // label flips between "Pin to profile" and "Unpin from profile".
    let pinButton = '';
    if (isOwnNote && this.options.eventId) {
      const { fetchPinnedNoteId } = await import('../../lists/pins');
      const currentUserPubkey = currentUser?.pubkey;
      if (currentUserPubkey) {
        const pinnedId = await fetchPinnedNoteId(currentUserPubkey);
        const isPinned = pinnedId === this.options.eventId;
        pinButton = `
        <button class="note-menu-item" data-action="${isPinned ? 'unpin-note' : 'pin-note'}">
          ${ICONS.pin}
          ${isPinned ? _('Unpin from profile') : _('Pin to profile')}
        </button>
      `;
      }
    }

    // Check if thread is muted
    const muteOrch = MuteOrchestrator.getInstance();
    const isThreadMuted = await muteOrch.isEventMuted(this.options.eventId);
    const privateMutesEnabled = muteOrch.isPrivateMutesEnabled();

    // Check if subscribed to article notifications for this user
    const articlesApi =
      ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
    const isSubscribedToArticles =
      articlesApi?.isSubscribedToArticleNotifications(
        this.options.authorPubkey
      ) ?? false;

    // Build mute user buttons based on private mutes setting
    const muteUserButtons = privateMutesEnabled
      ? `
      <button class="note-menu-item note-menu-item--danger" data-action="mute-user-privately">
        ${ICONS.mute}
        ${_('Mute user privately')}
      </button>
      <button class="note-menu-item note-menu-item--danger" data-action="mute-user-publicly">
        ${ICONS.mute}
        ${_('Mute user publicly')}
      </button>
    `
      : `
      <button class="note-menu-item note-menu-item--danger" data-action="mute-user-publicly">
        ${ICONS.mute}
        ${_('Mute user')}
      </button>
    `;

    menu.innerHTML = `
      <button class="note-menu-item" data-action="copy-event-id">
        ${ICONS.copy}
        ${_('Copy event ID')}
      </button>

      <button class="note-menu-item" data-action="copy-user-id">
        ${ICONS.copy}
        ${_('Copy user ID')}
      </button>

      ${bookmarkButtons}

      ${pinButton}

      ${
        !isOwnNote && isTribesUiActive()
          ? `
        <button class="note-menu-item" data-action="add-author-to-tribe">
          ${ICONS.tribe}
          ${_('Add author to Tribe')}
        </button>
      `
          : ''
      }

      <button class="note-menu-item" data-action="view-raw-event">
        ${ICONS.code}
        ${_('View raw event')}
      </button>

      <div class="note-menu-divider"></div>

      <button class="note-menu-item" data-action="share-note">
        ${ICONS.share}
        ${this.options.rawEvent?.kind === 30023 ? _('Share article') : _('Share Note')}
      </button>

      <div class="note-menu-divider"></div>

      ${
        isOwnNote
          ? `
        <button class="note-menu-item note-menu-item--danger" data-action="delete-note">
          ${ICONS.trash}
          ${_('Delete note')}
        </button>
        <div class="note-menu-divider"></div>
      `
          : ''
      }

      <button class="note-menu-item note-menu-item--danger" data-action="report">
        ${ICONS.report}
        ${_('Report')}
      </button>

      ${muteUserButtons}

      <div class="note-menu-divider"></div>

      <button class="note-menu-item note-menu-item--warning" data-action="toggle-mute-thread">
        ${ICONS.muteThread}
        ${isThreadMuted ? _('Unmute thread') : _('Mute thread')}
      </button>

      <div class="note-menu-divider"></div>

      <button class="note-menu-item" data-action="toggle-article-notifications">
        ${ICONS.notification}
        ${isSubscribedToArticles ? _('Stop article notifications') : _('Notify on new articles')}
      </button>
    `;

    // Append menu to body for proper positioning
    document.body.appendChild(menu);

    return menu;
  }

  /**
   * Setup event listeners
   */
  private setupEventListeners(): void {
    // Toggle menu on trigger click
    this.triggerElement.addEventListener('click', async e => {
      e.stopPropagation();
      await this.toggleMenu();
    });

    // Menu item clicks are handled in openMenu() after menu rebuild
  }

  /**
   * Toggle menu visibility
   */
  private async toggleMenu(): Promise<void> {
    if (this.isOpen) {
      this.closeMenu();
    } else {
      await this.openMenu();
    }
  }

  /**
   * Open menu
   */
  private async openMenu(): Promise<void> {
    // Close any other open menus
    document.querySelectorAll('.note-menu-dropdown').forEach(menu => {
      if (menu !== this.menuElement) {
        (menu as HTMLElement).style.display = 'none';
      }
    });

    // Rebuild menu to get fresh bookmark status
    const oldMenu = this.menuElement;
    this.menuElement = await this.createMenu();

    // Replace old menu in DOM if it exists
    if (oldMenu.parentNode) {
      oldMenu.parentNode.replaceChild(this.menuElement, oldMenu);
    } else {
      document.body.appendChild(this.menuElement);
    }

    // Re-setup menu click listener for new menu element
    this.menuElement.addEventListener('click', e => {
      e.stopPropagation();
      const target = e.target as HTMLElement;
      const menuItem = target.closest('.note-menu-item') as HTMLElement;

      if (menuItem) {
        const action = menuItem.dataset.action;
        if (action) {
          this.handleAction(action);
          this.closeMenu();
        }
      }
    });

    this.menuElement.style.display = 'block';
    this.isOpen = true;

    // Position menu relative to trigger
    this.positionMenu();

    // Add outside click listener (capture — see the handler comment).
    setTimeout(() => {
      document.addEventListener('click', this.outsideClickHandler, true);
    }, 0);
  }

  /**
   * Close menu
   */
  private closeMenu(): void {
    this.menuElement.style.display = 'none';
    this.isOpen = false;

    // Remove outside click listener (capture — see the handler comment).
    document.removeEventListener('click', this.outsideClickHandler, true);
  }

  /**
   * Position menu near trigger — collision-aware like every other
   * dropdown (helpers/dropdownPositioning): prefer dropping down, flip
   * up ONLY when the space below clips AND the space above is actually
   * larger, otherwise clamp inside the clip rect (a tall menu near the
   * viewport top must never paint above the top edge). The boundary is
   * the same clip rect the nn-dropdowns use.
   */
  private positionMenu(): void {
    const triggerRect = this.triggerElement.getBoundingClientRect();
    const menuRect = this.menuElement.getBoundingClientRect();
    const clip = getMenuClipRect(this.menuElement);
    const MARGIN = 8;

    // Default: position below and to the right of trigger
    let top = triggerRect.bottom + 4;
    let left = triggerRect.right - menuRect.width;

    if (top + menuRect.height > clip.bottom) {
      const aboveTop = triggerRect.top - menuRect.height - 4;
      const aboveFree = triggerRect.top - clip.top;
      const belowFree = clip.bottom - triggerRect.bottom;
      if (aboveFree > belowFree) {
        // Roomier above: flip up, but never past the top edge.
        top = Math.max(aboveTop, clip.top + MARGIN);
      } else {
        // Stay below, clamped to the bottom edge.
        top = Math.min(top, clip.bottom - menuRect.height - MARGIN);
      }
    }

    // If menu would overflow viewport left, align to left of trigger
    if (left < clip.left) {
      left = Math.max(triggerRect.left, clip.left);
    }
    if (left + menuRect.width > clip.right) {
      left = clip.right - menuRect.width;
    }

    this.menuElement.style.position = 'fixed';
    this.menuElement.style.top = `${top}px`;
    this.menuElement.style.left = `${left}px`;
    this.menuElement.style.zIndex = '1000';
  }

  /**
   * Handle menu actions
   */
  private handleAction(action: string): void {
    switch (action) {
      case 'copy-event-id':
        void this.copyEventId();
        break;
      case 'copy-user-id':
        void this.copyUserId();
        break;
      case 'bookmark-public':
        void this.toggleBookmark(false);
        break;
      case 'bookmark-private':
        void this.toggleBookmark(true);
        break;
      case 'add-author-to-tribe':
        void this.addAuthorToTribe();
        break;
      case 'view-raw-event':
        this.viewRawEvent();
        break;
      case 'share-note':
        this.shareNote();
        break;
      case 'delete-note':
        this.deleteNote();
        break;
      case 'pin-note':
        void this.togglePin(true);
        break;
      case 'unpin-note':
        void this.togglePin(false);
        break;
      case 'report':
        this.reportNote();
        break;
      case 'mute-user-privately':
        void this.muteUser(true);
        break;
      case 'mute-user-publicly':
        void this.muteUser(false);
        break;
      case 'toggle-mute-thread':
        void this.toggleMuteThread();
        break;
      case 'toggle-article-notifications':
        this.toggleArticleNotifications();
        break;
      default:
        console.debug(`Unknown action: ${action}`);
    }
  }

  /**
   * Copy event ID to clipboard (nevent format, with relay hints)
   */
  private async copyEventId(): Promise<void> {
    const clipboardService = ClipboardActionsService.getInstance();
    await clipboardService.copyEventId(
      this.options.eventId,
      this.options.authorPubkey,
      this.resolveRelayHints()
    );
  }

  /**
   * Relay hints to embed in copied nevents: relays the event was actually
   * seen on this session (NostrTransport tracking via the timeline module),
   * padded with the user's write relays. Capped so the nevent stays short.
   */
  private resolveRelayHints(): string[] {
    const timelineApi =
      ModuleLoader.getInstance().getApi<TimelineModuleApi>('timeline');
    const seenOn = timelineApi?.getEventRelays(this.options.eventId) ?? [];
    return capRelayHints(seenOn, RelayConfig.getInstance().getWriteRelays());
  }

  /**
   * Copy user ID (npub) to clipboard
   */
  private async copyUserId(): Promise<void> {
    const clipboardService = ClipboardActionsService.getInstance();
    await clipboardService.copyUserPubkey(this.options.authorPubkey);
  }

  /**
   * Share link in a modal with copy-to-clipboard.
   * Articles (kind 30023) link via /article/<naddr> so the URL opens the
   * ArticleView deep link; everything else via /note/<nevent>.
   * Both always target the canonical production origin (noornote.app) —
   * window.location.origin would produce file:/// or localhost links.
   */
  private shareNote(): void {
    const rawEvent = this.options.rawEvent;

    let shareUrl: string;
    if (rawEvent && rawEvent.kind === 30023) {
      const naddr = encodeNaddr({
        kind: rawEvent.kind,
        pubkey: rawEvent.pubkey,
        identifier: getTag(rawEvent.tags, 'd'),
        relays: this.resolveRelayHints(),
      });
      shareUrl = canonicalShareUrl(`/article/${naddr}`);
    } else {
      const nevent = encodeNevent(
        this.options.eventId,
        this.resolveRelayHints(),
        this.options.authorPubkey || undefined
      );
      shareUrl = canonicalShareUrl(`/note/${nevent}`);
    }

    const modalService = ModalService.getInstance();
    modalService.show({
      title: rawEvent?.kind === 30023 ? _('Share article') : _('Share Note'),
      content: `
        <div class="share-link-modal">
          <div class="share-link-modal__row">
            <input
              class="input share-link-modal__input"
              type="text"
              readonly
              data-share-url-input
            />
            <button
              type="button"
              class="btn-v2 btn-v2--circle btn-v2--light share-link-modal__copy"
              data-share-copy
              aria-label="${_('Copy link')}"
            >
              <svg class="share-link-modal__copy-icon" width="16" height="16"><use href="#icon-copy"/></svg>
              <svg class="share-link-modal__copy-check" width="16" height="16"><use href="#icon-checkmark"/></svg>
            </button>
          </div>
          <div class="l-row--right">
            <button class="btn-v2 btn-v2--outline" data-share-close>${_('Close')}</button>
          </div>
        </div>
      `,
      width: '480px',
      closeOnOverlay: true,
      closeOnEsc: true,
    });

    // Wait for the modal DOM to be mounted, then wire it up
    setTimeout(() => {
      const urlInput = document.querySelector<HTMLInputElement>(
        '[data-share-url-input]'
      );
      const copyBtn =
        document.querySelector<HTMLButtonElement>('[data-share-copy]');
      const closeBtn =
        document.querySelector<HTMLButtonElement>('[data-share-close]');

      // Set via property (not attribute) so raw nevent/naddr needs no escaping
      if (urlInput) urlInput.value = shareUrl;

      copyBtn?.addEventListener('click', async () => {
        const copied = await ClipboardActionsService.getInstance().copyText(
          shareUrl,
          _('Link')
        );
        if (copied) copyBtn.setAttribute('data-share-copied', '');
      });

      closeBtn?.addEventListener('click', () => modalService.hide());
    }, 0);
  }

  /**
   * View raw event JSON
   */
  private viewRawEvent(): void {
    if (!this.options.rawEvent) {
      console.debug('Raw event not available');
      ToastService.show(_('Raw event data not available'), 'error');
      return;
    }

    const rawEventModal = RawEventModal.getInstance();
    rawEventModal.show(this.options.rawEvent);
  }

  /**
   * Delete note (NIP-09)
   */
  private deleteNote(): void {
    const deleteModal = DeleteNoteModal.getInstance();
    deleteModal.show({
      eventId: this.options.eventId,
    });
  }

  /**
   * Pin / unpin this own note to the top of the profile view (kind 10001).
   * A new pin replaces the previous one (replaceable event); unpin publishes
   * an empty pin list. PV re-renders the pinned slot via `pin:updated`.
   */
  private async togglePin(pin: boolean): Promise<void> {
    if (!AuthGuard.requireAuth('pin note')) {
      return;
    }

    try {
      const { pinNote, unpinNote } = await import('../../lists/pins');
      if (pin) {
        await pinNote(this.options.eventId);
        ToastService.show(_('Note pinned to profile'), 'success');
      } else {
        await unpinNote();
        ToastService.show(_('Note unpinned from profile'), 'success');
      }
    } catch (error) {
      console.error('Failed to toggle pin:', error);
      ToastService.show(_('Failed to update pin'), 'error');
    }
  }

  /**
   * Report note (NIP-56)
   */
  private reportNote(): void {
    const reportModal = ReportModal.getInstance();
    reportModal.show({
      reportedPubkey: this.options.authorPubkey,
      reportedEventId: this.options.eventId,
    });
  }

  /**
   * Mute user (NIP-51 mute list)
   * @param isPrivate - true for encrypted mute list, false for public
   */
  private async muteUser(isPrivate: boolean): Promise<void> {
    if (!AuthGuard.requireAuth('mute user')) {
      return;
    }

    const muteOrch = MuteOrchestrator.getInstance();

    try {
      await muteOrch.muteUser(this.options.authorPubkey, isPrivate);
      ToastService.show(
        isPrivate ? _('User muted privately') : _('User muted publicly'),
        'success'
      );

      // Refresh muted users in orchestrators
      const loader = ModuleLoader.getInstance();
      const timelineApi = loader.getApi<TimelineModuleApi>('timeline');
      const notifApi = loader.getApi<NotificationsModuleApi>('notifications');
      await Promise.all([
        timelineApi?.refreshMutedUsers() ?? Promise.resolve(),
        notifApi?.refreshMutedUsers() ?? Promise.resolve(),
      ]);

      TypedEventBus.getInstance().emit('mute:updated');
    } catch (error) {
      console.error(
        `Failed to mute user ${isPrivate ? 'privately' : 'publicly'}:`,
        error
      );
      ToastService.show(_('Failed to mute user'), 'error');
    }
  }

  /**
   * Toggle thread mute state (mute/unmute)
   * Uses public mute list (NIP-51 Kind 10000 with "e" tag)
   */
  private async toggleMuteThread(): Promise<void> {
    if (!AuthGuard.requireAuth('mute thread')) {
      return;
    }

    const muteOrch = MuteOrchestrator.getInstance();
    const eventBus = TypedEventBus.getInstance();

    try {
      const isCurrentlyMuted = await muteOrch.isEventMuted(
        this.options.eventId
      );

      if (isCurrentlyMuted) {
        await muteOrch.unmuteThread(this.options.eventId);
        ToastService.show(_('Thread unmuted'), 'success');
      } else {
        await muteOrch.muteThread(this.options.eventId, false); // false = public
        ToastService.show(_('Thread muted'), 'success');
      }

      // Notify UI to refresh
      eventBus.emit('mute:thread:updated', { eventId: this.options.eventId });
      eventBus.emit('mute:updated');
    } catch (error) {
      console.error('Failed to toggle thread mute:', error);
      ToastService.show(_('Failed to update thread mute'), 'error');
    }
  }

  /**
   * Toggle article notification subscription for the note's author
   */
  private toggleArticleNotifications(): void {
    if (!AuthGuard.requireAuth('subscribe to article notifications')) {
      return;
    }

    const articlesApi =
      ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
    const isNowSubscribed =
      articlesApi?.toggleArticleNotifications(this.options.authorPubkey) ??
      false;

    if (isNowSubscribed) {
      ToastService.show(
        _('You will be notified about new articles'),
        'success'
      );
    } else {
      ToastService.show(_('Article notifications disabled'), 'success');
    }
  }

  /**
   * Toggle bookmark (add/remove)
   */
  private async toggleBookmark(isPrivate: boolean): Promise<void> {
    // AuthGuard check
    if (!AuthGuard.requireAuth('bookmark note')) {
      return;
    }

    const authService = AuthService.getInstance();
    const currentUser = authService.getCurrentUser();
    if (!currentUser) return;

    const { BookmarkOrchestrator } = await import('../../lists/bookmarks');
    const bookmarkOrch = BookmarkOrchestrator.getInstance();

    try {
      // For Reposts (Kind 6/16), bookmark the reposted note, not the repost
      // itself. The e-tag carries the inner event id. This works for all
      // kinds — the bookmark is uniformly a hex event id (type='e'), keeping
      // the list's sync semantics intact (sets are compared by event-id, see
      // docs/features/lists.md). Display resolution for replaceable kinds
      // whose hex id has aged out of relays is handled by the BookmarkCard's
      // async load + SNV's reverse-lookup, not by storing a different id
      // scheme here.
      let eventIdToBookmark = this.options.eventId;
      if (
        this.options.rawEvent &&
        (this.options.rawEvent.kind === 6 || this.options.rawEvent.kind === 16)
      ) {
        const eTag = this.options.rawEvent.tags.find(tag => tag[0] === 'e');
        if (eTag && eTag[1]) {
          eventIdToBookmark = eTag[1];
        }
      }

      // Check current bookmark status
      const status = bookmarkOrch.isBookmarked(
        eventIdToBookmark,
        currentUser.pubkey
      );
      const isCurrentlyBookmarked = isPrivate ? status.private : status.public;

      if (isCurrentlyBookmarked) {
        // Remove bookmark
        await bookmarkOrch.removeBookmark(eventIdToBookmark, isPrivate);
        ToastService.show(
          isPrivate
            ? _('Removed from private bookmarks')
            : _('Removed from bookmarks'),
          'success'
        );
      } else {
        // Add bookmark
        await bookmarkOrch.addBookmark(eventIdToBookmark, isPrivate);
        ToastService.show(
          isPrivate ? _('Added to private bookmarks') : _('Added to bookmarks'),
          'success'
        );
      }

      // Notify bookmarks list to refresh
      const eventBus = TypedEventBus.getInstance();
      eventBus.emit('bookmark:updated');
    } catch (error) {
      console.error('Failed to toggle bookmark:', error);
      ToastService.show(_('Failed to update bookmark'), 'error');
    }
  }

  /**
   * Add author to tribe
   */
  private async addAuthorToTribe(): Promise<void> {
    // AuthGuard check
    if (!AuthGuard.requireAuth('add to tribe')) {
      return;
    }

    const tribes = await import('../../lists/tribes');
    const tribeFolders = tribes.getFolders();

    if (tribeFolders.length === 0) {
      ToastService.show(_('No tribes found. Create a tribe first.'), 'info');
      return;
    }

    // Build tribe selection list HTML
    const tribeListHtml = tribeFolders
      .map(
        folder =>
          `<button class="btn-v2 btn-v2--filled" data-tribe-id="${folder.id}" style="margin: 0.5rem 0; width: 100%;">${folder.name}</button>`
      )
      .join('');

    const modalService = ModalService.getInstance();
    modalService.show({
      title: _('Add author to Tribe'),
      content: `
        <div style="padding: 1rem 0;">
          <p style="margin-bottom: 1rem;">${_('Select a tribe to add this author to:')}</p>
          <div class="tribe-selection-list">
            ${tribeListHtml}
          </div>
          <div class="l-row--right">
            <button class="btn-v2 btn-v2--outline" data-action="cancel">${_('Cancel')}</button>
          </div>
        </div>
      `,
      width: '400px',
      closeOnOverlay: true,
      closeOnEsc: true,
    });

    // Wait for modal to be in DOM
    setTimeout(() => {
      const tribeButtons = document.querySelectorAll('[data-tribe-id]');
      tribeButtons.forEach(button => {
        button.addEventListener('click', async () => {
          const tribeId = (button as HTMLElement).dataset.tribeId;
          if (tribeId) {
            await this.performAddAuthorToTribe(tribeId);
            modalService.hide();
          }
        });
      });
      document
        .querySelector('[data-modal-root] [data-action="cancel"]')
        ?.addEventListener('click', () => modalService.hide());
    }, 0);
  }

  /**
   * Perform add author to tribe action
   */
  private async performAddAuthorToTribe(tribeFolderId: string): Promise<void> {
    try {
      const tribes = await import('../../lists/tribes');
      // Get tribe folder to get the name (for NIP-51 category)
      const folder = tribes.getFolder(tribeFolderId);
      const tribeName = folder?.name || '';

      // Add member to tribe as public (private tribes not supported via NoteMenu)
      // Note: addMember already emits 'tribe:updated', no need to emit again
      tribes.addMember(
        this.options.authorPubkey,
        false,
        tribeName,
        tribeFolderId
      );

      ToastService.show(_('Author added to %s', tribeName), 'success');
    } catch (error) {
      console.error('Failed to add author to tribe:', error);
      ToastService.show(_('Failed to add author to tribe'), 'error');
    }
  }

  /**
   * Get trigger element (to mount in parent)
   */
  public getTrigger(): HTMLElement {
    return this.triggerElement;
  }

  /**
   * Destroy component and cleanup
   */
  public destroy(): void {
    this.closeMenu();
    document.removeEventListener('click', this.outsideClickHandler, true);
    this.triggerElement.remove();
    this.menuElement.remove();
  }
}
