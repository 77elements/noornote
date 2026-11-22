/**
 * ListingView — Single listing detail view
 *
 * Part of the Marketplace Add-On — only loaded when feature is enabled.
 * Fetches a single kind:30402 event by naddr and renders it.
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { View } from '../../components/views/View';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { parseListingMetadata, formatPrice } from './marketplace-helpers';
import { UserProfileService } from '../../services/UserProfileService';
import { ContentProcessor } from '../../services/ContentProcessor';
import { Router } from '../../services/Router';
import { hexToNpub } from '../../helpers/nip19';
import { formatTimestamp } from '../../helpers/formatTimestamp';
import { setupUserMentionHandlers } from '../../helpers/UserMentionHelper';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import {
  createCarousel,
  type CarouselInstance,
} from '../../helpers/CarouselHelper';
import { AuthService } from '../../services/AuthService';
import { TypedEventBus } from '../../core/TypedEventBus';
import { ToastService } from '../../services/ToastService';
import { getTag } from '../../helpers/tagUtils';
import { RelayConfig } from '../../services/RelayConfig';
import { _ } from '../../i18n';
import { openNoteComposer } from '../../helpers/composerHandoff';

const BOOKMARK_SVG_OUTLINE = `<svg class="listing-view__bookmark-icon" width="22" height="22"><use href="#icon-bookmark-24"/></svg>`;
const BOOKMARK_SVG_FILLED = `<svg class="listing-view__bookmark-icon listing-view__bookmark-icon--active" width="22" height="22"><use href="#icon-bookmark-24-filled"/></svg>`;

export class ListingView extends View {
  private container: HTMLElement;
  private naddr: string;
  private carousel: CarouselInstance | null = null;

  constructor(naddr: string) {
    super();
    this.naddr = naddr;
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--listing';
    void this.render();
  }

  private async render(): Promise<void> {
    this.container.innerHTML = `
        <div class="back-padder focus-flow-root">
        <div class="listing-view__loading">
          <div class="listing-view__loading-spinner"></div>
          <p>${_('Loading listing...')}</p>
        </div>
    
        </div>
    `;

    try {
      const articlesApi =
        ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
      const event =
        (await articlesApi?.fetchAddressableEvent(this.naddr)) ?? null;

      if (!event) {
        this.showNotFound();
        return;
      }

      const meta = parseListingMetadata(event);
      const priceDisplay = formatPrice(
        meta.price,
        meta.priceCurrency,
        meta.priceFrequency
      );
      const npub = hexToNpub(event.pubkey) || event.pubkey;

      // Render markdown content
      const contentProcessor = ContentProcessor.getInstance();
      const renderedContent = contentProcessor.processContent(
        event.content || ''
      ).html;

      // Build a-tag coordinate for bookmarking
      const dTag = getTag(event.tags, 'd');
      const aTagValue = `30402:${event.pubkey}:${dTag}`;
      const bookmarkDescription = `${meta.title}${priceDisplay ? ` — ${priceDisplay}` : ''}`;

      // Check if already bookmarked (only if bookmarks addon enabled)
      const { isBookmarksEnabled } = await import('../bookmarks/index');
      let bookmarkedNow = false;
      if (isBookmarksEnabled()) {
        const { isNoteBookmarked } = await import('../../lists/bookmarks');
        const isBookmarked = isNoteBookmarked(aTagValue);
        bookmarkedNow = isBookmarked.public || isBookmarked.private;
      }

      this.container.innerHTML = `
        <div class="listing-view">
          <button class="listing-view__back btn btn--medium btn--passive" data-action="back">← Back to Marketplace</button>

          <div class="listing-view__images"></div>

          <div class="listing-view__header">
            <h1 class="listing-view__title">${escapeHtml(meta.title)}</h1>
            <div class="listing-view__price">${escapeHtml(priceDisplay)}</div>
            ${meta.status === 'sold' ? `<span class="listing-view__sold-badge">${_('Sold')}</span>` : ''}
          </div>

          ${
            meta.location
              ? `
            <div class="listing-view__location">
              <svg width="16" height="16"><use href="#icon-location"/></svg>
              ${escapeHtml(meta.location)}
            </div>
          `
              : ''
          }

          <div class="listing-view__seller">
            <span class="listing-view__seller-label">${_('Seller')}</span>
            <span class="listing-view__seller-name user-mention" data-pubkey="${event.pubkey}">
              <a href="/profile/${npub}" class="mention-link" data-profile-pubkey="${event.pubkey}">${_('Loading...')}</a>
            </span>
            <span class="listing-view__date">${formatTimestamp(meta.publishedAt)}</span>
          </div>

          <div class="listing-view__actions">
            <button class="btn btn--primary listing-view__contact-btn" data-pubkey="${event.pubkey}">${_('Contact Seller')}</button>
            <button class="listing-view__bookmark-btn${bookmarkedNow ? ' listing-view__bookmark-btn--active' : ''}" data-a-tag="${escapeHtmlAttr(aTagValue)}" data-description="${escapeHtmlAttr(bookmarkDescription)}" aria-label="${_('Bookmark listing')}" title="${bookmarkedNow ? _('Remove bookmark') : _('Bookmark listing')}" style="${isBookmarksEnabled() ? '' : 'display:none'}">
              ${bookmarkedNow ? BOOKMARK_SVG_FILLED : BOOKMARK_SVG_OUTLINE}
            </button>
          </div>

          ${
            event.content
              ? `
            <div class="listing-view__description">
              ${renderedContent}
            </div>
          `
              : ''
          }

          ${
            meta.tags.length > 0
              ? `
            <div class="listing-view__tags">
              ${meta.tags.map(tag => `<span class="listing-view__tag">#${escapeHtml(tag)}</span>`).join('')}
            </div>
          `
              : ''
          }

          <div class="listing-view__share">
            <button class="btn-v2 btn-v2--outline btn-v2--circle" data-listing-action="repost" title="${_('Repost')}">
              <svg width="18" height="18"><use href="#icon-repost"/></svg> ${_('Repost')}
            </button>
            <button class="btn-v2 btn-v2--outline btn-v2--circle" data-listing-action="quote" title="${_('Quote')}">
              <span class="quote-glyph">❝</span> ${_('Quote')}
            </button>
          </div>

          <div class="listing-view__reviews" data-listing-reviews>
            <p class="pulsate">${_('Loading reviews…')}</p>
          </div>

          <div class="listing-view__comments" data-listing-comments></div>
        </div>
      `;

      this.mountImageCarousel(meta.images);
      this.setupEventHandlers(event);
      void this.loadSellerProfile(event.pubkey);
      void this.loadReviews(event);
      void this.mountComments(event);
    } catch {
      this.showError();
    }
  }

  private mountImageCarousel(images: string[]): void {
    const imagesContainer = this.container.querySelector(
      '.listing-view__images'
    );
    if (!imagesContainer || images.length === 0) {
      imagesContainer?.remove();
      return;
    }

    if (images.length === 1) {
      // Single image — no carousel needed
      imagesContainer.innerHTML = `
        <img class="listing-view__image" src="${escapeHtmlAttr(images[0]!)}" alt="" loading="lazy" />
      `;
      return;
    }

    // Multiple images — use carousel
    const slides = images.map(img => ({
      text: '',
      image: img,
      imageAlt: '',
    }));

    this.carousel = createCarousel(slides, {
      showNav: true,
      showDots: true,
    });

    imagesContainer.classList.add('listing-view__images--carousel');
    imagesContainer.appendChild(this.carousel.element);
    this.carousel.init();
  }

  private setupEventHandlers(event: NostrEvent): void {
    const router = Router.getInstance();

    const backBtn = this.container.querySelector('[data-action="back"]');
    backBtn?.addEventListener('click', () => router.navigate('/marketplace'));

    const contactBtn = this.container.querySelector(
      '.listing-view__contact-btn'
    );
    contactBtn?.addEventListener('click', () => {
      const npub = hexToNpub(event.pubkey);
      if (npub) {
        router.navigate(`/messages/${npub}`);
      }
    });

    const bookmarkBtn = this.container.querySelector(
      '.listing-view__bookmark-btn'
    );
    bookmarkBtn?.addEventListener('click', async () => {
      await this.toggleBookmark(bookmarkBtn as HTMLElement);
    });

    // Repost / Quote share buttons
    this.container.querySelectorAll('[data-listing-action]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const action = (btn as HTMLElement).dataset.listingAction;
        const { AuthGuard } = await import('../../services/AuthGuard');
        if (!AuthGuard.requireAuth('share this listing')) return;

        const dTag = getTag(event.tags, 'd');
        const { encodeNaddr } = await import(
          '../../services/NostrToolsAdapter'
        );
        const writeRelays = RelayConfig.getInstance().getWriteRelays();

        if (action === 'repost') {
          const { ModuleLoader } = await import('../../core/ModuleLoader');
          await ModuleLoader.getInstance()
            .getApi<
              import('../../modules/posts/contracts').PostsModuleApi
            >('posts')
            ?.publishGenericRepost({
              originalEvent: event,
            });
        } else if (action === 'quote') {
          const naddr = encodeNaddr({
            kind: 30402,
            pubkey: event.pubkey,
            identifier: dTag,
            relays: writeRelays.slice(0, 2),
          });
          openNoteComposer(`nostr:${naddr}`);
        }
      });
    });
  }

  private async toggleBookmark(btn: HTMLElement): Promise<void> {
    const authService = AuthService.getInstance();
    const currentUser = authService.getCurrentUser();
    if (!currentUser) {
      ToastService.show(_('Log in to bookmark listings'), 'info');
      return;
    }

    const aTagValue = btn.dataset.aTag!;
    const description = btn.dataset.description || '';
    const isActive = btn.classList.contains(
      'listing-view__bookmark-btn--active'
    );

    try {
      const { addBookmark, removeBookmark, isNoteBookmarked } = await import(
        '../../lists/bookmarks'
      );

      if (isActive) {
        await removeBookmark(aTagValue);
        btn.classList.remove('listing-view__bookmark-btn--active');
        btn.innerHTML = BOOKMARK_SVG_OUTLINE;
        btn.title = _('Bookmark listing');
        ToastService.show(_('Bookmark removed'), 'success');
      } else {
        await addBookmark(aTagValue, false, '', 'a', description);
        btn.classList.add('listing-view__bookmark-btn--active');
        btn.innerHTML = BOOKMARK_SVG_FILLED;
        btn.title = _('Remove bookmark');
        ToastService.show(_('Listing bookmarked'), 'success');
      }

      // Check actual state to be safe
      const status = isNoteBookmarked(aTagValue);
      const nowBookmarked = status.public || status.private;
      btn.classList.toggle('listing-view__bookmark-btn--active', nowBookmarked);
      btn.innerHTML = nowBookmarked
        ? BOOKMARK_SVG_FILLED
        : BOOKMARK_SVG_OUTLINE;

      TypedEventBus.getInstance().emit('bookmark:updated');
    } catch {
      ToastService.show(_('Failed to update bookmark'), 'error');
    }
  }

  private async loadSellerProfile(pubkey: string): Promise<void> {
    const sellerEl = this.container.querySelector('.listing-view__seller-name');
    if (!sellerEl) return;

    const npub = hexToNpub(pubkey) || pubkey;
    const userProfileService = UserProfileService.getInstance();

    try {
      const profile = await userProfileService.getUserProfile(pubkey);
      const username =
        profile?.name || profile?.display_name || `${npub.slice(0, 12)}...`;
      const picture = profile?.picture || '';

      sellerEl.innerHTML = `
        <a href="/profile/${npub}" class="mention-link" data-profile-pubkey="${pubkey}">
          <img class="profile-pic profile-pic--mini" src="${escapeHtmlAttr(picture)}" alt="" width="18" height="18" loading="lazy" decoding="async" />${escapeHtml(username)}</a>
      `;
    } catch {
      sellerEl.innerHTML = `
        <a href="/profile/${npub}" class="mention-link" data-profile-pubkey="${pubkey}">
          ${npub.slice(0, 12)}...</a>
      `;
    }

    setupUserMentionHandlers(this.container);
  }

  private showNotFound(): void {
    this.container.innerHTML = `
      <div class="listing-view__not-found">
        <p>${_('Listing not found')}</p>
        <button class="btn btn--medium btn--passive" data-action="back">← ${_('Back to Marketplace')}</button>
      </div>
    `;
    const backBtn = this.container.querySelector('[data-action="back"]');
    backBtn?.addEventListener('click', () =>
      Router.getInstance().navigate('/marketplace')
    );
  }

  private showError(): void {
    this.container.innerHTML = `
      <div class="listing-view__error">
        <p>${_('Failed to load listing')}</p>
        <button class="btn btn--medium btn--passive" data-action="back">← ${_('Back to Marketplace')}</button>
      </div>
    `;
    const backBtn = this.container.querySelector('[data-action="back"]');
    backBtn?.addEventListener('click', () =>
      Router.getInstance().navigate('/marketplace')
    );
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Fetch and render quoted reposts (reviews) for this listing.
   * Queries for Kind 1 events with an `a` tag matching this listing's addressable ID.
   */
  private async loadReviews(event: NostrEvent): Promise<void> {
    const reviewsContainer = this.container.querySelector(
      '[data-listing-reviews]'
    );
    if (!reviewsContainer) return;

    const dTag = getTag(event.tags, 'd');
    const aTagValue = `30402:${event.pubkey}:${dTag}`;

    try {
      const { NostrTransport } = await import(
        '../../services/transport/NostrTransport'
      );
      const transport = NostrTransport.getInstance();
      const relays = transport.getReadRelays();

      const events = await transport.fetch(
        relays,
        [{ kinds: [1], '#a': [aTagValue], limit: 50 }],
        8000,
        false,
        'ListingView.loadReviews'
      );

      // Only keep quotes that have actual content (not just the naddr reference)
      const reviews = events
        .filter(e => {
          const cleaned = e.content
            .replace(/nostr:(nevent|note|naddr|nprofile|npub)[a-z0-9]+/gi, '')
            .trim();
          return cleaned.length > 0;
        })
        .sort((a, b) => a.created_at - b.created_at);

      if (reviews.length === 0) {
        reviewsContainer.innerHTML = '';
        return;
      }

      reviewsContainer.innerHTML = `
        <h2 class="h3 listing-view__reviews-header">${_('Reviews & Quotes (%s)', String(reviews.length))}</h2>
        <div class="listing-view__reviews-list"></div>
      `;

      const list = reviewsContainer.querySelector(
        '.listing-view__reviews-list'
      );
      if (!list) return;

      const { NoteUI } = await import('../../components/ui/NoteUI');
      const { UserProfileService } = await import(
        '../../services/UserProfileService'
      );
      const { encodeNevent } = await import('../../services/NostrToolsAdapter');
      const profileService = UserProfileService.getInstance();

      for (const review of reviews) {
        if (!review.id) continue;

        const profile = await profileService.getUserProfile(review.pubkey);
        const username =
          profile?.display_name || profile?.name || _('Anonymous');
        const nevent = encodeNevent(review.id, [], review.pubkey);

        // Strip nostr references from content for cleaner display
        const cleanedReview = {
          ...review,
          content: review.content
            .replace(/nostr:(nevent|note|naddr|nprofile|npub)[a-z0-9]+/gi, '')
            .trim(),
        };

        const wrapper = document.createElement('div');
        wrapper.className = 'snv-quoted-repost';

        const header = document.createElement('div');
        header.className = 'snv-quoted-repost__header';
        header.innerHTML = `<a href="/note/nostr:${escapeHtml(nevent)}" class="snv-quoted-repost__link"><strong>${escapeHtml(username)}</strong> ${_('quoted this listing:')}</a>`;
        header.querySelector('a')?.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          Router.getInstance().navigate(`/note/nostr:${nevent}`);
        });

        const noteElement = NoteUI.createNoteElement(cleanedReview, {
          collapsible: false,
          islFetchStats: false,
          isLoggedIn: false,
          headerSize: 'small',
          depth: 0,
        });

        wrapper.appendChild(header);
        wrapper.appendChild(noteElement);
        list.appendChild(wrapper);
      }
    } catch (err) {
      reviewsContainer.innerHTML = '';
    }
  }

  /**
   * Mount the shared RepliesRenderer (kind 1111 comments) under the listing —
   * same pattern as ZapstoreAppView/FollowPackDetailView. Uses the addressable
   * coordinate ("30402:pubkey:d") as noteId so NIP-22 comment threads resolve.
   */
  private async mountComments(event: NostrEvent): Promise<void> {
    const container = this.container.querySelector(
      '[data-listing-comments]'
    ) as HTMLElement | null;
    if (!container || !event.id) return;

    const { getAddressableIdentifier } = await import(
      '../../helpers/getAddressableIdentifier'
    );
    const addressableId = getAddressableIdentifier(event);
    const noteId = addressableId || event.id;

    const { RepliesRenderer } = await import(
      '../../components/replies/RepliesRenderer'
    );
    const repliesRenderer = new RepliesRenderer({
      container,
      noteId,
      noteAuthor: event.pubkey,
    });
    void repliesRenderer.loadAndRender();
  }

  public destroy(): void {
    if (this.carousel) {
      this.carousel.destroy();
      this.carousel = null;
    }
    this.container.innerHTML = '';
  }
}
