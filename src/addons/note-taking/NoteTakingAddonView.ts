/**
 * NoteTakingAddonView - settings page + inline board (route `/note-taking`).
 *
 * v2 Focus UI: on-demand object — the object's presence IS the
 * activation (no enable switch; the addon loads on enter and releases
 * on leave). Always-on while a note's reminder still
 * lies in the future (isNoteTakingAutoLoaded — the reminder scheduler
 * must keep running to fire it).
 */

import { View } from '../../components/views/View';
import { Switch } from '../../components/ui/Switch';
import { AuthService } from '../../services/AuthService';
import { AddonLoader } from '../AddonLoader';
import { isNoteTakingAutoLoaded } from './index';
import { NoteTakingView } from './NoteTakingView';
import { _ } from '../../i18n';

export class NoteTakingAddonView extends View {
  private container: HTMLElement;
  private enableSwitch: Switch | null = null;
  private board: NoteTakingView | null = null;

  constructor() {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-note-taking';
    // v2 on-demand: the object loads the addon regardless of the stored
    // preference — the board renders either way. Released in destroy().
    void AddonLoader.getInstance().ensureLoaded('note-taking');
    this.render();
  }

  private render(): void {
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Note taking')}</h1>
        <div data-addon-content="note-board"></div>
      </div>
    `;
    this.enableSwitch?.setupEventListeners(this.container);
    this.renderBoard();
  }

  /** Mount the board inline when enabled; tear it down when disabled. */
  private renderBoard(): void {
    const slot = this.container.querySelector(
      '[data-addon-content="note-board"]'
    ) as HTMLElement | null;
    if (!slot) return;

    const npub = AuthService.getInstance().getCurrentUser()?.npub ?? '';
    // v2 on-demand: the object shows the board regardless of the stored
    // preference (the object's presence is the activation).
    const shouldShow = !!npub;

    if (!shouldShow) {
      this.board?.destroy();
      this.board = null;
      slot.innerHTML = '';
      return;
    }

    if (this.board) return; // already mounted
    this.board = new NoteTakingView(npub);
    slot.appendChild(this.board.getElement());
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.board?.destroy();
    this.board = null;
    this.enableSwitch?.destroy();
    this.enableSwitch = null;
    this.container.innerHTML = '';
    // v2 on-demand release: unload after the object is left — unless a
    // note's reminder still lies in the future (the scheduler's always-on
    // reason, isNoteTakingAutoLoaded).
    if (!isNoteTakingAutoLoaded()) {
      void AddonLoader.getInstance().deactivateOnDemand('note-taking');
    }
  }
}
