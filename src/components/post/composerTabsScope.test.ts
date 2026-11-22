// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';

/**
 * Regression test: TABS_SCOPE must stay an :is()-wrapped selector list.
 * Consumers compose descendant queries onto it (`${TABS_SCOPE} [data-tab]`,
 * `[data-tab="drafts"]`, `[data-textarea]`); with a bare comma list the
 * descendant combinator binds only to the LAST entry, so the earlier homes
 * matched as THEMSELVES — the composer div carried the tabs click listener
 * (a textarea tap bubbled into switchTab(undefined) → preview pane), the
 * tab buttons never got listeners (tabs dead) and the drafts-badge query
 * returned the composer div (innerHTML wipe on draft save).
 */

import { TABS_SCOPE } from './composerTabsScope';

const THREE_HOMES_FIXTURE = `
  <div class="new-note-view">
    <div class="post-note-composer">
      <div class="post-note-header">
        <div class="tabs">
          <button class="tab" data-tab="edit">Edit</button>
          <button class="tab" data-tab="preview">Preview</button>
          <button class="tab" data-tab="drafts">Drafts</button>
        </div>
      </div>
    </div>
  </div>
  <div class="fv-header">
    <div class="tabs">
      <button class="tab" data-tab="edit">Edit</button>
      <button class="tab" data-tab="preview">Preview</button>
      <button class="tab" data-tab="drafts">Drafts</button>
    </div>
  </div>
  <div class="focus-content-header">
    <div class="tabs">
      <button class="tab" data-tab="edit">Edit</button>
      <button class="tab" data-tab="preview">Preview</button>
      <button class="tab" data-tab="drafts">Drafts</button>
    </div>
  </div>
`;

describe('TABS_SCOPE composition', () => {
  it('descendant queries reach the tab buttons in all three homes', () => {
    document.body.innerHTML = THREE_HOMES_FIXTURE;

    // Event-handler wiring + setComposerActiveTab composition.
    expect(document.querySelectorAll(`${TABS_SCOPE} [data-tab]`).length).toBe(
      9
    );
    // saveComposerDraft composition (textarea stays in the composer).
    expect(
      document.querySelectorAll(`${TABS_SCOPE} [data-textarea]`).length
    ).toBe(0);
  });

  it('never matches the containers themselves (bare-list regression)', () => {
    document.body.innerHTML = THREE_HOMES_FIXTURE;

    const matched = [...document.querySelectorAll(`${TABS_SCOPE} [data-tab]`)];
    const composer = document.querySelector(
      '.new-note-view .post-note-composer'
    );
    expect(composer).not.toBeNull();
    expect(matched).not.toContain(composer);
    document.querySelectorAll('.tabs').forEach(container => {
      expect(matched).not.toContain(container);
    });
  });

  it('resolves the drafts badge button (updateComposerDraftsBadge path)', () => {
    document.body.innerHTML = THREE_HOMES_FIXTURE;

    const badge = document.querySelector(`${TABS_SCOPE} [data-tab="drafts"]`);
    expect(badge?.getAttribute('data-tab')).toBe('drafts');
  });
});
