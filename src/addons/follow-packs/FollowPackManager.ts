/**
 * FollowPackManager
 * Browse and interact with FollowPacks (Kind 39089)
 *
 * Features:
 * - Grid view of all available packs with "Create" CTA
 * - Detail view with member list
 * - "Follow All" to batch-follow pack members
 * - "See Notes" to open pack timeline
 * - "Edit List" / "Create New Follow Pack" share the same form
 *
 * @used-by MainLayout (via ListViewPartial)
 */

import {
  type FollowPack,
  parseFollowPackEvent,
  filterFollowPacks,
} from '../../helpers/parseFollowPack';
import { NostrTransport } from '../../services/transport/NostrTransport';
import { RelayConfig } from '../../services/RelayConfig';
import { UserProfileService } from '../../services/UserProfileService';
import { AuthService } from '../../services/AuthService';
import { ToastService } from '../../services/ToastService';
import { Router } from '../../services/Router';
import { SystemLogger } from '../../services/SystemLogger';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { hexToNpub } from '../../helpers/nip19';
import { npubToUsername } from '../../helpers/npubToUsername';
import {
  renderUserMention,
  setupUserMentionHandlers,
} from '../../helpers/UserMentionHelper';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { MediaModuleApi } from '../../modules/media/contracts';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { renderFollowPackMembers } from '../../components/follow-packs/renderFollowPackMembers';
import { _ } from '../../i18n';
import {
  setFollowPackSnapshot,
  snapshotFromPack,
} from '../../helpers/followPackDiff';

type ViewMode = 'grid' | 'detail' | 'timeline' | 'edit' | 'create';

export class FollowPackManager {
  private transport: NostrTransport;
  private profileService: UserProfileService;
  private authService: AuthService;
  private systemLogger: SystemLogger;

  private packs: FollowPack[] = [];
  private loaded = false;
  private viewMode: ViewMode = 'grid';
  private selectedPack: FollowPack | null = null;
  private currentContainer: HTMLElement | null = null;
  /** The list view's content element — the container the grid re-renders
   *  into when a v2 create detail detaches (renderCreateInto switched the
   *  currentContainer to the detail's element). */
  private listContainer: HTMLElement | null = null;
  /**
   * v2 composer detail (create AND edit): called on Cancel and on
   * successful publish (the published/updated pack handed over) — the
   * surface closes the detail (back / pack handover) instead of the
   * legacy in-place re-render. Absent in v1: cancel/publish keep
   * swapping the view in place.
   */
  private formCloseCb: ((pack?: FollowPack) => void) | null = null;

  /** Edit/Create state — pending changes before publish */
  private editTitle = '';
  private editDescription = '';
  private editCoverImage = '';
  private editMembers: string[] = [];

  constructor(
    _containerElement: HTMLElement,
    /** v2: the surface opens the pack as a routed detail (URL, fv-header
     *  back + scroll-top chrome). Absent in v1 — the in-place swap and
     *  the view's own ← Back button stay there. */
    private readonly onOpenDetail?: (pack: FollowPack) => void,
    /** v2: the create affordance rides the fv-header's quill — the
     *  in-grid button is dropped there (v1 keeps it). */
    private readonly hideCreateButton = false
  ) {
    this.transport = NostrTransport.getInstance();
    this.profileService = UserProfileService.getInstance();
    this.authService = AuthService.getInstance();
    this.systemLogger = SystemLogger.getInstance();
  }

  // ===== Public API (called by MainLayout) =====

  public async renderListTab(container: HTMLElement): Promise<void> {
    this.currentContainer = container;
    this.listContainer = container;
    this.viewMode = 'grid';
    this.selectedPack = null;

    if (!this.loaded) {
      container.innerHTML = `<div class="follow-packs__loading pulsate">${_(
        'Loading Follow Packs...'
      )}</div>`;
      await this.fetchPacks();
    }

    this.renderCurrentView();
  }

  /**
   * Open the create form in place (v2: the fv-header's quill action —
   * the same state the grid's create button entered). Login-gated like
   * the dropped grid button: silently nothing for logged-out users.
   */
  public openCreateView(): void {
    if (!this.authService.getCurrentUser()) return;
    this.initCreateState();
    this.viewMode = 'create';
    this.renderCurrentView();
  }

  /**
   * v2 create detail: render the create form into the given (detail
   * view's) container. Cancel and successful publish invoke `onClose` —
   * the surface closes the detail (back) or hands the published pack
   * over (routed pack detail). The grid stays untouched until the
   * detail detaches (detachDetailView re-renders it with the new pack).
   */
  public renderCreateInto(
    container: HTMLElement,
    onClose: (pack?: FollowPack) => void
  ): void {
    this.currentContainer = container;
    this.formCloseCb = onClose;
    this.initCreateState();
    this.viewMode = 'create';
    this.renderCurrentView();
  }

  /**
   * v2 composer detail teardown: back to the grid in the LIST container —
   * the fresh render carries a published pack (or the clean grid on
   * cancel) before the frame swaps the list back into the column. Also
   * the teardown of the notes detail (same detach semantics).
   */
  public detachDetailView(): void {
    this.formCloseCb = null;
    this.currentContainer = this.listContainer ?? this.currentContainer;
    this.viewMode = 'grid';
    this.selectedPack = null;
    this.renderCurrentView();
  }

  /**
   * Resolve a pack from its naddr route param (the v2 edit/notes detail
   * seam hands the naddr over): the articles module's generic
   * addressable-event fetch, parsed like FollowPackDetailView does it.
   */
  private async fetchPackByNaddr(naddr: string): Promise<FollowPack | null> {
    const articlesApi =
      ModuleLoader.getInstance().getApi<ArticlesModuleApi>('articles');
    const event = await articlesApi?.fetchAddressableEvent(naddr);
    return event ? parseFollowPackEvent(event) : null;
  }

  /**
   * v2 edit detail ("Edit List"): the manager renders its edit form into
   * the given detail element. Cancel invokes `onClose` (no pack), a
   * successful update hands the edited pack over — the surface closes
   * the composer (routed pack detail / back). Fetch failure renders the
   * error into the detail element.
   */
  public async renderEditInto(
    container: HTMLElement,
    naddr: string,
    onClose: (pack?: FollowPack) => void
  ): Promise<void> {
    this.currentContainer = container;
    this.formCloseCb = onClose;

    const pack = await this.fetchPackByNaddr(naddr);
    if (!pack) {
      container.innerHTML = `<div class="follow-packs__loading">${_(
        'Pack not found'
      )}</div>`;
      return;
    }

    this.selectedPack = pack;
    this.initEditState(pack);
    this.viewMode = 'edit';
    void this.renderCurrentView();
  }

  /**
   * v2 notes detail ("See Notes"): the manager renders its pack timeline
   * into the given detail element — the object's back action closes it
   * (surface back). Fetch failure renders the error into the detail
   * element.
   */
  public async renderNotesInto(
    container: HTMLElement,
    naddr: string
  ): Promise<void> {
    this.currentContainer = container;

    const pack = await this.fetchPackByNaddr(naddr);
    if (!pack) {
      container.innerHTML = `<div class="follow-packs__loading">${_(
        'Pack not found'
      )}</div>`;
      return;
    }

    this.selectedPack = pack;
    this.viewMode = 'timeline';
    void this.renderCurrentView();
  }

  /**
   * Open a specific pack in a given view mode (called externally via EventBus)
   */
  public async openPackView(
    container: HTMLElement,
    packId: string,
    mode: 'timeline' | 'edit'
  ): Promise<void> {
    this.currentContainer = container;

    if (!this.loaded) {
      container.innerHTML = `<div class="follow-packs__loading pulsate">${_(
        'Loading Follow Packs...'
      )}</div>`;
      await this.fetchPacks();
    }

    const pack = this.packs.find(p => p.id === packId);
    if (!pack) {
      container.innerHTML = `<div class="follow-packs__loading">${_('Pack not found')}</div>`;
      return;
    }

    this.selectedPack = pack;
    this.viewMode = mode;
    if (mode === 'edit') this.initEditState(pack);
    this.renderCurrentView();
  }

  // ===== Fetch =====

  private async fetchPacks(): Promise<void> {
    try {
      const relays = RelayConfig.getInstance().getAggregatorRelays();
      const events = await this.transport.fetch(
        relays,
        [{ kinds: [39089], limit: 50 }],
        8000,
        false,
        'FollowPackMgr'
      );

      this.packs = filterFollowPacks(events.map(e => parseFollowPackEvent(e)));
      this.loaded = true;

      this.systemLogger.info(
        'FollowPacks',
        `Loaded ${this.packs.length} packs`
      );
    } catch {
      this.packs = [];
      this.loaded = true;
    }
  }

  // ===== View Router =====

  private renderCurrentView(): void {
    if (!this.currentContainer) return;

    switch (this.viewMode) {
      case 'grid':
        this.renderGrid();
        break;
      case 'detail':
        if (this.selectedPack) void this.renderDetail(this.selectedPack);
        break;
      case 'timeline':
        if (this.selectedPack) void this.renderTimeline(this.selectedPack);
        break;
      case 'edit':
        if (this.selectedPack)
          void this.renderPackForm('edit', this.selectedPack);
        break;
      case 'create':
        void this.renderPackForm('create', null);
        break;
    }
  }

  // ===== Grid View =====

  private renderGrid(): void {
    const container = this.currentContainer!;
    container.innerHTML = '';

    const wrapper = document.createElement('div');
    wrapper.className = 'follow-packs';

    // Teaser + Create button (only if logged in; v2 hides it — the
    // fv-header's quill action opens the same create state)
    const currentUser = this.authService.getCurrentUser();
    if (currentUser && !this.hideCreateButton) {
      const teaser = document.createElement('div');
      teaser.className = 'follow-packs__teaser';
      teaser.innerHTML = `
        <button class="btn-v2 btn-v2--filled follow-packs__btn-create">${_('Create New Follow Pack')}</button>
      `;
      wrapper.appendChild(teaser);

      teaser
        .querySelector('.follow-packs__btn-create')
        ?.addEventListener('click', () => {
          this.initCreateState();
          this.viewMode = 'create';
          this.renderCurrentView();
        });
    }

    if (this.packs.length === 0) {
      wrapper.innerHTML += `<div class="follow-packs__empty">${_(
        'No follow packs found'
      )}</div>`;
      container.appendChild(wrapper);
      return;
    }

    const grid = document.createElement('div');
    grid.className = 'follow-packs__grid nn-card-grid';

    this.packs.forEach((pack, index) => {
      const card = this.createPackCard(pack, index);
      grid.appendChild(card);
    });

    wrapper.appendChild(grid);
    container.appendChild(wrapper);

    // Load author profiles in background
    void this.loadAuthorProfiles();
  }

  private createPackCard(pack: FollowPack, _index: number): HTMLElement {
    const card = document.createElement('div');
    card.className = 'nn-card';

    const coverHtml = pack.coverImage
      ? `<div class="nn-card__media"><img src="${escapeHtmlAttr(pack.coverImage)}" alt="" loading="lazy" /></div>`
      : '<div class="nn-card__media nn-card__media--empty"></div>';

    card.innerHTML = `
      ${coverHtml}
      <div class="nn-card__content">
        <h3>${escapeHtml(pack.title)}</h3>
        <div class="meta">
          <span class="author" data-pubkey="${pack.authorPubkey}"></span>
          <span>${pack.userPubkeys.length} people</span>
        </div>
        ${
          this.authService.isCurrentUser(pack.authorPubkey)
            ? `<div class="l-row--right"><button class="btn-v2 btn-v2--outline follow-packs__btn-card-share" title="${escapeHtmlAttr(_('Share this pack to your timeline'))}">${_('Share')}</button></div>`
            : ''
        }
      </div>
    `;

    // Set author name
    const authorEl = card.querySelector('.author') as HTMLElement;
    if (authorEl) {
      const npub = hexToNpub(pack.authorPubkey);
      authorEl.textContent = npub ? npubToUsername(npub) : _('Unknown');
    }

    // Share (owner only) — must not trigger the card's open-detail click
    card
      .querySelector('.follow-packs__btn-card-share')
      ?.addEventListener('click', e => {
        e.stopPropagation();
        void this.sharePackToTimeline(pack);
      });

    card.addEventListener('click', () => {
      if (this.onOpenDetail) {
        // v2: routed detail via the surface — the fv-header owns back and
        // scroll-to-top; no in-view swap, no in-view back button.
        this.onOpenDetail(pack);
        return;
      }
      this.selectedPack = pack;
      this.viewMode = 'detail';
      this.renderCurrentView();
    });

    return card;
  }

  private async loadAuthorProfiles(): Promise<void> {
    const pubkeys = [...new Set(this.packs.map(p => p.authorPubkey))];
    const profiles = await this.profileService.getUserProfiles(pubkeys);

    // Update author names in DOM
    const authorEls = this.currentContainer?.querySelectorAll(
      '.author[data-pubkey]'
    );
    authorEls?.forEach(el => {
      const pubkey = (el as HTMLElement).dataset.pubkey;
      if (!pubkey) return;
      const profile = profiles.get(pubkey);
      if (profile) {
        (el as HTMLElement).textContent =
          profile.display_name ||
          profile.name ||
          (el as HTMLElement).textContent ||
          '';
      }
    });
  }

  // ===== Detail View =====

  private async renderDetail(pack: FollowPack): Promise<void> {
    const container = this.currentContainer!;
    container.innerHTML = '';

    const wrapper = document.createElement('div');
    wrapper.className = 'follow-packs';

    const isOwner = this.authService.isCurrentUser(pack.authorPubkey);

    // Header with back button
    const header = document.createElement('div');
    header.className = 'follow-packs__detail-header';

    const coverHtml = pack.coverImage
      ? `<img src="${escapeHtmlAttr(pack.coverImage)}" alt="" class="follow-packs__detail-cover" loading="lazy" />`
      : '';

    header.innerHTML = `
      ${coverHtml}
      <div class="follow-packs__detail-info">
        <div class="l-row--split">
          <h2 class="follow-packs__detail-title">${escapeHtml(pack.title)}</h2>
          ${this.onOpenDetail ? '' : `<button class="btn-v2 btn-v2--outline follow-packs__back-btn">&larr; Back</button>`}
        </div>
        ${pack.description ? `<p class="follow-packs__detail-desc">${escapeHtml(pack.description)}</p>` : ''}
        <div class="follow-packs__detail-meta">
          <span class="follow-packs__detail-author-label">by </span>
          <span class="follow-packs__detail-author-mention"></span>
          <button class="follow-packs__dm-btn btn-v2 btn-v2--circle btn-v2--light" title="${escapeHtmlAttr(_('Send DM'))}">
            <svg width="16" height="16"><use href="#icon-email"/></svg>
          </button>
          <span>${pack.userPubkeys.length} people</span>
        </div>
        <div class="follow-packs__detail-actions l-row--right">
          <button class="btn-v2 btn-v2--filled follow-packs__btn-follow-all">${_('Follow All')}</button>
          <button class="btn-v2 btn-v2--outline follow-packs__btn-see-notes">${_('See Notes')}</button>
          ${isOwner ? `<button class="btn-v2 btn-v2--outline follow-packs__btn-edit">${_('Edit List')}</button>` : ''}
          ${isOwner ? `<button class="btn-v2 btn-v2--outline follow-packs__btn-share" title="${escapeHtmlAttr(_('Share this pack to your timeline'))}">${_('Share in TL')}</button>` : ''}
        </div>
      </div>
    `;

    wrapper.appendChild(header);

    // Back button
    header
      .querySelector('.follow-packs__back-btn')
      ?.addEventListener('click', () => {
        this.viewMode = 'grid';
        this.selectedPack = null;
        this.renderCurrentView();
      });

    // Follow All
    header
      .querySelector('.follow-packs__btn-follow-all')
      ?.addEventListener('click', () => {
        void this.followAll(pack);
      });

    // See Notes
    header
      .querySelector('.follow-packs__btn-see-notes')
      ?.addEventListener('click', () => {
        this.viewMode = 'timeline';
        this.renderCurrentView();
      });

    // Edit List
    header
      .querySelector('.follow-packs__btn-edit')
      ?.addEventListener('click', () => {
        this.initEditState(pack);
        this.viewMode = 'edit';
        this.renderCurrentView();
      });

    // Share in TL (owner only)
    header
      .querySelector('.follow-packs__btn-share')
      ?.addEventListener('click', () => {
        void this.sharePackToTimeline(pack);
      });

    // Member list
    const memberList = document.createElement('div');
    memberList.className = 'follow-packs__members';
    memberList.innerHTML = `<div class="follow-packs__members-loading pulsate">${_(
      'Loading members...'
    )}</div>`;
    wrapper.appendChild(memberList);

    container.appendChild(wrapper);

    // Render author as UserMention
    const authorMentionContainer = header.querySelector(
      '.follow-packs__detail-author-mention'
    ) as HTMLElement;
    if (authorMentionContainer) {
      const profiles = await this.profileService.getUserProfiles([
        pack.authorPubkey,
      ]);
      const profile = profiles.get(pack.authorPubkey);
      const username = profile?.display_name || profile?.name || _('Unknown');
      const avatarUrl = profile?.picture || '';
      authorMentionContainer.innerHTML = renderUserMention(pack.authorPubkey, {
        username,
        avatarUrl,
      });
      setupUserMentionHandlers(authorMentionContainer);
    }

    // DM button → navigate to DM conversation
    header
      .querySelector('.follow-packs__dm-btn')
      ?.addEventListener('click', () => {
        const npub = hexToNpub(pack.authorPubkey);
        if (npub) Router.getInstance().navigate(`/messages/${npub}`);
      });

    // Load member profiles and render list
    await this.loadMembers(pack, memberList);
  }

  private async loadMembers(
    pack: FollowPack,
    memberList: HTMLElement
  ): Promise<void> {
    await renderFollowPackMembers(pack, memberList);
  }

  // ===== Create / Edit Form (shared) =====

  private initEditState(pack: FollowPack): void {
    this.editTitle = pack.title;
    this.editDescription = pack.description;
    this.editCoverImage = pack.coverImage;
    this.editMembers = [...pack.userPubkeys];
  }

  private initCreateState(): void {
    this.editTitle = '';
    this.editDescription = '';
    this.editCoverImage = '';
    this.editMembers = [];
  }

  /**
   * Shared form for Create and Edit.
   * @param mode 'create' or 'edit'
   * @param pack existing pack (edit) or null (create)
   */
  private async renderPackForm(
    mode: 'create' | 'edit',
    pack: FollowPack | null
  ): Promise<void> {
    const container = this.currentContainer!;
    container.innerHTML = '';

    const isCreate = mode === 'create';
    const heading = isCreate ? _('Create Follow Pack') : _('Edit Follow Pack');
    const publishLabel = isCreate
      ? _('Publish Follow Pack')
      : _('Update Follow Pack');

    const wrapper = document.createElement('div');
    wrapper.className = 'follow-packs';

    // Header — the l-row--split molecule pairs the h1 with the duplicated
    // publish action (same handler/state as the bottom one).
    const header = document.createElement('div');
    header.className = 'follow-packs__edit-header l-row--split';
    header.innerHTML = `
      <h1 class="follow-packs__detail-title">${heading}</h1>
      <button class="btn-v2 btn-v2--filled follow-packs__btn-publish">${publishLabel}</button>
    `;
    wrapper.appendChild(header);

    // Form fields
    const form = document.createElement('div');
    form.className = 'follow-packs__edit-form';
    form.innerHTML = `
      <div class="form__row">
        <label>${_('List Name')}</label>
        <input type="text" class="input" data-field="title"
               value="${escapeHtmlAttr(this.editTitle)}" placeholder="${escapeHtmlAttr(_('e.g. Nostr Developers to Follow'))}" />
      </div>
      <div class="form__row">
        <label>${_('Cover Image')}</label>
        <div class="follow-packs__edit-add-row">
          <input type="text" class="input" data-field="coverImage"
                 value="${escapeHtmlAttr(this.editCoverImage)}" placeholder="https://..." />
          <input type="file" accept="image/*" style="display:none" data-cover-file-input />
          <button type="button" class="btn-v2 btn-v2--outline btn-v2--circle follow-packs__edit-add-btn" data-cover-upload title="${escapeHtmlAttr(_('Upload image'))}">
            <svg width="16" height="16"><use href="#icon-upload"/></svg>
          </button>
        </div>
      </div>
      ${
        this.editCoverImage
          ? `
        <div class="follow-packs__edit-preview">
          <img src="${escapeHtmlAttr(this.editCoverImage)}" alt="Cover preview" class="follow-packs__detail-cover" />
        </div>
      `
          : ''
      }
      <div class="form__row">
        <label>${_('Description')}</label>
        <textarea class="textarea" data-field="description"
                  placeholder="${escapeHtmlAttr(_('A description for this follow list...'))}" rows="3">${escapeHtml(this.editDescription)}</textarea>
      </div>
    `;
    wrapper.appendChild(form);

    // Bind form field changes to edit state
    form.querySelectorAll('[data-field]').forEach(el => {
      el.addEventListener('input', () => {
        const field = (el as HTMLElement).dataset.field as
          | 'title'
          | 'description'
          | 'coverImage';
        const value = (el as HTMLInputElement | HTMLTextAreaElement).value;
        if (field === 'title') this.editTitle = value;
        else if (field === 'description') this.editDescription = value;
        else if (field === 'coverImage') {
          this.editCoverImage = value;
          this.updateCoverPreview(wrapper);
        }
      });
    });

    // Cover image upload button
    const coverUploadBtn = form.querySelector(
      '[data-cover-upload]'
    ) as HTMLButtonElement;
    const coverFileInput = form.querySelector(
      '[data-cover-file-input]'
    ) as HTMLInputElement;
    const coverInput = form.querySelector(
      '[data-field="coverImage"]'
    ) as HTMLInputElement;
    if (coverUploadBtn && coverFileInput && coverInput) {
      coverUploadBtn.addEventListener('click', () => coverFileInput.click());
      coverFileInput.addEventListener('change', async () => {
        const file = coverFileInput.files?.[0];
        if (!file) return;
        coverUploadBtn.disabled = true;
        const originalHTML = coverUploadBtn.innerHTML;
        coverUploadBtn.textContent = '...';
        try {
          const mediaApi =
            ModuleLoader.getInstance().getApi<MediaModuleApi>('media');
          if (!mediaApi) {
            ToastService.show(_('Media module not available'), 'error');
            return;
          }
          const result = await mediaApi.uploadFile(file);
          if (result.success && result.url) {
            coverInput.value = result.url;
            this.editCoverImage = result.url;
            this.updateCoverPreview(wrapper);
          }
        } catch {
          ToastService.show(_('Failed to upload image'), 'error');
        }
        coverUploadBtn.disabled = false;
        coverUploadBtn.innerHTML = originalHTML;
        coverFileInput.value = '';
      });
    }

    // Add user section
    const addSection = document.createElement('div');
    addSection.className = 'form__row';

    const addLabel = document.createElement('label');
    addLabel.textContent = _('Add User');
    addSection.appendChild(addLabel);

    const addRow = document.createElement('div');
    addRow.className = 'follow-packs__edit-add-row';

    const { UserSearchInput } = await import(
      '../../components/user-search/UserSearchInput'
    );
    const userSearch = new UserSearchInput({
      placeholder: _('Search by name or paste npub...'),
      onUserSelected: () => {
        addBtn.disabled = false;
      },
      onSelectionCleared: () => {
        addBtn.disabled = true;
      },
    });
    addRow.appendChild(userSearch.getElement());

    const addBtn = document.createElement('button');
    addBtn.className = 'btn-v2 btn-v2--filled follow-packs__edit-add-btn';
    addBtn.textContent = _('Add');
    addBtn.disabled = true;
    addRow.appendChild(addBtn);

    addSection.appendChild(addRow);
    wrapper.appendChild(addSection);

    // Member list
    const membersLabel = document.createElement('h3');
    membersLabel.textContent = _('%s members', String(this.editMembers.length));
    wrapper.appendChild(membersLabel);

    const memberList = document.createElement('div');
    memberList.className = 'follow-packs__members';
    if (this.editMembers.length === 0) {
      memberList.innerHTML = `<div class="follow-packs__empty">${_('No members yet')}</div>`;
    } else {
      memberList.innerHTML = `<div class="follow-packs__members-loading pulsate">${_(
        'Loading members...'
      )}</div>`;
    }
    wrapper.appendChild(memberList);

    // Action buttons
    const actions = document.createElement('div');
    actions.className = 'follow-packs__edit-actions';
    actions.innerHTML = `
      <button class="btn-v2 btn-v2--filled follow-packs__btn-publish">${publishLabel}</button>
    `;
    wrapper.appendChild(actions);

    container.appendChild(wrapper);

    // Add button handler
    addBtn.addEventListener('click', () => {
      const pubkey = userSearch.getSelectedPubkey();
      if (!pubkey) return;

      if (this.editMembers.includes(pubkey)) {
        ToastService.show(_('User is already in this pack'), 'info');
        userSearch.clearSelection();
        addBtn.disabled = true;
        return;
      }

      this.editMembers.push(pubkey);
      userSearch.clearSelection();
      addBtn.disabled = true;
      void this.renderEditMembers(memberList, membersLabel);
    });

    // Publish button handlers — BOTH instances (header duplicate + bottom
    // actions row) share the same handler; publishPack syncs their state.
    wrapper
      .querySelectorAll<HTMLButtonElement>('.follow-packs__btn-publish')
      .forEach(btn =>
        btn.addEventListener('click', async () => {
          await this.publishPack(mode, pack, wrapper);
        })
      );

    // Load existing members (if any)
    if (this.editMembers.length > 0) {
      await this.renderEditMembers(memberList, membersLabel);
    }
  }

  private updateCoverPreview(wrapper: HTMLElement): void {
    const existing = wrapper.querySelector('.follow-packs__edit-preview');
    if (this.editCoverImage) {
      if (existing) {
        (existing.querySelector('img') as HTMLImageElement).src =
          this.editCoverImage;
      } else {
        const preview = document.createElement('div');
        preview.className = 'follow-packs__edit-preview';
        preview.innerHTML = `<img src="${escapeHtmlAttr(this.editCoverImage)}" alt="Cover preview" class="follow-packs__detail-cover" />`;
        const coverField = wrapper
          .querySelector('[data-field="coverImage"]')
          ?.closest('.form__row');
        coverField?.after(preview);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  private async renderEditMembers(
    memberList: HTMLElement,
    membersLabel: HTMLElement
  ): Promise<void> {
    membersLabel.textContent = _('%s members', String(this.editMembers.length));

    if (this.editMembers.length === 0) {
      memberList.innerHTML = `<div class="follow-packs__empty">${_('No members yet')}</div>`;
      return;
    }

    const profiles = await this.profileService.getUserProfiles(
      this.editMembers
    );

    memberList.innerHTML = '';
    const list = document.createElement('div');
    list.className = 'ui-list';

    this.editMembers.forEach(pubkey => {
      const profile = profiles.get(pubkey);
      const npub = hexToNpub(pubkey) || '';
      const name =
        profile?.display_name ||
        profile?.name ||
        npubToUsername(npub) ||
        npub.slice(0, 12);
      const picture = profile?.picture || '';

      const item = document.createElement('div');
      item.className = 'ui-list__item follow-packs__member-item';
      item.dataset.pubkey = pubkey;
      item.innerHTML = `
        <div class="follow-packs__member-content">
          <div class="follow-packs__member-avatar">
            <img class="profile-pic profile-pic--medium" src="${escapeHtmlAttr(picture)}" alt="${escapeHtmlAttr(name)}" />
          </div>
          <div class="follow-packs__member-info">
            <div class="follow-packs__member-name">${escapeHtml(name)}</div>
          </div>
        </div>
        <button class="btn-v2 btn-v2--outline follow-packs__member-action-btn"
                data-pubkey="${pubkey}">${_('Remove')}</button>
      `;

      // Click content → profile
      item
        .querySelector('.follow-packs__member-content')
        ?.addEventListener('click', () => {
          if (npub) Router.getInstance().navigate(`/profile/${npub}`);
        });

      // Remove button
      item
        .querySelector('.follow-packs__member-action-btn')
        ?.addEventListener('click', e => {
          e.stopPropagation();
          this.editMembers = this.editMembers.filter(pk => pk !== pubkey);
          item.remove();
          membersLabel.textContent = _(
            '%s members',
            String(this.editMembers.length)
          );
        });

      list.appendChild(item);
    });

    memberList.appendChild(list);
  }

  /**
   * Publish a new pack (create) or update an existing one (edit).
   * Create generates a new d-tag, edit reuses the existing one.
   */
  private async publishPack(
    mode: 'create' | 'edit',
    pack: FollowPack | null,
    actionsContainer: HTMLElement
  ): Promise<void> {
    const publishBtns = Array.from(
      actionsContainer.querySelectorAll<HTMLButtonElement>(
        '.follow-packs__btn-publish'
      )
    );
    if (publishBtns.length === 0) return;

    if (!this.editTitle.trim()) {
      ToastService.show(_('Pack name is required'), 'error');
      return;
    }

    publishBtns.forEach(btn => {
      btn.disabled = true;
      btn.textContent = _('Publishing...');
    });

    try {
      const currentUser = this.authService.getCurrentUser();
      if (!currentUser) {
        ToastService.show(_('Not logged in'), 'error');
        return;
      }

      // d-tag: reuse for edit, generate for create
      const dTag =
        mode === 'edit' && pack
          ? pack.id
          : `${this.editTitle
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .slice(0, 30)}-${Math.random().toString(36).slice(2, 8)}`;

      const tags: string[][] = [
        ['d', dTag],
        ['title', this.editTitle.trim()],
      ];

      if (this.editDescription.trim()) {
        tags.push(['description', this.editDescription.trim()]);
      }

      if (this.editCoverImage.trim()) {
        tags.push(['image', this.editCoverImage.trim()]);
      }

      // Add all members as p-tags
      this.editMembers.forEach(pubkey => {
        tags.push(['p', pubkey]);
      });

      const unsignedEvent = {
        kind: 39089,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: '',
        pubkey: currentUser.pubkey,
      };

      const signedEvent = await this.authService.signEvent(unsignedEvent);
      if (!signedEvent) {
        ToastService.show(_('Failed to sign event'), 'error');
        this.restorePublishButtons(publishBtns, mode);
        return;
      }

      const writeRelays = RelayConfig.getInstance().getWriteRelays();
      const aggregatorRelays = RelayConfig.getInstance().getAggregatorRelays();
      const publishRelays = [...new Set([...writeRelays, ...aggregatorRelays])];

      await this.transport.publish(publishRelays, signedEvent);

      if (mode === 'edit' && pack) {
        // Update local pack data
        pack.title = this.editTitle.trim();
        pack.description = this.editDescription.trim();
        pack.coverImage = this.editCoverImage.trim();
        pack.userPubkeys = [...this.editMembers];

        ToastService.show(_('Follow Pack updated'), 'success');
        this.systemLogger.info(
          'FollowPacks',
          `Updated pack "${pack.title}" with ${pack.userPubkeys.length} members`
        );

        // v2 edit detail: hand the edited pack to the surface (the routed
        // pack detail replaces the composer) — the legacy in-place render
        // stays for v1.
        if (this.formCloseCb) {
          this.formCloseCb(pack);
          return;
        }

        this.viewMode = 'detail';
      } else {
        // Add to local packs list
        const newPack: FollowPack = {
          id: dTag,
          eventId: signedEvent.id || '',
          title: this.editTitle.trim(),
          description: this.editDescription.trim(),
          coverImage: this.editCoverImage.trim(),
          authorPubkey: currentUser.pubkey,
          createdAt: Math.floor(Date.now() / 1000),
          userPubkeys: [...this.editMembers],
        };
        this.packs.unshift(newPack);

        ToastService.show(_('Follow Pack published'), 'success');
        this.systemLogger.info(
          'FollowPacks',
          `Created pack "${newPack.title}" with ${newPack.userPubkeys.length} members`
        );

        this.selectedPack = newPack;
        this.viewMode = 'detail';

        // v2 create detail: hand the published pack to the surface (the
        // routed pack detail replaces the composer) — the legacy
        // in-place render stays for v1.
        if (this.formCloseCb) {
          this.formCloseCb(newPack);
          return;
        }
      }

      this.renderCurrentView();
    } catch (error) {
      ToastService.show(_('Failed to publish pack'), 'error');
      this.systemLogger.error(
        'FollowPacks',
        `Pack publish failed: ${String(error)}`
      );
      this.restorePublishButtons(publishBtns, mode);
    }
  }

  /** Re-enable + relabel BOTH publish instances (header + bottom row). */
  private restorePublishButtons(
    btns: HTMLButtonElement[],
    mode: 'create' | 'edit'
  ): void {
    btns.forEach(btn => {
      btn.disabled = false;
      btn.textContent =
        mode === 'create' ? _('Publish Follow Pack') : _('Update Follow Pack');
    });
  }

  /**
   * Re-publish the pack's current state (kind 39089, parameterized
   * replaceable) so it surfaces as a fresh card in the home timeline — the
   * same mechanism as the owner-edit auto-post, but without change notes:
   * content is identical to the cached snapshot, so the card renders without
   * diff hint lines. Owner-only.
   */
  private async sharePackToTimeline(pack: FollowPack): Promise<void> {
    if (!this.authService.isCurrentUser(pack.authorPubkey)) {
      ToastService.show(_('Only the pack owner can share this pack'), 'info');
      return;
    }

    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) return;

    try {
      const createdAt = Math.floor(Date.now() / 1000);
      const tags: string[][] = [
        ['d', pack.id],
        ['title', pack.title],
      ];

      if (pack.description) tags.push(['description', pack.description]);
      if (pack.coverImage) tags.push(['image', pack.coverImage]);
      pack.userPubkeys.forEach(pubkey => tags.push(['p', pubkey]));

      const unsignedEvent = {
        kind: 39089,
        created_at: createdAt,
        tags,
        content: '',
        pubkey: currentUser.pubkey,
      };

      const signedEvent = await this.authService.signEvent(unsignedEvent);
      if (!signedEvent) {
        ToastService.show(_('Failed to sign event'), 'error');
        return;
      }

      const writeRelays = RelayConfig.getInstance().getWriteRelays();
      const aggregatorRelays = RelayConfig.getInstance().getAggregatorRelays();
      const publishRelays = [...new Set([...writeRelays, ...aggregatorRelays])];

      await this.transport.publish(publishRelays, signedEvent);

      // Keep the snapshot in sync at the new created_at with NO diff lines —
      // the timeline card then renders without any "what changed" hint.
      setFollowPackSnapshot(pack.authorPubkey, pack.id, {
        ...snapshotFromPack(pack),
        createdAt,
      });

      ToastService.show(_('Follow Pack shared to your timeline'), 'success');
      this.systemLogger.info(
        'FollowPacks',
        `Shared pack "${pack.title}" to the timeline`
      );
    } catch (error) {
      ToastService.show(_('Failed to share pack'), 'error');
      this.systemLogger.error(
        'FollowPacks',
        `Pack share failed: ${String(error)}`
      );
    }
  }

  // ===== Timeline View =====

  private async renderTimeline(pack: FollowPack): Promise<void> {
    const container = this.currentContainer!;
    container.innerHTML = '';

    const wrapper = document.createElement('div');
    wrapper.className = 'follow-packs follow-packs__timeline';

    // Header
    const header = document.createElement('div');
    header.className = 'l-row--split follow-packs__section-header';
    header.innerHTML = `<h1>${_('Timeline of "%s" members', escapeHtml(pack.title))}</h1>`;
    wrapper.appendChild(header);

    // Timeline container
    const timelineContainer = document.createElement('div');
    timelineContainer.className = 'follow-packs__timeline-content';
    timelineContainer.innerHTML = `<div class="pulsate">${_('Loading notes...')}</div>`;
    wrapper.appendChild(timelineContainer);

    container.appendChild(wrapper);

    // Load timeline
    try {
      const timelineApi =
        ModuleLoader.getInstance().getApi<
          import('../../modules/timeline/contracts').TimelineModuleApi
        >('timeline');

      const result = (await timelineApi?.loadInitialFeed({
        followingPubkeys: pack.userPubkeys,
        includeReplies: false,
        timeWindowHours: 24,
      })) ?? { events: [], hasMore: false };

      timelineContainer.innerHTML = '';

      if (result.events.length === 0) {
        timelineContainer.innerHTML = `<div class="follow-packs__empty">${_('No recent notes from this pack')}</div>`;
        return;
      }

      const { NoteUI } = await import('../../components/ui/NoteUI');

      result.events.forEach(event => {
        const noteEl = NoteUI.createNoteElement(event, {
          collapsible: true,
          islFetchStats: true,
          isLoggedIn: !!this.authService.getCurrentUser(),
          depth: 0,
        });
        timelineContainer.appendChild(noteEl);
      });

      this.systemLogger.info(
        'FollowPacks',
        `Timeline: ${result.events.length} notes for "${pack.title}"`
      );
    } catch (error) {
      timelineContainer.innerHTML = `<div class="follow-packs__empty">${_('Failed to load notes')}</div>`;
      this.systemLogger.error(
        'FollowPacks',
        `Timeline load failed: ${String(error)}`
      );
    }
  }

  // ===== Follow All =====

  private async followAll(pack: FollowPack): Promise<void> {
    try {
      const { getFollowItems, setFollowItems } = await import(
        '../../lists/follows'
      );

      const currentFollows = getFollowItems();
      const currentPubkeys = new Set(currentFollows.map(f => f.pubkey));

      const newPubkeys = pack.userPubkeys.filter(pk => !currentPubkeys.has(pk));

      if (newPubkeys.length === 0) {
        ToastService.show(
          _('You already follow everyone in this pack'),
          'info'
        );
        return;
      }

      const now = Math.floor(Date.now() / 1000);
      const newItems = newPubkeys.map(pubkey => ({
        id: pubkey,
        pubkey,
        relay: '',
        addedAt: now,
      }));

      setFollowItems([...currentFollows, ...newItems]);

      ToastService.show(
        _('%s people added to your follows', String(newPubkeys.length)),
        'success'
      );
      this.systemLogger.info(
        'FollowPacks',
        `Follow All: added ${newPubkeys.length} from "${pack.title}"`
      );
    } catch (error) {
      ToastService.show(_('Failed to follow pack members'), 'error');
      this.systemLogger.error(
        'FollowPacks',
        `Follow All failed: ${String(error)}`
      );
    }
  }
}
