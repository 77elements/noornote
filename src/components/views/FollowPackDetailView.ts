/**
 * FollowPackDetailView - Standalone view for a Follow Pack (kind 39089)
 * Loaded via /follow-pack/:naddr route.
 * Shows pack details, member list, ISL, and replies.
 */

import { View } from './View';
import { _ } from '../../i18n';
import { Router } from '../../services/Router';
import { AuthService } from '../../services/AuthService';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { UserProfileService } from '../../services/UserProfileService';
import { SystemLogger } from '../../services/SystemLogger';
import { InteractionStatusLine } from '../ui/InteractionStatusLine';
import { RepliesRenderer } from '../replies/RepliesRenderer';
import { NoteHeader } from '../ui/NoteHeader';
import { hexToNpub } from '../../helpers/nip19';
import { delegateToFocusUi } from '../../helpers/focusUiNavigation';
import {
  parseFollowPackEvent,
  type FollowPack,
} from '../../helpers/parseFollowPack';
import { renderFollowPackMembers } from '../follow-packs/renderFollowPackMembers';
import { getAddressableIdentifier } from '../../helpers/getAddressableIdentifier';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import {
  renderUserMention,
  setupUserMentionHandlers,
} from '../../helpers/UserMentionHelper';
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { FollowItem } from '../../lists/follows';

export class FollowPackDetailView extends View {
  private container: HTMLElement;
  private naddrRef: string;
  private router: Router;
  private systemLogger: SystemLogger;

  constructor(naddrRef: string) {
    super();
    this.naddrRef = naddrRef;
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--follow-pack';
    this.router = Router.getInstance();
    this.systemLogger = SystemLogger.getInstance();

    void this.render();
  }

  private async render(): Promise<void> {
    this.container.innerHTML = `
        <div class="back-padder focus-flow-root">
        <div class="article-view-loading">
          <div class="loading-spinner"></div>
          <p>${_('Loading follow pack...')}</p>
        </div>
    
        </div>
    `;

    try {
      const event = await this.fetchEvent();
      if (!event) {
        this.container.innerHTML = `<div class="article-view-error"><p>${_('Follow pack not found')}</p></div>`;
        return;
      }

      void this.renderPack(event);
    } catch (error) {
      this.systemLogger.error(
        'FollowPackDetailView',
        `Failed to load: ${String(error)}`
      );
      this.container.innerHTML = `<div class="article-view-error"><p>${_('Failed to load follow pack')}</p></div>`;
    }
  }

  private async fetchEvent(): Promise<NostrEvent | null> {
    // Route through the articles module's generic addressable-event fetch
    // (naddr hints → read relays → author outbound relays). Kind 39089 is
    // fetched exactly like articles/listings — no special relay handling.
    const articlesApi =
      ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
    return articlesApi?.fetchAddressableEvent(this.naddrRef) ?? null;
  }

  private async renderPack(event: NostrEvent): Promise<void> {
    const pack = parseFollowPackEvent(event);
    const currentUser = AuthService.getInstance().getCurrentUser();
    const isOwner = AuthService.getInstance().isCurrentUser(pack.authorPubkey);
    const isLoggedIn = currentUser !== null;

    const coverHtml = pack.coverImage
      ? `<img src="${escapeHtmlAttr(pack.coverImage)}" alt="" class="follow-packs__detail-cover" loading="lazy" />`
      : '';

    this.container.innerHTML = `
      <div class="follow-packs">
        <div class="follow-packs__detail-header">
          ${coverHtml}
          <div class="follow-packs__detail-info">
            <div class="l-row--split">
              <h2 class="follow-packs__detail-title">${escapeHtml(pack.title)}</h2>
            </div>
            ${pack.description ? `<p class="follow-packs__detail-desc">${escapeHtml(pack.description)}</p>` : ''}
            <div class="follow-packs__detail-meta">
              <span class="follow-packs__detail-author-label">by </span>
              <span class="follow-packs__detail-author-mention"></span>
              ${
                isLoggedIn
                  ? `<button class="follow-packs__dm-btn btn-v2 btn-v2--circle btn-v2--light" title="${_('Send DM')}">
                <svg width="16" height="16"><use href="#icon-email"/></svg>
              </button>`
                  : ''
              }
              <span>${pack.userPubkeys.length} people</span>
            </div>
            <div class="follow-packs__detail-actions l-row--right">
              ${isLoggedIn ? `<button class="btn-v2 btn-v2--filled follow-packs__btn-follow-all">${_('Follow All')}</button>` : ''}
            </div>
          </div>
        </div>
        <div class="follow-packs__detail-author-header"></div>
        <div class="follow-packs__detail-isl"></div>
        <div class="follow-packs__members">
          <div class="follow-packs__members-loading pulsate">${_('Loading members...')}</div>
        </div>
        <div class="follow-packs__detail-replies"></div>
      </div>
    `;

    // Author header (NoteHeader with timestamp, menu)
    const authorHeaderMount = this.container.querySelector(
      '.follow-packs__detail-author-header'
    );
    if (authorHeaderMount && event.id) {
      const noteHeader = new NoteHeader({
        pubkey: event.pubkey,
        eventId: event.id,
        timestamp: event.created_at,
        rawEvent: event,
        showVerification: true,
        showTimestamp: true,
        showMenu: true,
      });
      authorHeaderMount.appendChild(noteHeader.getElement());
    }

    // Author mention in detail info
    const authorMentionContainer = this.container.querySelector(
      '.follow-packs__detail-author-mention'
    ) as HTMLElement;
    if (authorMentionContainer) {
      const profileService = UserProfileService.getInstance();
      const profiles = await profileService.getUserProfiles([
        pack.authorPubkey,
      ]);
      const profile = profiles.get(pack.authorPubkey);
      const username = profile?.display_name || profile?.name || 'Unknown';
      const avatarUrl = profile?.picture || '';
      authorMentionContainer.innerHTML = renderUserMention(pack.authorPubkey, {
        username,
        avatarUrl,
      });
      setupUserMentionHandlers(authorMentionContainer);
    }

    // ISL
    const islMount = this.container.querySelector('.follow-packs__detail-isl');
    if (islMount && event.id) {
      const addressableId = getAddressableIdentifier(event);
      const noteId = addressableId || event.id;

      const isl = new InteractionStatusLine({
        noteId,
        authorPubkey: event.pubkey,
        originalEvent: event,
        fetchStats: true,
        isLoggedIn,
        articleEventId: event.id,
      });
      islMount.appendChild(isl.getElement());
    }

    // Replies
    const repliesContainer = this.container.querySelector(
      '.follow-packs__detail-replies'
    ) as HTMLElement;
    if (repliesContainer && event.id) {
      const addressableId = getAddressableIdentifier(event);
      const noteId = addressableId || event.id;
      const repliesRenderer = new RepliesRenderer({
        container: repliesContainer,
        noteId,
        noteAuthor: event.pubkey,
      });
      void repliesRenderer.loadAndRender();
    }

    // Addon-dependent buttons (See Notes, Edit List) — only if Follow Packs addon is enabled
    const actionsContainer = this.container.querySelector(
      '.follow-packs__detail-actions'
    );
    if (actionsContainer && isLoggedIn) {
      const { isFollowPacksEnabled } = await import(
        '../../addons/follow-packs/index'
      );
      if (isFollowPacksEnabled()) {
        const seeNotesBtn = document.createElement('button');
        seeNotesBtn.className =
          'btn-v2 btn-v2--outline follow-packs__btn-see-notes';
        seeNotesBtn.textContent = _('See Notes');
        actionsContainer.appendChild(seeNotesBtn);

        if (isOwner) {
          const editBtn = document.createElement('button');
          editBtn.className = 'btn-v2 btn-v2--outline follow-packs__btn-edit';
          editBtn.textContent = _('Edit List');
          actionsContainer.appendChild(editBtn);
        }
      }
    }

    // Action buttons
    this.setupActions(pack);

    // Load members
    await this.loadMembers(pack);
  }

  private setupActions(pack: FollowPack): void {
    // Follow All
    this.container
      .querySelector('.follow-packs__btn-follow-all')
      ?.addEventListener('click', async () => {
        const { getFollowItems, setFollowItems } = await import(
          '../../lists/follows'
        );
        const currentFollows = getFollowItems();
        const followedPubkeys = new Set(currentFollows.map(f => f.pubkey));
        const newFollows = pack.userPubkeys.filter(
          pk => !followedPubkeys.has(pk)
        );

        if (newFollows.length === 0) {
          const { ToastService } = await import('../../services/ToastService');
          ToastService.show(_('Already following all members'), 'success');
          return;
        }

        const newItems: FollowItem[] = newFollows.map(pubkey => ({
          id: pubkey,
          pubkey,
        }));
        setFollowItems([...currentFollows, ...newItems]);

        const { ToastService } = await import('../../services/ToastService');
        ToastService.show(
          _('Following %s new people', newFollows.length),
          'success'
        );
      });

    // DM button → navigate to DM conversation with pack author
    this.container
      .querySelector('.follow-packs__dm-btn')
      ?.addEventListener('click', () => {
        const npub = hexToNpub(pack.authorPubkey);
        if (npub) this.router.navigate(`/messages/${npub}`);
      });

    // See Notes — the pack-notes timeline replaces the pack detail in the
    // focused column (the notes variant; /follow-pack/:naddr/notes).
    this.container
      .querySelector('.follow-packs__btn-see-notes')
      ?.addEventListener('click', () => {
        delegateToFocusUi('follow-pack-notes', this.naddrRef);
      });

    // Edit List — the pack composer in edit mode replaces the pack detail
    // in the focused column (the marketplace edit-listing pattern;
    // /follow-pack/:naddr/edit).
    this.container
      .querySelector('.follow-packs__btn-edit')
      ?.addEventListener('click', () => {
        delegateToFocusUi('follow-pack-edit', this.naddrRef);
      });
  }

  private async loadMembers(pack: FollowPack): Promise<void> {
    const memberList = this.container.querySelector(
      '.follow-packs__members'
    ) as HTMLElement | null;
    if (!memberList) return;
    await renderFollowPackMembers(pack, memberList);
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.container.innerHTML = '';
    this.container.remove();
  }
}
