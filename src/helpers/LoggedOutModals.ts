/**
 * LoggedOutModals
 * Humorous modals shown when logged-out users try to interact with notes
 * Each reaction type has a unique message + CTA to create account or login
 */

import { ModalService } from '../services/ModalService';
import { Router } from '../services/Router';
import { _ } from '../i18n';

const POST_LOGIN_REDIRECT_KEY = 'noornote_post_login_redirect';

export interface LoggedOutModalOptions {
  /** URL to navigate to after a successful login. Stored in sessionStorage
   *  and consumed by PostLoginService — works for both the in-place NIP-07
   *  flow (Alby popup) and the /login redirect fallback (Bunker, etc.). */
  postLoginAction?: string;
}

const MODAL_MESSAGES: Record<string, { icon: string; text: string }> = {
  like: {
    icon: '💜',
    text: "You could shower this note with a thousand emojis, but you'll need an account first.", // i18n-ok (translated at use site: _(msg.text))
  },
  zap: {
    icon: '⚡',
    text: "Real money for real posts. Set up an account and a wallet, and you're in business.", // i18n-ok (translated at use site: _(msg.text))
  },
  repost: {
    icon: '🔁',
    text: 'Spreading the word? Love the energy. Just need you to log in first.', // i18n-ok (translated at use site: _(msg.text))
  },
  reply: {
    icon: '💬',
    text: "Got something to say? We're all ears - right after you create an account.", // i18n-ok (translated at use site: _(msg.text))
  },
  bookmark: {
    icon: '🔖',
    text: "Want to save this for later? Create an account and it's yours forever.", // i18n-ok (translated at use site: _(msg.text))
  },
  dm: {
    icon: '✉️',
    text: "Want to drop them a private message? Encrypted, peer-to-peer, but you'll need a key first.", // i18n-ok (translated at use site: _(msg.text))
  },
};

/**
 * Show a humorous modal for a specific reaction type when user is not logged in
 */
export function showLoggedOutReactionModal(
  reactionType: string,
  opts: LoggedOutModalOptions = {}
): void {
  const modalService = ModalService.getInstance();
  const router = Router.getInstance();
  const msg = MODAL_MESSAGES[reactionType] ?? MODAL_MESSAGES['like']!;

  const content = document.createElement('div');
  content.className = 'logged-out-modal';
  content.innerHTML = `
    <div class="logged-out-modal__icon">${msg.icon}</div>
    <p class="logged-out-modal__text">${_(msg.text)}</p>
    <div class="logged-out-modal__actions">
      <button class="btn-v2 btn-v2--filled logged-out-modal__create">${_('Create my account')}</button>
      <button class="btn-v2 btn-v2--outline logged-out-modal__login">${_('I already have a key')}</button>
    </div>
    <p class="logged-out-modal__note">${_('Ready in 2 minutes. No email. No phone number.')}</p>
  `;

  const stashRedirect = (): void => {
    if (opts.postLoginAction) {
      sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, opts.postLoginAction);
    }
  };

  content
    .querySelector('.logged-out-modal__create')
    ?.addEventListener('click', async () => {
      modalService.hide();
      stashRedirect();
      // The wizard is modal-based (mounted in document.body via ModalService) —
      // it works fine in public-view too, no MainLayout required.
      const { AccountSetupWizard } = await import(
        '../components/onboarding/AccountSetupWizard'
      );
      const wizard = new AccountSetupWizard();
      wizard.show();
    });

  content
    .querySelector('.logged-out-modal__login')
    ?.addEventListener('click', async () => {
      modalService.hide();
      stashRedirect();

      router.navigate('/login');
    });

  modalService.show({
    title: '',
    content,
    width: '420px',
  });
}

/**
 * Literal anchors — MODAL_MESSAGES texts are data (extractor can't see
 * them); these unused `_()` calls register every text in the catalog.
 */
export function loggedOutModalAnchors(): string[] {
  return [
    _(
      "You could shower this note with a thousand emojis, but you'll need an account first."
    ),
    _(
      "Real money for real posts. Set up an account and a wallet, and you're in business."
    ),
    _('Spreading the word? Love the energy. Just need you to log in first.'),
    _(
      "Got something to say? We're all ears - right after you create an account."
    ),
    _("Want to save this for later? Create an account and it's yours forever."),
    _(
      "Want to drop them a private message? Encrypted, peer-to-peer, but you'll need a key first."
    ),
  ];
}
