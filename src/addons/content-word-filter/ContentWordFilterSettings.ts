/**
 * ContentWordFilterSettings
 * Settings UI for the content word filter addon — v1 ONLY.
 * Renders a Switch (enable/disable) + word management (input + list).
 * v2 has no switch: "enabled" is the object's unhidden state (the
 * hidden store drives the machinery flag), so WordFilterAddonView
 * mounts the word manager directly there.
 *
 * @used-by AddonsView (v1: mounted in settings zone + content zone)
 */

import { SettingsSection } from '../../components/settings/SettingsSection';
import { Switch } from '../../components/ui/Switch';
import { ToastService } from '../../services/ToastService';
import { TypedEventBus } from '../../core/TypedEventBus';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { _ } from '../../i18n';
import {
  isContentWordFilterEnabled,
  setContentWordFilterEnabled,
  getFilterWords,
  setFilterWords,
} from './index';

export class ContentWordFilterSettings extends SettingsSection {
  private enableSwitch: Switch | null = null;

  constructor() {
    super('content-word-filter-settings');
  }

  public mount(parentContainer: HTMLElement): void {
    const contentContainer = this.getContentContainer(parentContainer);
    if (!contentContainer) return;

    const enabled = isContentWordFilterEnabled();

    this.enableSwitch = new Switch({
      label: '',
      checked: enabled,
      onChange: checked => {
        setContentWordFilterEnabled(checked);
        // Emit the uniform AddonLoader toggle event (id matches ADDON_REGISTRY).
        // Also emit the legacy event so existing listeners (WordFilterAddonView)
        // keep working.
        const bus = TypedEventBus.getInstance();
        bus.emit('wordfilter:addon-toggle', { enabled: checked });
        bus.emit('content-word-filter:toggle', { enabled: checked });
        ToastService.show(
          checked
            ? _('%s enabled', _('Word Filter'))
            : _('%s disabled', _('Word Filter')),
          'success'
        );
      },
    });

    const switchWrapper = document.createElement('div');
    switchWrapper.innerHTML = `
      <div class="setting">
        <span class="setting__label">${_('Enable Word Filter')}</span>
        <div class="setting__control">${this.enableSwitch.render()}</div>
        <p class="setting__desc">${_('Hide notes containing specific words from all timelines. Manage your blocked words below.')}</p>
      </div>
    `;
    contentContainer.appendChild(switchWrapper);
    this.enableSwitch.setupEventListeners(switchWrapper);
  }

  public unmount(): void {
    this.enableSwitch = null;
  }
}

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
    <div class="form__row form__row--oneline" style="margin-bottom: calc(var(--gap, 1rem) / 2)">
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
            <button class="btn-v2 btn-v2--filled btn-v2--danger" data-action="remove-word" data-word="${escapeHtmlAttr(word)}">${_('Remove')}</button>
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
