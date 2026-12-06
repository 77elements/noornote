import { View } from '../../components/views/View';
import { FollowPackManager } from './FollowPackManager';
import type { FollowPack } from '../../helpers/parseFollowPack';
import { _ } from '../../i18n';

export class FollowPacksView extends View {
  private container: HTMLElement;
  private contentEl: HTMLElement | null = null;
  private manager: FollowPackManager | null = null;
  /** v2: routed detail open (surface-wired, fv-header chrome). */
  private readonly onOpenDetail: ((pack: FollowPack) => void) | undefined;
  /** v2: the fv-header quill owns the create affordance. */
  private readonly hideCreateButton: boolean;

  constructor(opts?: {
    onOpenDetail?: (pack: FollowPack) => void;
    hideCreateButton?: boolean;
  }) {
    super();
    this.onOpenDetail = opts?.onOpenDetail;
    this.hideCreateButton = opts?.hideCreateButton ?? false;
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-follow-packs';
    // v2: NO Enable switch — "enabled" IS the unhidden state (the hidden
    // store drives the machinery flag via applyDomainShutdown/
    // reconcileDomainShutdown). The object shows only the pack list.
    // v1 keeps the classic switch (the addon's master control there).
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Follow Packs')}</h1>
        <div data-addon-content="follow-packs"></div>
      </div>
    `;

    this.contentEl = this.container.querySelector(
      '[data-addon-content="follow-packs"]'
    ) as HTMLElement;

    // Unhidden object = the addon is active: the pack list mounts
    // unconditionally (no enable gate, no toggle subscription).
    this.mountContent();
  }

  private mountContent(): void {
    if (!this.contentEl || this.contentEl.childElementCount > 0) return;
    this.manager = new FollowPackManager(
      this.contentEl,
      this.onOpenDetail,
      this.hideCreateButton
    );
    void this.manager.renderListTab(this.contentEl);
  }

  /**
   * v2 create detail (the fv-header quill's composer — same pattern as
   * the article editor): the manager renders its create form into the
   * detail element; Cancel/publish call `onClose` (undefined pack =
   * cancelled, a published pack is handed over for the routed detail).
   * destroy() re-renders the grid into the list container before the
   * frame swaps the list back. Structural SurfaceViewHandle — the addon
   * stays free of shell imports.
   */
  public createDetailView(onClose: (pack?: FollowPack) => void): {
    getElement(): HTMLElement;
    destroy(): void;
  } {
    const manager = this.manager;
    if (!manager) throw new Error('follow-packs list not mounted');
    const el = document.createElement('div');
    el.className =
      'view-content view-content--addon view-content--addon-follow-packs';
    manager.renderCreateInto(el, onClose);
    return {
      getElement: () => el,
      destroy: () => manager.detachDetailView(),
    };
  }

  /**
   * v2 pack detail variants from the surface seam (the marketplace
   * edit-listing pattern): 'edit' renders the composer in edit mode
   * (Cancel/publish → `onClose`, the edited pack handed over), 'notes'
   * renders the pack timeline (closed via the object's back action).
   * destroy() detaches the grid back into the list container before the
   * frame swaps it in.
   */
  public createPackDetailView(
    mode: 'edit' | 'notes',
    naddr: string,
    onClose: (pack?: FollowPack) => void
  ): {
    getElement(): HTMLElement;
    destroy(): void;
  } {
    const manager = this.manager;
    if (!manager) throw new Error('follow-packs list not mounted');
    const el = document.createElement('div');
    el.className =
      'view-content view-content--addon view-content--addon-follow-packs';
    if (mode === 'edit') void manager.renderEditInto(el, naddr, onClose);
    else void manager.renderNotesInto(el, naddr);
    return {
      getElement: () => el,
      destroy: () => manager.detachDetailView(),
    };
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.manager = null;
    this.container.innerHTML = '';
    this.contentEl = null;
  }
}
