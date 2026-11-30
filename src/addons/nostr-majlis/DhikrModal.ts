/**
 * DhikrModal - the shared create/commit/edit modal for Community Dhikr (M3).
 *
 * mode 'create': enter dhikr phrase + target count + optional description.
 * mode 'commit': the round's fields are shown read-only (locked, even for the author) and a
 *   single "your count" field is added; submitting adds to the round's pot.
 * mode 'edit' (admin moderation): the round's fields are pre-filled and editable; submitting stores
 *   them as an admin override (the original author's event is never modified).
 * Publishing goes through DhikrService → the two hardcoded dhikr relays only. Those relays are
 * write-restricted, so a note tells the user they need an account on one of them.
 */

import { ModalService } from '../../services/ModalService';
import { ToastService } from '../../services/ToastService';
import { AuthGuard } from '../../services/AuthGuard';
import { escapeHtml } from '../../helpers/escapeHtml';
import { AddonLoader } from '../AddonLoader';
import type { NostrMajlisRuntime } from './runtime';
import type { DhikrRound } from './dhikr';
import { _ } from '../../i18n';

/** Raw English (translated at use site — module const may not call _()). */
const ACCOUNT_HINT =
  'You need an account on noornode.nostr1.com or bitcoinmajlis.nostr1.com to post here.';

type DhikrMode = 'create' | 'commit' | 'edit';

export class DhikrModal {
  private submitting = false;

  constructor(
    private mode: DhikrMode,
    private round?: DhikrRound
  ) {}

  private service() {
    return (
      AddonLoader.getInstance().getRuntime<NostrMajlisRuntime>('nostr-majlis')
        ?.dhikr ?? null
    );
  }

  open(): void {
    const content = document.createElement('div');
    content.className = 'dhikr-modal';
    const hint = `<p class="setting__desc">${_(ACCOUNT_HINT)}</p>`;

    if (this.mode === 'create' || this.mode === 'edit') {
      const r = this.round; // present in edit mode, absent in create mode
      const submitLabel =
        this.mode === 'edit' ? _('Save changes') : _('Create new dhikr');
      content.innerHTML = `
        <div class="form__row"><label class="setting__label" for="dk-phrase">${_('Dhikr')}</label>
          <input id="dk-phrase" class="input" type="text" placeholder="${_('e.g. Alhamdulillah')}" maxlength="100" value="${r ? escapeHtml(r.phrase) : ''}"></div>
        <div class="form__row"><label class="setting__label" for="dk-goal">${_('Count')}</label>
          <input id="dk-goal" class="input" type="number" min="1" placeholder="${_('e.g. 10000')}" value="${r ? r.goal : ''}"></div>
        <div class="form__row"><label class="setting__label" for="dk-desc">${_('Description (optional)')}</label>
          <textarea id="dk-desc" class="input" rows="2" maxlength="280">${r ? escapeHtml(r.description) : ''}</textarea></div>
        ${hint}
        <div class="l-row--right"><button class="btn-v2 btn-v2--outline" data-action="cancel">${_('Cancel')}</button><button class="btn-v2 btn-v2--filled" data-action="submit"><span class="btn__text">${submitLabel}</span><span class="btn__loading pulsate"><svg aria-hidden="true"><use href="#icon-spinner"/></svg>${_('Sending…')}</span></button></div>
      `;
    } else {
      const r = this.round!;
      content.innerHTML = `
        <div class="form__row"><label class="setting__label">${_('Dhikr')}</label>
          <input class="input" type="text" value="${escapeHtml(r.phrase)}" disabled></div>
        <div class="form__row"><label class="setting__label">${_('Count')}</label>
          <input class="input" type="number" value="${r.goal}" disabled></div>
        ${
          r.description
            ? `<div class="form__row"><label class="setting__label">${_('Description')}</label>
          <textarea class="input" rows="2" disabled>${escapeHtml(r.description)}</textarea></div>`
            : ''
        }
        <div class="form__row"><label class="setting__label" for="dk-amount">${_('Your count')}</label>
          <input id="dk-amount" class="input" type="number" min="1" placeholder="${_('e.g. 100')}"></div>
        ${hint}
        <div class="l-row--right"><button class="btn-v2 btn-v2--outline" data-action="cancel">${_('Cancel')}</button><button class="btn-v2 btn-v2--filled" data-action="submit"><span class="btn__text">${_('Submit')}</span><span class="btn__loading pulsate"><svg aria-hidden="true"><use href="#icon-spinner"/></svg>${_('Sending…')}</span></button></div>
      `;
    }

    ModalService.getInstance().show({
      title: this.titleFor(),
      content,
    });
    content
      .querySelector('[data-action="cancel"]')
      ?.addEventListener('click', () => ModalService.getInstance().hide());
    content
      .querySelector('[data-action="submit"]')
      ?.addEventListener('click', () => void this.submit(content));
  }

  private titleFor(): string {
    if (this.mode === 'create') return _('Create new dhikr');
    if (this.mode === 'edit') return _('Edit dhikr');
    return _('Commit to this dhikr');
  }

  private authGuardLabel(): string {
    if (this.mode === 'create') return _('create a dhikr');
    if (this.mode === 'edit') return _('edit a dhikr');
    return _('commit to a dhikr');
  }

  private async submit(content: HTMLElement): Promise<void> {
    if (this.submitting) return;
    const svc = this.service();
    if (!svc) {
      ToastService.show(_('Community Dhikr is not available'), 'error');
      return;
    }
    if (!AuthGuard.requireAuth(this.authGuardLabel())) return;

    const btn = content.querySelector(
      '[data-action="submit"]'
    ) as HTMLButtonElement | null;
    // The .btn-v2--processing class owns the text↔loading swap (SCSS);
    // the label span stays intact for the rollback path.
    const setBusy = (busy: boolean) => {
      if (!btn) return;
      btn.disabled = busy;
      btn.classList.toggle('btn-v2--processing', busy);
    };
    this.submitting = true;
    setBusy(true);

    try {
      if (this.mode === 'create' || this.mode === 'edit') {
        const phrase = (
          content.querySelector('#dk-phrase') as HTMLInputElement
        ).value.trim();
        const goal = parseInt(
          (content.querySelector('#dk-goal') as HTMLInputElement).value,
          10
        );
        const description = (
          content.querySelector('#dk-desc') as HTMLTextAreaElement
        ).value.trim();
        if (!phrase) {
          ToastService.show(_('Enter a dhikr'), 'error');
          return;
        }
        if (!Number.isFinite(goal) || goal <= 0) {
          ToastService.show(_('Enter a valid count'), 'error');
          return;
        }
        if (this.mode === 'edit') {
          await svc.editRound(this.round!, { phrase, goal, description });
          ToastService.show(_('Dhikr updated'), 'success');
        } else {
          await svc.publishRound(phrase, goal, description);
          ToastService.show(_('Dhikr created'), 'success');
        }
      } else {
        const amount = parseInt(
          (content.querySelector('#dk-amount') as HTMLInputElement).value,
          10
        );
        if (!Number.isFinite(amount) || amount <= 0) {
          ToastService.show(_('Enter a valid count'), 'error');
          return;
        }
        await svc.commit(this.round!, amount);
        ToastService.show(_('Your dhikr was submitted'), 'success');
      }
      ModalService.getInstance().hide();
    } catch {
      ToastService.show(_('Could not publish to the dhikr relays'), 'error');
    } finally {
      this.submitting = false;
      setBusy(false); // harmless if the modal already closed
    }
  }
}
