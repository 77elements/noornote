// @vitest-environment jsdom
/**
 * Regression tests for the NoteProcessor memo cache vs. mention placeholders.
 *
 * The memo bakes the fully rendered HTML into the cached ProcessedNote. When
 * a note was first processed before its mentioned profiles were resolvable,
 * the cached HTML contains `data-mention data-loading` chips — and a memo hit
 * never re-runs processContent, so nothing re-arms the profile subscription
 * and the chip stays stuck on "…" for the view's lifetime (seen live: opening
 * a note from the notifications list rendered the placeholder forever).
 * Notes with pending placeholders must be re-processed instead.
 */

import { describe, it, expect, vi } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

const state = vi.hoisted(() => ({ processCalls: 0, html: '<p>resolved</p>' }));

vi.mock('../../../services/ContentProcessor', () => ({
  ContentProcessor: {
    getInstance: () => ({
      processContent: (text: string) => makeResult(text),
      processContentWithTags: (text: string) => makeResult(text),
      getNonBlockingProfile: () => null,
    }),
  },
}));

function makeResult(text: string) {
  state.processCalls++;
  return {
    text,
    html: state.html,
    media: [],
    links: [],
    hashtags: [],
    quotedReferences: [],
    bolt11Invoices: [],
  };
}

vi.mock('../../../services/UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({ getUsername: () => null }),
  },
}));
vi.mock('../../../services/AuthService', () => ({
  AuthService: {
    getInstance: () => ({ getCurrentUser: () => null }),
  },
}));

import { NoteProcessor } from './NoteProcessor';

function makeTextEvent(id: string): NostrEvent {
  return {
    id,
    pubkey: 'd'.repeat(64),
    created_at: 1786701173,
    kind: 1,
    tags: [],
    content: 'hello',
    sig: 'e'.repeat(128),
  } as unknown as NostrEvent;
}

describe('NoteProcessor memo vs. pending mention placeholders', () => {
  it('re-processes a memoized note whose HTML still has data-loading chips', () => {
    const event = makeTextEvent('a'.repeat(64));
    state.processCalls = 0;
    state.html =
      '<a href="/profile/npub1x" data-mention data-loading class="mention-link">...</a>';

    // First pass: profile unresolvable → placeholder HTML gets memoized.
    const first = NoteProcessor.process(event);
    expect(state.processCalls).toBe(1);
    expect(first.content.html).toContain('data-mention data-loading');

    // Second pass: the memo entry is stale (placeholder baked in) → the note
    // must be re-processed, not served from the memo.
    state.html = '<p>resolved</p>';
    const second = NoteProcessor.process(event);
    expect(state.processCalls).toBe(2);
    expect(second.content.html).not.toContain('data-mention data-loading');

    // Third pass: clean HTML now → served from the memo, no re-processing.
    const third = NoteProcessor.process(event);
    expect(state.processCalls).toBe(2);
    expect(third.content.html).toBe('<p>resolved</p>');
  });
});
