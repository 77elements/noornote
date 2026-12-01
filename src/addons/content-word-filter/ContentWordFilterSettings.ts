/**
 * Word Filter object UI — the word management zone (input + filter-word
 * list) mounted by WordFilterAddonView.
 *
 * v2: no enable switch (v1 relic) — "enabled" is the object's unhidden
 * state (the hidden store drives the machinery flag); the view mounts the
 * word manager unconditionally. The flag survives only as machinery state
 * (isWordFilterAutoLoaded = always-on reason when words are configured).
 */

import { ToastService } from '../../services/ToastService';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { _ } from '../../i18n';
import { getFilterWords, setFilterWords } from './index';

/**
 * Mount the word management UI into the content zone of AddonsView.
 * Renders an input + add button, and a list of current filter words with remove buttons.
 */
export function mountWordFilterContent(contentEl: HTMLElement): void {
  renderWordList(contentEl);
  bindInputHandler(contentEl);
}

function renderWordList(contentEl: HTMLElement): void {
  const words = getFilterWords();

  contentEl.innerHTML = `
    <div class="input-add-row">
      <input type="text" class="input" placeholder="${_('Enter word to filter')}" data-action="word-input" />
      <button class="btn-v2 btn-v2--filled" data-action="add-word">${_('Add')}</button>
    </div>
    ${
      words.length > 0
        ? `
      <div class="ui-list">
        ${words
          .map(
            word => `
          <div class="ui-list__item" style="display: grid; grid-auto-flow: column; grid-auto-columns: auto; justify-content: space-between; align-items: center;">
            <span>${escapeHtml(word)}</span>
            <button class="btn-v2 btn-v2--filled" data-action="remove-word" data-word="${escapeHtmlAttr(word)}">${_('Remove')}</button>
          </div>
        `
          )
          .join('')}
      </div>
    `
        : `<p class="muted">${_('No filter words yet.')}</p>`
    }
  `;

  // Bind remove handlers
  contentEl.querySelectorAll('[data-action="remove-word"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const word = (btn as HTMLElement).dataset.word;
      if (!word) return;
      const updated = getFilterWords().filter(w => w !== word);
      setFilterWords(updated);
      ToastService.show(_('Removed "%s" from filter', word), 'success');
      renderWordList(contentEl);
      bindInputHandler(contentEl);
    });
  });
}

function bindInputHandler(contentEl: HTMLElement): void {
  const input = contentEl.querySelector(
    '[data-action="word-input"]'
  ) as HTMLInputElement;
  const addBtn = contentEl.querySelector('[data-action="add-word"]');
  if (!input || !addBtn) return;

  const addWord = () => {
    const word = input.value.trim().toLowerCase();
    if (!word) return;

    const current = getFilterWords();
    if (current.includes(word)) {
      ToastService.show(
        _('"%s" is already in the filter list', word),
        'warning'
      );
      input.value = '';
      return;
    }

    setFilterWords([...current, word]);
    input.value = '';
    ToastService.show(_('Added "%s" to filter', word), 'success');
    renderWordList(contentEl);
    bindInputHandler(contentEl);
  };

  addBtn.addEventListener('click', addWord);
  input.addEventListener('keypress', e => {
    if (e.key === 'Enter') addWord();
  });
}
