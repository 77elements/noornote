/**
 * NotificationItem Component
 * Single notification card with icon, author info, action text, and preview
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { LazyModuleApi } from '../../core/LazyModuleApi';
import { _, tp } from '../../i18n';
import type { NotificationType } from '../../services/orchestration/NotificationsOrchestrator';
import { ContentProcessor } from '../../services/ContentProcessor';
import { Router } from '../../services/Router';
import { getViewNavigationController } from '../../services/ViewNavigationController';
import { TypedEventBus } from '../../core/TypedEventBus';
import { hexToNpub } from '../../helpers/nip19';
import { formatGroupChatContent } from '../../helpers/formatGroupChatContent';
import { InteractionStatusLine } from '../ui/InteractionStatusLine';
import { ZapsList } from '../ui/ZapsList';
import { AuthService } from '../../services/AuthService';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { ReactionsModuleApi } from '../../modules/reactions/contracts';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import type { NotificationsModuleApi } from '../../modules/notifications/contracts';
import type { ProfileModuleApi } from '../../modules/profile/contracts';
import { UserIdentity } from '../shared/UserIdentity';
import { resolveQuotedContent } from '../../helpers/resolveQuotedContent';
import { extractOriginalNoteId } from '../../helpers/extractOriginalNoteId';
import { getRepostsOriginalEvent } from '../../helpers/getRepostsOriginalEvent';
import { npubToUsername } from '../../helpers/npubToUsername';
import { formatTimestamp } from '../../helpers/formatTimestamp';
import { resolveReactionEmoji } from '../../helpers/formatCustomEmojis';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import {
  getZapAmountSats,
  extractZapMessage,
  formatNumberWithCommas,
  buildZapOnZapPreview,
} from '../../helpers/zapUtils';

export interface NotificationItemOptions {
  event: NostrEvent;
  type: NotificationType;
  timestamp: number;
  /** Sus Spam tab: renders the "Not spam" footer (author-whitelisting). */
  isSusSpam?: boolean;
  /** Called when the user clicks "Not spam" (sus tab only). */
  onNotSpam?: () => void;
  /** Called when the user clicks "Mark as spam" (main-list replies). */
  onMarkSpam?: () => void;
  meta?: {
    hashtag?: string;
    count?: number;
    groupName?: string;
    isOwn?: boolean;
    /** True when the group window contained a p tag on the user or a reply to their post. */
    isMention?: boolean;
    /** How many mention/reply events the window contained. */
    mentionCount?: number;
    groupRelay?: string;
    communityUrl?: string;
    /** Feedback Board — what happened ('ticket' | 'comment' | 'status' | 'archive'). */
    fbKind?: string;
    /** Feedback Board — ticket title. */
    fbTitle?: string;
    /** Feedback Board — comment text head (comments only). */
    fbSnippet?: string;
    /** Feedback Board — new status (status changes only). */
    fbStatus?: string;
  };
}

export class NotificationItem {
  private element: HTMLElement;
  private authService: AuthService;
  private reactionsApi = new LazyModuleApi<ReactionsModuleApi>('reactions');
  private _notificationsApi?: NotificationsModuleApi | null;
  private get notificationsApi(): NotificationsModuleApi | null {
    return (this._notificationsApi ??=
      ModuleLoader.getInstance().getApi<NotificationsModuleApi>(
        'notifications'
      ));
  }
  private _profileApi?: ProfileModuleApi | null;
  private get profileApi(): ProfileModuleApi | null {
    return (this._profileApi ??=
      ModuleLoader.getInstance().getApi<ProfileModuleApi>('profile'));
  }
  private options: NotificationItemOptions;
  private userIdentity: UserIdentity | null = null;
  private isl: InteractionStatusLine | null = null;
  private zapsList: ZapsList | null = null;

  constructor(options: NotificationItemOptions) {
    this.authService = AuthService.getInstance();
    this.options = options;
    this.element = this.createElement();
    // UserIdentity is created in createElement() - no need for loadProfile()
    this.attachISL();
    void this.loadZapsList();
    void this.loadResolvedPreview();
    if (this.options.type === 'reaction-reply') void this.appendReactionEmoji();
  }

  /**
   * Create the notification item element
   */
  private createElement(): HTMLElement {
    const item = document.createElement('div');
    item.className = 'ui-list__item ui-list__item--clickable notification-item';
    item.dataset.type = this.options.type; // For CSS styling
    item.addEventListener('click', e => this.handleClick(e));

    const icon = this.getIcon(this.options.type);
    const actionText = this.getActionText(this.options.type);
    const preview = this.getPreviewSync();

    // For replies/mentions/thread-replies, add context line for the replied-to note
    const needsContext =
      this.options.type === 'reply' ||
      this.options.type === 'mention' ||
      this.options.type === 'thread-reply' ||
      this.options.type === 'zap-reply';
    const contextHtml = needsContext
      ? `<div class="thread-context-item"><span class="thread-context-content">${_('Loading...')}</span></div>`
      : '';

    // For badge-award notifications, add Accept/Decline buttons
    const badgeFooterHtml =
      this.options.type === 'badge-award'
        ? `<div class="notification-item__footer">
          <button class="btn-v2 btn-v2--filled" data-action="accept-badge">${_('Accept')}</button>
          <button class="btn-v2 btn-v2--outline" data-action="decline-badge">${_('Decline')}</button>
        </div>`
        : '';

    // For hashtag notifications, add footer with search and unsubscribe links
    const hashtag = this.options.meta?.hashtag;
    const hashtagFooterHtml =
      this.options.type === 'hashtag' && hashtag
        ? `<div class="notification-item__footer">
          <a href="#" class="notification-item__footer-link notification-item__footer-link--search" data-hashtag="${escapeHtmlAttr(hashtag)}">Open notes tagged #${escapeHtml(hashtag)}</a>
          <a href="#" class="notification-item__footer-link notification-item__footer-link--unsubscribe" data-hashtag="${escapeHtmlAttr(hashtag)}">Unsubscribe from #${escapeHtml(hashtag)}</a>
        </div>`
        : '';

    // Sus Spam: "Not spam" — author moves to the whitelist, comments +
    // notifications return to normal (autor-weit).
    const susFooterHtml = this.options.isSusSpam
      ? `<div class="notification-item__footer">
          <button class="btn-v2 btn-v2--outline" data-action="not-spam">${_('Not spam')}</button>
        </div>`
      : '';

    // Main-list replies: "Mark as spam" — author joins the sus registry,
    // the notification re-buckets into the Sus Spam tab (manual spam flag).
    const markSpamFooterHtml =
      !this.options.isSusSpam &&
      this.options.onMarkSpam &&
      this.options.type === 'reply'
        ? `<div class="notification-item__footer">
          <button class="btn-v2 btn-v2--outline" data-action="mark-spam">${_('Mark as spam')}</button>
        </div>`
        : '';

    item.innerHTML = `
      <div class="notification-item__icon">${icon}</div>
      <div class="notification-item__content">
        <div class="notification-item__header">
          <div class="notification-item__user-identity"></div>
          <div class="notification-item__info">
            <span class="notification-item__action">${actionText}</span>
          </div>
          ${formatTimestamp(this.options.timestamp)}
        </div>
        ${contextHtml}
        ${preview ? `<div class="notification-item__preview">${escapeHtml(preview)}</div>` : ''}
        <div class="notification-item__zaps"></div>
        ${badgeFooterHtml}
        ${hashtagFooterHtml}
        ${susFooterHtml}
        ${markSpamFooterHtml}
      </div>
    `;

    // Insert UserIdentity component (anonymized for poll votes + anonymous zaps)
    const identityContainer = item.querySelector(
      '.notification-item__user-identity'
    );
    if (identityContainer) {
      if (
        this.options.type === 'dhikr_round' ||
        this.options.type === 'dhikr_commit' ||
        this.options.type === 'dhikr_complete' ||
        this.options.type === 'nostrord' ||
        this.options.type === 'armada'
      ) {
        // Community dhikr + GroupChats + Armada + Feedback Board notifications
        // are anonymous by design — no author at all.
        // The action text is self-contained ("Someone posted to …"), so drop the identity slot.
        identityContainer.remove();
      } else if (this.options.type === 'poll_vote') {
        // NIP-88 votes: don't expose the voter — show neutral "Someone" instead.
        identityContainer.innerHTML = `<span class="notification-item__anonymous">${_('Someone')}</span>`;
      } else if (this.isAnonymousZap()) {
        // Anonymous zap: the embedded pubkey is an ephemeral throwaway, so we
        // don't render it. Lock icon + "Someone" makes the secret nature
        // obvious; the actual npub is only available via diagnostic logs.
        identityContainer.innerHTML =
          `<span class="notification-item__anonymous">` +
          '<svg width="14" height="14" aria-hidden="true"><use href="#icon-lock"></use></svg>' +
          `${_('Someone')}</span>`;
      } else {
        const authorPubkey = this.getAuthorPubkey();
        this.userIdentity = new UserIdentity({
          pubkey: authorPubkey,
          size: 'small',
          showAvatar: true,
          showUsername: true,
          enableHoverCard: true, // UserIdentity now handles hover card automatically
        });
        identityContainer.appendChild(this.userIdentity.getElement());
      }
    }

    // Setup badge accept/decline handlers
    this.setupBadgeActions(item);

    // Setup sus footer handler
    this.setupSusFooter(item);

    // Setup "Mark as spam" footer handler
    this.setupMarkSpamFooter(item);

    // Async-upgrade badge-award notification text with the badge name
    if (this.options.type === 'badge-award') {
      this.upgradeBadgeActionText(item);
    }

    // Setup hashtag footer link handlers
    this.setupHashtagFooterLinks(item);

    return item;
  }

  /**
   * Setup click handlers for hashtag footer links
   */
  private setupBadgeActions(item: HTMLElement): void {
    const acceptBtn = item.querySelector('[data-action="accept-badge"]');
    const declineBtn = item.querySelector('[data-action="decline-badge"]');
    if (!acceptBtn && !declineBtn) return;

    acceptBtn?.addEventListener('click', async e => {
      e.stopPropagation();
      const { BadgeService } = await import('../../addons/badges/BadgeService');
      const service = BadgeService.getInstance();
      const event = this.options.event;
      const aTag = event.tags.find((t: string[]) => t[0] === 'a')?.[1];
      if (!aTag || !event.id) return;
      const success = await service.acceptBadge(aTag, event.id);
      if (success) {
        const footer = (e.target as HTMLElement).closest(
          '.notification-item__footer'
        );
        if (footer)
          footer.innerHTML = `<span style="color: var(--color-6)">${_('Accepted')}</span>`;
      }
    });

    declineBtn?.addEventListener('click', e => {
      e.stopPropagation();
      const footer = (e.target as HTMLElement).closest(
        '.notification-item__footer'
      );
      if (footer)
        footer.innerHTML = `<span style="color: var(--color-3)">${_('Declined')}</span>`;
    });
  }

  /**
   * Setup click handler for the sus "Not spam" footer button
   */
  private setupSusFooter(item: HTMLElement): void {
    const btn = item.querySelector('[data-action="not-spam"]');
    if (!btn) return;

    btn.addEventListener('click', e => {
      e.stopPropagation();
      this.options.onNotSpam?.();
    });
  }

  /**
   * Setup click handler for the "Mark as spam" footer button
   */
  private setupMarkSpamFooter(item: HTMLElement): void {
    const btn = item.querySelector('[data-action="mark-spam"]');
    if (!btn) return;

    btn.addEventListener('click', e => {
      e.stopPropagation();
      this.options.onMarkSpam?.();
    });
  }

  private upgradeBadgeActionText(item: HTMLElement): void {
    const aTag = this.options.event.tags.find(
      (t: string[]) => t[0] === 'a'
    )?.[1];
    if (!aTag) return;
    void this.profileApi
      ?.fetchBadgeDefinition(aTag)
      .then(def => {
        if (!def) return;
        const actionEl = item.querySelector('.notification-item__action');
        if (actionEl)
          actionEl.textContent = `awarded you a "${def.name}" badge`;
      })
      .catch(() => {});
  }

  private setupHashtagFooterLinks(item: HTMLElement): void {
    // Search link - opens hashtag search in scc
    const searchLink = item.querySelector(
      '.notification-item__footer-link--search'
    );
    if (searchLink) {
      searchLink.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const hashtag = (searchLink as HTMLElement).dataset.hashtag;
        if (hashtag) {
          const eventBus = TypedEventBus.getInstance();
          eventBus.emit('hashtagSearch:start', { hashtag });
        }
      });
    }

    // Subscribe/Unsubscribe toggle link
    const toggleLink = item.querySelector(
      '.notification-item__footer-link--unsubscribe'
    ) as HTMLElement;
    if (toggleLink) {
      toggleLink.addEventListener('click', async e => {
        e.preventDefault();
        e.stopPropagation();
        const hashtag = toggleLink.dataset.hashtag;
        if (hashtag) {
          const { HashtagNotificationService } = await import(
            '../../addons/hashtag-subscriptions/HashtagNotificationService'
          );
          const hashtagService = HashtagNotificationService.getInstance();
          const { ToastService } = await import('../../services/ToastService');

          const isSubscribed = hashtagService.isSubscribed(hashtag);
          if (isSubscribed) {
            hashtagService.unsubscribe(hashtag);
            toggleLink.textContent = `Subscribe to #${hashtag}`;
            toggleLink.classList.remove(
              'notification-item__footer-link--unsubscribe'
            );
            toggleLink.classList.add(
              'notification-item__footer-link--subscribe'
            );
            ToastService.show(_('Unsubscribed from #%s', hashtag), 'success');
          } else {
            hashtagService.subscribe(hashtag);
            toggleLink.textContent = _('Unsubscribe from #%s', hashtag);
            toggleLink.classList.remove(
              'notification-item__footer-link--subscribe'
            );
            toggleLink.classList.add(
              'notification-item__footer-link--unsubscribe'
            );
            ToastService.show(_('Subscribed to #%s', hashtag), 'success');
          }
        }
      });
    }
  }

  /**
   * Check if notification type is a text-based notification (mention, reply, thread-reply)
   * These types show ISL, zaps list, and context line
   */
  private isTextNotification(): boolean {
    const type = this.options.type;
    return (
      type === 'mention' ||
      type === 'reply' ||
      type === 'thread-reply' ||
      type === 'zap-reply' ||
      type === 'reaction-reply' ||
      type === 'highlight'
    );
  }

  /**
   * Reply-to-reaction notifications: append the reaction's own emoji to the
   * action text — "[username] replied to your reaction 👍". The thread root
   * (uppercase E, fallback lowercase e) is the kind:7 reaction; its content
   * supplies the emoji. Decorative only — any failure leaves the plain text.
   */
  private async appendReactionEmoji(): Promise<void> {
    try {
      const reactionId =
        this.options.event.tags.find((t: string[]) => t[0] === 'E')?.[1] ||
        this.options.event.tags.find((t: string[]) => t[0] === 'e')?.[1];
      if (!reactionId) return;
      const reaction = await this.fetchOriginalNote(reactionId);
      // Root must be a reaction — anything else (client bugs, weird threads)
      // renders the plain text without an emoji.
      if (reaction?.kind !== 7) return;
      const actionEl = this.element.querySelector('.notification-item__action');
      if (actionEl) actionEl.innerHTML += ` ${this.reactionEmojiFor(reaction)}`;
    } catch {
      // Decorative only.
    }
  }

  /** Emoji HTML for a kind:7 event ('+' or empty → heart; NIP-30 shortcode
   *  → <img>; else escaped content). Same read as the 'reaction' icon case. */
  private reactionEmojiFor(event: NostrEvent): string {
    const content = (event.content || '').trim();
    if (!content || content === '+') return '♥';
    if (content.startsWith(':') && content.endsWith(':')) {
      return resolveReactionEmoji(event);
    }
    return escapeHtml(content);
  }

  /**
   * Load and display zaps list
   */
  private async loadZapsList(): Promise<void> {
    if (!this.isTextNotification()) return;

    const zapsContainer = this.element.querySelector(
      '.notification-item__zaps'
    );
    if (!zapsContainer) return;

    const eventId = this.options.event.id;
    if (!eventId) return;

    // Fetch stats to get zap events — batch-aware: joins the view-wide
    // micro-batch, then reads the cache (a second getDetailedStats call is a
    // pure cache hit, never its own relay round-trip).
    await this.reactionsApi.get()?.ensureStatsBatched(eventId);
    const stats = await this.reactionsApi.get()?.getDetailedStats(eventId);

    if (stats && stats.zapEvents && stats.zapEvents.length > 0) {
      this.zapsList = new ZapsList(stats.zapEvents);
      zapsContainer.appendChild(this.zapsList.getElement());
    }
  }

  /**
   * Attach ISL (Interaction Status Line) to mentions and replies
   */
  private attachISL(): void {
    if (!this.isTextNotification()) return;

    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) return;

    const content = this.element.querySelector('.notification-item__content');
    if (!content) return;

    const noteId = this.options.event.id;
    if (!noteId) return;

    // Create ISL with the notification event. batchStats (not fetchStats):
    // a whole view of notifications must coalesce into ONE batched stats REQ,
    // not fire a 4-subscription fetch per item — relays rate-limit that.
    this.isl = new InteractionStatusLine({
      noteId,
      authorPubkey: this.options.event.pubkey,
      batchStats: true,
      isLoggedIn: true,
      originalEvent: this.options.event,
    });

    const footer = content.querySelector('.notification-item__footer');
    if (footer) {
      content.insertBefore(this.isl.getElement(), footer);
    } else {
      content.appendChild(this.isl.getElement());
    }
  }

  /**
   * Get the actual author pubkey (for zaps, extract from tags)
   */
  private getAuthorPubkey(): string {
    // For zaps (kind 9735), the author is in the "P" tag, not event.pubkey
    if (this.options.type === 'zap') {
      const pTag = this.options.event.tags.find((t: string[]) => t[0] === 'P');
      if (pTag && pTag[1]) {
        return pTag[1];
      }
    }

    // For all other types, use event.pubkey
    return this.options.event.pubkey;
  }

  /**
   * Get icon based on notification type (SVG icons matching ISL)
   */
  private getIcon(type: NotificationType): string {
    switch (type) {
      case 'mention':
      case 'reply':
      case 'thread-reply':
      case 'zap-reply':
      case 'reaction-reply':
        return `<svg width="18" height="18"><use href="#icon-thread-bubble"/></svg>`;

      case 'repost':
        return `<svg width="18" height="18"><use href="#icon-repost"/></svg>`;

      case 'reaction': {
        // Use the actual reaction emoji from event.content (e.g., "👍", "🔥", "💜")
        // Some clients send "+" for like, others send emoji, some send empty string
        const reactionContent = this.options.event.content.trim();

        // If empty or "+", use default heart
        if (!reactionContent || reactionContent === '+') {
          return '♥';
        }

        // Custom emojis (NIP-30) - resolve :shortcode: to <img> tag
        if (reactionContent.startsWith(':') && reactionContent.endsWith(':')) {
          return resolveReactionEmoji(this.options.event);
        }

        // Otherwise use the actual emoji (escape to prevent XSS via crafted reaction content)
        return escapeHtml(reactionContent);
      }

      case 'zap':
        return `<svg width="18" height="18"><use href="#icon-zap"/></svg>`;

      case 'poll_vote':
        return '🗳️';

      case 'article':
        return `<svg width="18" height="18"><use href="#icon-article-16"/></svg>`;

      case 'hashtag':
        return '🏷️';

      case 'mutual_unfollow':
        return '⚠️';

      case 'mutual_new':
        return '✅';

      case 'follower_new':
        return '👤';

      case 'highlight':
        return `<svg width="18" height="18"><use href="#icon-highlight"/></svg>`;

      case 'badge-award':
        return `<svg width="18" height="18"><use href="#icon-badge"/></svg>`;

      case 'dhikr_complete':
        return '🎉';

      case 'dhikr_round':
      case 'dhikr_commit':
        return '📿';

      case 'nostrord':
        return '💬';

      case 'feedback':
        // Feedback Board — ticket/comment activity, anonymous by design
        // (the ticket title travels in meta, not an author identity).
        return '🛠️';

      case 'armada':
        // Armada crest (single-color, inherits currentColor) — same icon the
        // 33301 invite card uses as a fallback. Visually distinguishes Armada
        // notifications from GroupChats's speech-bubble.
        return '🛡️';

      default:
        return '🔔';
    }
  }

  /**
   * Get kind-aware label for the target content ("note", "article", "follow pack", …).
   * Falls back to "event" when target kind is known but not specially handled,
   * so we never lie about the target type.
   */
  private getTargetLabel(dative = false): string {
    // Mentions: target IS the mentioning event itself — use its own kind.
    // (Interactions like reactions/zaps target a referenced event via a-/k-tag, handled below.)
    if (this.options.type === 'mention') {
      const k = this.options.event.kind;
      if (k === 20) return this.targetNP('picture', dative);
      if (k === 21 || k === 22) return this.targetNP('video', dative);
      if (k === 1063) return this.targetNP('file', dative);
      if (k === 1068) return this.targetNP('poll', dative);
      if (k === 1111) return this.targetNP('comment', dative);
    }
    const aTag = this.options.event.tags.find((t: string[]) => t[0] === 'a');
    if (aTag?.[1]) {
      const kind = parseInt(aTag[1].split(':')[0] || '');
      if (kind === 30023) return this.targetNP('article', dative);
      if (kind === 30004) return this.targetNP('collection', dative);
      if (kind === 30003) return this.targetNP('bookmark list', dative);
      if (kind === 30054) return this.targetNP('podcast episode', dative);
      if (kind === 32267) return this.targetNP('app on Zapstore', dative);
      if (kind === 39089) return this.targetNP('follow pack', dative);
      if (kind === 30030) return this.targetNP('emoji pack', dative);
      if (kind === 30311) return this.targetNP('live stream', dative);
      if (kind === 30402) return this.targetNP('listing', dative);
      if (kind === 35128) return this.targetNP('website', dative);
      if (kind === 30617) return this.targetNP('git repository', dative);
      if (kind === 30009) return this.targetNP('badge', dative);
      if (kind === 33331) return this.targetNP('3D object', dative);
      if (kind === 32222) return this.targetNP('community', dative);
      if (!isNaN(kind)) return this.targetNP('event', dative);
    }
    const kTag = this.options.event.tags.find((t: string[]) => t[0] === 'k');
    if (kTag?.[1]) {
      const kind = parseInt(kTag[1]);
      if (kind === 7) return this.targetNP('reaction', dative);
      if (kind === 9735) return this.targetNP('zap', dative);
      if (kind === 1063) return this.targetNP('file', dative);
      if (kind === 20) return this.targetNP('picture', dative);
      if (kind === 21 || kind === 22 || kind === 34235 || kind === 34236)
        return this.targetNP('video', dative);
      if (kind === 1068) return this.targetNP('poll', dative);
      if (kind === 9) return this.targetNP('group chat message', dative);
      if (kind === 30023) return this.targetNP('article', dative);
      if (kind === 30004) return this.targetNP('collection', dative);
      if (kind === 30003) return this.targetNP('bookmark list', dative);
      if (kind === 30054) return this.targetNP('podcast episode', dative);
      if (kind === 32267) return this.targetNP('app on Zapstore', dative);
      if (kind === 39089) return this.targetNP('follow pack', dative);
      if (kind === 30030) return this.targetNP('emoji pack', dative);
      if (kind === 30311) return this.targetNP('live stream', dative);
      if (kind === 30402) return this.targetNP('listing', dative);
      if (kind === 15128 || kind === 35128)
        return this.targetNP('website', dative);
      if (kind === 1617) return this.targetNP('git patch', dative);
      if (kind === 1618 || kind === 1619)
        return this.targetNP('pull request', dative);
      if (kind === 1621) return this.targetNP('git issue', dative);
      if (kind === 1630 || kind === 1631 || kind === 1632 || kind === 1633)
        return this.targetNP('git status update', dative);
      if (kind === 30617) return this.targetNP('git repository', dative);
      if (kind === 30009) return this.targetNP('badge', dative);
      if (kind === 33331) return this.targetNP('3D object', dative);
      if (kind === 32222) return this.targetNP('community', dative);
      if (!isNaN(kind)) return this.targetNP('event', dative);
    }
    return this.targetNP('note', dative);
  }

  /**
   * Target noun phrase for notifications. msgids are bare English nouns;
   * msgctxt 'notif-acc' (possessive accusative) / 'notif-dat' (dative).
   */
  private targetNP(noun: string, dative: boolean): string {
    switch (noun) {
      case 'poll':
        return dative ? tp('notif-dat', 'poll') : tp('notif-acc', 'poll');
      case 'comment':
        return dative ? tp('notif-dat', 'comment') : tp('notif-acc', 'comment');
      case 'article':
        return dative ? tp('notif-dat', 'article') : tp('notif-acc', 'article');
      case 'collection':
        return dative
          ? tp('notif-dat', 'collection')
          : tp('notif-acc', 'collection');
      case 'bookmark list':
        return dative
          ? tp('notif-dat', 'bookmark list')
          : tp('notif-acc', 'bookmark list');
      case 'podcast episode':
        return dative
          ? tp('notif-dat', 'podcast episode')
          : tp('notif-acc', 'podcast episode');
      case 'app on Zapstore':
        return dative
          ? tp('notif-dat', 'app on Zapstore')
          : tp('notif-acc', 'app on Zapstore');
      case 'follow pack':
        return dative
          ? tp('notif-dat', 'follow pack')
          : tp('notif-acc', 'follow pack');
      case 'emoji pack':
        return dative
          ? tp('notif-dat', 'emoji pack')
          : tp('notif-acc', 'emoji pack');
      case 'live stream':
        return dative
          ? tp('notif-dat', 'live stream')
          : tp('notif-acc', 'live stream');
      case 'listing':
        return dative ? tp('notif-dat', 'listing') : tp('notif-acc', 'listing');
      case 'website':
        return dative ? tp('notif-dat', 'website') : tp('notif-acc', 'website');
      case 'git repository':
        return dative
          ? tp('notif-dat', 'git repository')
          : tp('notif-acc', 'git repository');
      case 'badge':
        return dative ? tp('notif-dat', 'badge') : tp('notif-acc', 'badge');
      case 'community':
        return dative
          ? tp('notif-dat', 'community')
          : tp('notif-acc', 'community');
      case '3D object':
        return dative
          ? tp('notif-dat', '3D object')
          : tp('notif-acc', '3D object');
      case 'reaction':
        return dative
          ? tp('notif-dat', 'reaction')
          : tp('notif-acc', 'reaction');
      case 'zap':
        return dative ? tp('notif-dat', 'zap') : tp('notif-acc', 'zap');
      case 'file':
        return dative ? tp('notif-dat', 'file') : tp('notif-acc', 'file');
      case 'picture':
        return dative ? tp('notif-dat', 'picture') : tp('notif-acc', 'picture');
      case 'video':
        return dative ? tp('notif-dat', 'video') : tp('notif-acc', 'video');
      case 'group chat message':
        return dative
          ? tp('notif-dat', 'group chat message')
          : tp('notif-acc', 'group chat message');
      case 'git patch':
        return dative
          ? tp('notif-dat', 'git patch')
          : tp('notif-acc', 'git patch');
      case 'pull request':
        return dative
          ? tp('notif-dat', 'pull request')
          : tp('notif-acc', 'pull request');
      case 'git issue':
        return dative
          ? tp('notif-dat', 'git issue')
          : tp('notif-acc', 'git issue');
      case 'git status update':
        return dative
          ? tp('notif-dat', 'git status update')
          : tp('notif-acc', 'git status update');
      case 'note':
        return dative ? tp('notif-dat', 'note') : tp('notif-acc', 'note');
      default:
        return dative ? tp('notif-dat', 'event') : tp('notif-acc', 'event');
    }
  }

  /**
   * Get action text based on notification type
   */
  private getActionText(type: NotificationType): string {
    // Dative form for "in %s" phrases (mention/thread-reply)
    const target = this.getTargetLabel(
      type === 'mention' ||
        type === 'thread-reply' ||
        type === 'dhikr_round' ||
        type === 'dhikr_commit' ||
        type === 'dhikr_complete' ||
        !(
          type === 'reply' ||
          type === 'repost' ||
          type === 'reaction' ||
          type === 'zap' ||
          type === 'highlight'
        )
    );
    switch (type) {
      case 'mention':
        return _('mentioned you in %s', target);
      case 'reply':
        return _('replied to your %s', target);
      case 'thread-reply':
        return _('replied to %s that mentioned you', target);
      case 'zap-reply':
        return _('replied to your zap');
      case 'reaction-reply':
        // The reaction's own emoji is appended asynchronously (see
        // appendReactionEmoji) once the kind:7 root event is fetched.
        return _('replied to your reaction');
      case 'repost':
        return _('reposted your %s', target);
      case 'reaction':
        return _('reacted to your %s', target);
      case 'zap': {
        const amount = this.getZapAmount();
        const text = this.isAnonymousZap()
          ? _('silently zapped your %s', target)
          : _('zapped your %s', target);
        return amount
          ? `${text}: <span class="notification-item__zap-amount">${amount.toLocaleString()} sats</span>`
          : text;
      }
      case 'poll_vote':
        return _('voted on your poll');
      case 'article':
        return _('posted a new article');
      case 'hashtag': {
        const hashtag = this.options.meta?.hashtag || 'unknown';
        const count = this.options.meta?.count || 1;
        return count === 1
          ? _('New post tagged #%s', hashtag)
          : _('%s new posts tagged #%s', count, hashtag);
      }
      case 'mutual_unfollow':
        return _('stopped following you back');
      case 'mutual_new':
        return _('started following you back!');
      case 'follower_new':
        return _('is now following you');
      case 'nostrord': {
        const name = this.options.meta?.groupName;
        const where = name
          ? _('the Nostrord group "%s"', name)
          : _('a Nostrord group');
        if (this.options.meta?.isMention) {
          const n = this.options.meta?.mentionCount || 1;
          return n > 1
            ? _('%s new mentions/replies in %s', n, where)
            : _('mentioned or replied to you in %s', where);
        }
        return this.options.meta?.isOwn
          ? _('You posted to %s', where)
          : _('Someone posted to %s', where);
      }
      case 'armada': {
        const name = this.options.meta?.groupName;
        const count = this.options.meta?.count;
        const where = name
          ? _('the Armada community "%s"', name)
          : _('an Armada community');
        if (this.options.meta?.isOwn) return _('You posted to %s', where);
        if (typeof count === 'number' && count > 1)
          return _('%s new messages in %s', count, where);
        return _('New activity in %s', where);
      }
      case 'feedback': {
        const title = this.options.meta?.fbTitle;
        const where = title
          ? _('the ticket "%s"', title)
          : _('a feedback board ticket');
        switch (this.options.meta?.fbKind) {
          case 'comment':
            return _('New comment on %s', where);
          case 'status':
            return _(
              'Status update for %s: %s',
              where,
              this.options.meta?.fbStatus ?? ''
            );
          case 'archive':
            return _('%s was archived', where);
          default:
            return _('New feedback board ticket: %s', where);
        }
      }
      case 'highlight':
        return _('highlighted your %s', target);
      case 'image-tag':
        return _('tagged you in an image');
      case 'badge-award':
        return _('awarded you a badge');
      case 'dhikr_round':
        return _('Somebody started a new dhikr');
      case 'dhikr_commit':
        return _('Somebody committed to a dhikr');
      case 'dhikr_complete':
        return _('A dhikr reached its goal');
      default:
        return _('interacted with your %s', target);
    }
  }

  /**
   * Detect whether a kind:9735 zap receipt's embedded zap request carries an
   * `anon` tag — anonymous zap (PR #1271 / Damus / Amethyst / Wisp convention).
   * The pubkey on the embedded request is then an ephemeral throwaway and the
   * UI should render a generic "Someone" + lock instead.
   */
  private isAnonymousZap(): boolean {
    if (this.options.type !== 'zap') return false;
    const descTag = this.options.event.tags.find(
      (t: string[]) => t[0] === 'description'
    );
    if (!descTag?.[1]) return false;
    try {
      // kind:9798 description embeds the zap request event (relay-controlled)
      const zapRequest = JSON.parse(descTag[1]) as { tags?: unknown };
      return (
        Array.isArray(zapRequest.tags) &&
        zapRequest.tags.some((t: string[]) => t[0] === 'anon')
      );
    } catch {
      return false;
    }
  }

  /**
   * Extract zap amount from bolt11 invoice
   */
  private getZapAmount(): number | null {
    if (this.options.type !== 'zap') return null;

    // Get bolt11 invoice from tags
    const bolt11Tag = this.options.event.tags.find(
      (t: string[]) => t[0] === 'bolt11'
    );
    if (!bolt11Tag || !bolt11Tag[1]) return null;

    const invoice = bolt11Tag[1];

    // Extract amount from bolt11 invoice
    // Format: lnbc[amount][multiplier]...
    // Example: lnbc10n... = 1000 sats (n = nano-bitcoin = 0.1 sat)
    const match = invoice.match(/lnbc(\d+)([munp]?)/);
    if (!match || !match[1]) return null;

    const amount = parseInt(match[1]);
    const multiplier = match[2] || '';

    // Convert to sats
    const multipliers: Record<string, number> = {
      '': 100000000, // BTC
      m: 100000, // milli-BTC
      u: 100, // micro-BTC
      n: 0.1, // nano-BTC
      p: 0.0001, // pico-BTC
    };

    return Math.floor(amount * (multipliers[multiplier] ?? 1));
  }

  /**
   * Short hex identifier for target preview when full content can't be resolved.
   */
  private shortEventId(hex: string | null | undefined): string {
    return hex ? hex.slice(0, 8) : '';
  }

  /**
   * Fallback preview text when we couldn't fetch the referenced event content.
   * Priority: addressable (a-tag) kind label → e-tag short id → empty.
   */
  private buildUnresolvedPreview(): string {
    const aTag = this.options.event.tags.find((t: string[]) => t[0] === 'a');
    if (aTag?.[1]) {
      const parts = aTag[1].split(':');
      const aKind = parseInt(parts[0] || '');
      const dTag = parts[2] || '';
      if (aKind === 30023) return 'Article';
      if (aKind === 32267) return 'App';
      if (aKind === 39089) return 'Follow Pack';
      if (aKind === 30030) return 'Emoji Pack';
      if (aKind === 30402) return 'Listing';
      if (!isNaN(aKind)) return `Event (kind ${aKind})`;
      if (dTag) return `Event ${dTag}`;
    }
    const kTag = this.options.event.tags.find((t: string[]) => t[0] === 'k');
    if (kTag?.[1]) {
      const kKind = parseInt(kTag[1]);
      if (kKind === 9735) return 'Your zap';
      if (kKind === 30023) return 'Article';
      if (kKind === 32267) return 'App';
      if (kKind === 39089) return 'Follow Pack';
      if (kKind === 30030) return 'Emoji Pack';
      if (kKind === 30402) return 'Listing';
      if (kKind === 9) return 'Group chat message';
      if (!isNaN(kKind)) return `Event (kind ${kKind})`;
    }
    const eTags = this.options.event.tags.filter((t: string[]) => t[0] === 'e');
    const eTag = eTags[eTags.length - 1];
    const eTagId = eTag?.[1];
    if (eTagId) return `Event ${this.shortEventId(eTagId)}`;
    return '';
  }

  /**
   * Get preview text synchronously (initial render with raw content)
   */
  private getPreviewSync(): string {
    // For mutual / follower notifications, no preview needed
    if (
      this.options.type === 'mutual_unfollow' ||
      this.options.type === 'mutual_new' ||
      this.options.type === 'follower_new' ||
      this.options.type === 'dhikr_round' ||
      this.options.type === 'dhikr_commit' ||
      this.options.type === 'dhikr_complete' ||
      this.options.type === 'nostrord' ||
      this.options.type === 'armada' ||
      this.options.type === 'feedback'
    ) {
      return '';
    }

    // For reactions, show placeholder (will fetch the liked note async)
    if (this.options.type === 'reaction') {
      return 'Loading...';
    }

    // For zaps, show placeholder (will fetch the zapped note async)
    if (this.options.type === 'zap') {
      return 'Loading...';
    }

    // For poll votes, show placeholder (will fetch the poll question async)
    if (this.options.type === 'poll_vote') {
      return 'Loading...';
    }

    // For reposts, show placeholder (will be resolved async via getOriginalEvent)
    if (this.options.type === 'repost') {
      // Try quick parse from content (legacy format) for instant display
      try {
        // kind:6 repost embeds the original event in content (relay-controlled)
        const repostedEvent = JSON.parse(this.options.event.content) as {
          content?: unknown;
        };
        if (
          repostedEvent &&
          typeof repostedEvent.content === 'string' &&
          repostedEvent.content
        ) {
          const maxLength = 100;
          const content: string = repostedEvent.content;
          return content.length > maxLength
            ? `${content.slice(0, maxLength)}...`
            : content;
        }
      } catch {
        // Not embedded JSON - will be fetched async
      }
      return 'Loading...';
    }

    const content = this.options.event.content;
    if (!content) return '';

    const maxLength = 100;
    if (content.length > maxLength) {
      return `${content.slice(0, maxLength)}...`;
    }

    return content;
  }

  /**
   * Load and display resolved preview (with quoted references resolved)
   */
  private async loadResolvedPreview(): Promise<void> {
    // For replies/mentions/thread-replies, fetch the replied-to note for context line ONLY
    // The preview already shows the reply/mention text from getPreviewSync()
    if (
      this.options.type === 'reply' ||
      this.options.type === 'mention' ||
      this.options.type === 'thread-reply' ||
      this.options.type === 'zap-reply'
    ) {
      const contextElement = this.element.querySelector(
        '.thread-context-content'
      );
      // Resolve the "Loading…" placeholder in EVERY path — never leave it stuck (e.g. when the
      // parent event can't be fetched from our read relays, which is common for zap receipts).
      const hideContext = () => {
        const item = this.element.querySelector('.thread-context-item');
        if (item) (item as HTMLElement).style.display = 'none';
      };
      try {
        // NIP-22: the reply's own K/k tag names the parent kind without us having to fetch it —
        // so we can label a zap thread even when the 9735 receipt isn't on our relays.
        const parentIsZap = this.options.event.tags.some(
          (t: string[]) => (t[0] === 'K' || t[0] === 'k') && t[1] === '9735'
        );

        // Find the e-tag referring to the replied-to note.
        // Priority: NIP-10 root marker → NIP-22 root (uppercase E) → NIP-10 reply marker →
        //           NIP-22 parent (lowercase e) / NIP-10 positional fallback.
        const eTag =
          this.options.event.tags.find(
            (t: string[]) => t[0] === 'e' && t[3] === 'root'
          ) ||
          this.options.event.tags.find((t: string[]) => t[0] === 'E') ||
          this.options.event.tags.find(
            (t: string[]) => t[0] === 'e' && t[3] === 'reply'
          ) ||
          this.options.event.tags.find((t: string[]) => t[0] === 'e');

        const originalEvent = eTag?.[1]
          ? await this.fetchOriginalNote(eTag[1])
          : null;

        if (parentIsZap || originalEvent?.kind === 9735) {
          // A zap receipt carries no content. Show "⚡ N sats" if we could fetch it, otherwise a
          // generic label so the row still reads as a reply to a zap (never "Loading…").
          if (contextElement) {
            if (originalEvent?.kind === 9735) {
              const amount = getZapAmountSats(originalEvent);
              const msg = extractZapMessage(originalEvent);
              const msgPart = msg
                ? ` "${msg.length > 80 ? `${msg.slice(0, 80)}…` : msg}"`
                : '';
              contextElement.textContent = `⚡ ${formatNumberWithCommas(amount)} sats${msgPart}`;
            } else {
              contextElement.textContent = '⚡ a zap';
            }
          }
        } else if (originalEvent && originalEvent.content) {
          const content = originalEvent.content;

          // Single resolver (MentionChipRegistry hydrates any placeholder
          // chip when the profile arrives) — no per-notification profile
          // await storm, chips render instantly.
          const truncatedPlain =
            content.length > 150 ? `${content.slice(0, 150)}...` : content;
          const withMentions = npubToUsername(
            escapeHtml(truncatedPlain),
            'html-multi',
            (hex: string) =>
              ContentProcessor.getInstance().getNonBlockingProfile(hex)
          );

          if (contextElement) contextElement.innerHTML = withMentions;
        } else {
          // Nothing fetchable / no content — drop the placeholder instead of showing "Loading…".
          hideContext();
        }
      } catch (error) {
        console.debug('Failed to fetch replied-to note:', error);
        hideContext();
      }
      return;
    }

    // For reactions, zaps, and poll votes, fetch the referenced note content
    if (
      this.options.type === 'reaction' ||
      this.options.type === 'zap' ||
      this.options.type === 'poll_vote'
    ) {
      await this.loadReferencedNotePreview();
      return;
    }

    // For reposts, fetch the original note content
    if (this.options.type === 'repost') {
      try {
        const originalEvent = await getRepostsOriginalEvent(this.options.event);
        // Empty-content addressable events (e.g. emoji packs) need a kind-aware label.
        if (originalEvent.kind === 30030) {
          const { parseEmojiPackEvent } = await import(
            '../../helpers/parseEmojiPack'
          );
          const previewElement = this.element.querySelector(
            '.notification-item__preview'
          );
          if (previewElement)
            previewElement.textContent = `Emoji Pack: ${parseEmojiPackEvent(originalEvent).title}`;
          return;
        }
        if (originalEvent.content) {
          const maxLength = 100;
          const content = originalEvent.content;
          const truncated =
            content.length > maxLength
              ? `${content.slice(0, maxLength)}...`
              : content;

          // Update preview in DOM
          const previewElement = this.element.querySelector(
            '.notification-item__preview'
          );
          if (previewElement) {
            previewElement.textContent = truncated;
          }
          return;
        }
      } catch (error) {
        console.debug('Failed to fetch reposted note:', error);
      }
    }

    const content = this.options.event.content;
    if (!content) return;

    try {
      // Resolve quoted content (replaces nostr:nevent with truncated note content)
      const resolvedContent = await resolveQuotedContent(content);

      // Truncate the resolved content
      const maxLength = 100;
      const truncated =
        resolvedContent.length > maxLength
          ? `${resolvedContent.slice(0, maxLength)}...`
          : resolvedContent;

      // Update preview in DOM
      const previewElement = this.element.querySelector(
        '.notification-item__preview'
      );
      if (previewElement && truncated !== content) {
        previewElement.textContent = truncated;
      }
    } catch (error) {
      console.debug('Failed to resolve quoted content in notification:', error);
      // Keep original preview on error
    }
  }

  /**
   * Load referenced note preview for reactions and zaps.
   * Always replaces the "Loading..." placeholder — falls back to a short
   * "Follow Pack" / "Event abc12345" label when fetch fails, so the UI never
   * stays stuck on "Loading...".
   */
  private async loadReferencedNotePreview(): Promise<void> {
    const previewElement = this.element.querySelector(
      '.notification-item__preview'
    );
    if (!previewElement) return;

    const setPreview = (text: string) => {
      previewElement.textContent = text;
    };
    const fallbackPreview = this.buildUnresolvedPreview();

    try {
      // Check for addressable event reference (a-tag) first — articles, follow packs, etc.
      const aTag = this.options.event.tags.find((t: string[]) => t[0] === 'a');
      if (aTag?.[1]) {
        const aKind = parseInt(aTag[1].split(':')[0] || '');
        const refEvent = await this.fetchAddressableEvent(aTag[1]);
        if (refEvent) {
          if (aKind === 32267) {
            const name =
              refEvent.tags.find((t: string[]) => t[0] === 'name')?.[1] ||
              'App';
            setPreview(`App: ${name}`);
          } else if (aKind === 39089) {
            const { parseFollowPackEvent } = await import(
              '../../helpers/parseFollowPack'
            );
            const pack = parseFollowPackEvent(refEvent);
            setPreview(`Follow Pack: ${pack.title}`);
          } else if (aKind === 30030) {
            const { parseEmojiPackEvent } = await import(
              '../../helpers/parseEmojiPack'
            );
            setPreview(`Emoji Pack: ${parseEmojiPackEvent(refEvent).title}`);
          } else if (aKind === 30023) {
            const articlesApi =
              ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
            const metadata = articlesApi?.extractArticleMetadata(refEvent);
            setPreview(`Article: ${metadata?.title ?? 'Untitled'}`);
          } else if (aKind === 30402) {
            const { parseListingMetadata } = await import(
              '../../helpers/listingMetadata'
            );
            setPreview(`Listing: ${parseListingMetadata(refEvent).title}`);
          } else {
            const dTag = refEvent.tags.find((t: string[]) => t[0] === 'd')?.[1];
            setPreview(
              dTag ? `Event (kind ${aKind}): ${dTag}` : `Event (kind ${aKind})`
            );
          }
          return;
        }
        // addressable fetch failed → short, kind-aware fallback (never "Loading...")
        setPreview(fallbackPreview);
        return;
      }

      // For reactions/zaps, use the LAST e-tag (NIP-25: direct reference to reacted note)
      // Some clients copy all e-tags from the thread, but the last one is always the direct target
      const eTags = this.options.event.tags.filter(
        (t: string[]) => t[0] === 'e'
      );
      const eTag = eTags[eTags.length - 1];
      if (!eTag || !eTag[1]) {
        setPreview(fallbackPreview);
        return;
      }

      // Read k-tag hint: some clients reference addressable events (e.g. Follow Packs)
      // via e-tag + k-tag instead of a full a-tag coordinate. Using the hint lets us
      // include the non-default kind in the fetch filter so we can resolve the event.
      const kTag = this.options.event.tags.find((t: string[]) => t[0] === 'k');
      const kHint = kTag?.[1] ? parseInt(kTag[1]) : NaN;
      const originalEvent = await this.fetchOriginalNote(
        eTag[1],
        isNaN(kHint) ? undefined : kHint
      );
      if (originalEvent) {
        if (originalEvent.kind === 9735) {
          // Reaction on a zap receipt: resolve receipt → zapped note so the
          // preview reads `⚡ 1,000 sats zap on "<snippet>"` instead of the
          // useless "Event (kind 9735)" fallback.
          const amount = getZapAmountSats(originalEvent);
          const receiptETags = originalEvent.tags.filter(
            (t: string[]) => t[0] === 'e'
          );
          const zappedNoteId = receiptETags[receiptETags.length - 1]?.[1];
          const zappedNote = zappedNoteId
            ? await this.fetchOriginalNote(zappedNoteId)
            : null;
          setPreview(buildZapOnZapPreview(amount, zappedNote?.content ?? null));
          return;
        }
        if (originalEvent.kind === 9) {
          const content = formatGroupChatContent(originalEvent.content || '');
          const maxLength = 100;
          setPreview(
            content
              ? `Group chat: ${content.length > maxLength ? `${content.slice(0, maxLength)}...` : content}`
              : 'Group chat message'
          );
          // Reactions/reposts without a k-tag were labelled "…your note" — the
          // resolved kind 9 is more specific, so upgrade the action text too.
          const actionElement = this.element.querySelector(
            '.notification-item__action'
          );
          if (
            actionElement &&
            (this.options.type === 'reaction' || this.options.type === 'repost')
          ) {
            const verb =
              this.options.type === 'reaction' ? 'reacted' : 'reposted';
            actionElement.textContent = `${verb} to your group chat message`;
          }
          return;
        }
        if (originalEvent.kind === 39089) {
          const { parseFollowPackEvent } = await import(
            '../../helpers/parseFollowPack'
          );
          const pack = parseFollowPackEvent(originalEvent);
          setPreview(`Follow Pack: ${pack.title}`);
          return;
        }
        if (originalEvent.kind === 30030) {
          const { parseEmojiPackEvent } = await import(
            '../../helpers/parseEmojiPack'
          );
          setPreview(`Emoji Pack: ${parseEmojiPackEvent(originalEvent).title}`);
          return;
        }
        if (originalEvent.kind === 30023) {
          const title =
            originalEvent.tags.find((t: string[]) => t[0] === 'title')?.[1] ||
            'Untitled';
          setPreview(`Article: ${title}`);
          return;
        }
        if (originalEvent.kind === 32267) {
          const name =
            originalEvent.tags.find((t: string[]) => t[0] === 'name')?.[1] ||
            'App';
          setPreview(`App: ${name}`);
          return;
        }
        if (originalEvent.kind === 30402) {
          const { parseListingMetadata } = await import(
            '../../helpers/listingMetadata'
          );
          setPreview(`Listing: ${parseListingMetadata(originalEvent).title}`);
          return;
        }
        if (originalEvent.kind === 1068) {
          const question = (originalEvent.content || '').trim();
          const snippet =
            question.length > 80 ? `${question.slice(0, 80)}...` : question;
          setPreview(snippet ? `Poll: ${snippet}` : 'Poll');
          return;
        }
        if (originalEvent.kind === 30617) {
          const name =
            originalEvent.tags.find((t: string[]) => t[0] === 'name')?.[1] ||
            'Repo';
          setPreview(`Git Repository: ${name}`);
          return;
        }
        if (
          originalEvent.kind === 1617 ||
          originalEvent.kind === 1618 ||
          originalEvent.kind === 1619 ||
          originalEvent.kind === 1621
        ) {
          const subject = originalEvent.tags.find(
            (t: string[]) => t[0] === 'subject'
          )?.[1];
          const label =
            originalEvent.kind === 1617
              ? 'Git Patch'
              : originalEvent.kind === 1621
                ? 'Git Issue'
                : 'Pull Request';
          setPreview(subject ? `${label}: ${subject}` : label);
          return;
        }
        if (
          originalEvent.kind === 1630 ||
          originalEvent.kind === 1631 ||
          originalEvent.kind === 1632 ||
          originalEvent.kind === 1633
        ) {
          const status =
            originalEvent.kind === 1630
              ? 'Open'
              : originalEvent.kind === 1631
                ? 'Applied/Merged'
                : originalEvent.kind === 1632
                  ? 'Closed'
                  : 'Draft';
          setPreview(`Git Status: ${status}`);
          return;
        }
        if (originalEvent.content) {
          const maxLength = 100;
          const content = originalEvent.content;
          setPreview(
            content.length > maxLength
              ? `${content.slice(0, maxLength)}...`
              : content
          );
          return;
        }
      }

      // e-tag fetch failed or unknown kind — show short-id fallback
      setPreview(fallbackPreview);
    } catch (error) {
      console.debug('Failed to fetch referenced note:', error);
      setPreview(fallbackPreview);
    }
  }

  /**
   * Get the referenced note ID from event tags (for zaps, reactions)
   * Uses the LAST e-tag as that's the direct reference (NIP-25)
   */
  private getReferencedNoteId(): string | null {
    const eTags = this.options.event.tags.filter((t: string[]) => t[0] === 'e');
    const eTag = eTags[eTags.length - 1];
    return eTag?.[1] || null;
  }

  /**
   * If the notification event references an addressable target (kind 30000+) via an
   * `a`-tag, route to the matching view (ArticleView, FollowPackDetailView, …).
   * Returns true when it handled navigation; false when no `a`-tag was present.
   * Shared by zap/reaction/poll_vote and repost click branches so e.g. a repost of
   * a kind 30023 article lands in ArticleView, not SingleNoteView.
   */
  private async navigateToAddressableTarget(e: MouseEvent): Promise<boolean> {
    const aTag = this.options.event.tags.find((t: string[]) => t[0] === 'a');
    if (!aTag?.[1]) return false;
    const parts = aTag[1].split(':');
    if (parts.length < 3) return false;
    const { encodeNaddr } = await import('../../services/NostrToolsAdapter');
    const kind = parseInt(parts[0]!);
    const naddr = encodeNaddr({
      kind,
      pubkey: parts[1]!,
      identifier: parts[2]!,
      relays: [],
    });
    const { App } = await import('../../App');
    const route = App.getRouteForAddressableEvent(kind, naddr);
    // Articles have a secondary-pane view; route them through the controller so
    // right-pane mode opens them in the scc. Other addressable kinds (zapstore,
    // follow-pack, ...) have no scc tab view yet and keep full Router navigation.
    if (route.startsWith('/article/')) {
      getViewNavigationController().openView('article', naddr, e);
    } else if (route.startsWith('/follow-pack/')) {
      getViewNavigationController().openView('follow-pack', naddr, e);
    } else if (route.startsWith('/listing/')) {
      getViewNavigationController().openView('listing', naddr, e);
    } else {
      Router.getInstance().navigate(route);
    }
    return true;
  }

  /**
   * Handle notification click (navigate to note)
   */
  private async handleClick(e: MouseEvent): Promise<void> {
    // Don't navigate if clicking on ISL buttons
    const target = e.target as HTMLElement;
    if (target.closest('.isl, .isl-action')) {
      return;
    }

    const type = this.options.type;

    // For zaps, reactions, and poll votes, navigate to referenced event
    if (type === 'zap' || type === 'reaction' || type === 'poll_vote') {
      if (await this.navigateToAddressableTarget(e)) return;
      const noteId = this.getReferencedNoteId();
      if (noteId) {
        getViewNavigationController().openView('single-note', noteId, e);
      }
      return;
    }

    // For reposts, navigate to original note. Addressable targets (e.g. kind 30023
    // articles) carry an `a`-tag per NIP-18 and must land in ArticleView, not SNV.
    if (type === 'repost') {
      if (await this.navigateToAddressableTarget(e)) return;
      const originalNoteId = extractOriginalNoteId(this.options.event);
      if (originalNoteId) {
        getViewNavigationController().openView(
          'single-note',
          originalNoteId,
          e
        );
      }
      return;
    }

    // For articles, navigate to article view with naddr
    if (type === 'article') {
      const dTag = this.options.event.tags.find((t: string[]) => t[0] === 'd');
      if (dTag && dTag[1]) {
        getViewNavigationController().openView('article', dTag[1], e);
      }
      return;
    }

    // For hashtag notifications, navigate directly to the post
    if (type === 'hashtag') {
      getViewNavigationController().openView(
        'single-note',
        this.options.event.id,
        e
      );
      return;
    }

    // For mutual / follower notifications, navigate to profile
    if (
      type === 'mutual_unfollow' ||
      type === 'mutual_new' ||
      type === 'follower_new'
    ) {
      const npub = hexToNpub(this.options.event.pubkey);
      if (npub) {
        getViewNavigationController().openView('profile', npub, e);
      }
      return;
    }

    // For community-dhikr notifications, open the addon's Community Dhikr tab
    if (
      type === 'dhikr_round' ||
      type === 'dhikr_commit' ||
      type === 'dhikr_complete'
    ) {
      Router.getInstance().navigate('/nostr-majlis/dhikr');
      return;
    }

    // NoorNote has no NIP-29 group view; open the group in the Nostrord web client (external,
    // user-initiated) in a new tab. Group id lives in the synthetic event's `h` tag, the relay
    // host in meta.
    if (type === 'nostrord') {
      const groupId = this.options.event.tags.find(t => t[0] === 'h')?.[1];
      const relayHost = this.options.meta?.groupRelay;
      if (groupId && relayHost) {
        window.open(
          `https://web.nostrord.com/#/g/${relayHost}/${groupId}`,
          '_blank',
          'noopener,noreferrer'
        );
      }
      return;
    }

    // Armada: open the armada.buzz community page (external). NoorNote
    // currently has no in-app Armada community reader. The click-through
    // uses the group URL (/c/<communityId>/<channelId>) — NOT the invite
    // link, which expires once the invite is revoked/refreshed.
    if (type === 'armada') {
      const communityUrl = this.options.meta?.communityUrl;
      if (communityUrl) {
        window.open(communityUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    // Feedback Board: open the board (the board load clears the object's
    // unread diode — the notification's read marker).
    if (type === 'feedback') {
      Router.getInstance().navigate('/addons/feedback-board');
      return;
    }

    // Default: navigate to the notification event itself
    getViewNavigationController().openView(
      'single-note',
      this.options.event.id,
      e
    );
  }

  /**
   * Fetch original note by ID (via the notifications module — preview
   * resolution lives in the orchestrator)
   */
  private async fetchOriginalNote(
    noteId: string,
    kindHint?: number
  ): Promise<NostrEvent | null> {
    return (
      this.notificationsApi?.fetchReferencedEvent(noteId, kindHint) ?? null
    );
  }

  /**
   * Fetch addressable event by a-tag coordinate (e.g. "30023:pubkey:identifier")
   */
  private async fetchAddressableEvent(
    coordinate: string
  ): Promise<NostrEvent | null> {
    return (
      this.notificationsApi?.fetchAddressableEventByCoordinate(coordinate) ??
      null
    );
  }

  /**
   * Get the element
   */
  public getElement(): HTMLElement {
    return this.element;
  }

  /**
   * Cleanup
   */
  public destroy(): void {
    if (this.userIdentity) {
      this.userIdentity.destroy();
    }
    if (this.isl) {
      this.isl.destroy();
    }
    if (this.zapsList) {
      this.zapsList.destroy();
    }
    this.element.remove();
  }
}
