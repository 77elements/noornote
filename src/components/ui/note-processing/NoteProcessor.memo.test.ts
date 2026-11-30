// @vitest-environment jsdom
/**
 * Memo-cache semantics for NoteProcessor.
 *
 * The memo bakes the fully rendered HTML into the cached ProcessedNote —
 * including mention chips that were placeholders at process time
 * (`data-mention data-loading`). That is SAFE now: the MentionChipRegistry
 * hydrates every inserted chip via a UPS subscription regardless of render
 * path (the old point fix re-processed placeholder notes on every memo hit,
 * wasting the memo's purpose). This test pins the memo contract: process
 * once, serve from cache afterwards — placeholder HTML included.
 */

import { describe, it, expect, vi } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';

const state = vi.hoisted(() => ({ processCalls: 0, html: '<p>x</p>' }));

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

describe('NoteProcessor memo', () => {
  it('serves placeholder-bearing HTML from the memo — hydration covers it', () => {
    const event = makeTextEvent('a'.repeat(64));
    state.processCalls = 0;
    state.html =
      '<a href="/profile/npub1x" data-mention data-loading class="mention-link">...</a>';

    // First pass: profile unresolvable → placeholder HTML gets memoized.
    const first = NoteProcessor.process(event);
    expect(state.processCalls).toBe(1);
    expect(first.content.html).toContain('data-mention data-loading');

    // Second pass: served from the memo (single processing — the chip
    // placeholder is fixed post-render by the MentionChipRegistry, NOT by
    // re-processing the note).
    const second = NoteProcessor.process(event);
    expect(state.processCalls).toBe(1);
    expect(second.content.html).toContain('data-mention data-loading');
  });

  it('memo hits do not re-process the note', () => {
    const event = makeTextEvent('c'.repeat(64));
    state.processCalls = 0;
    state.html = '<p>clean</p>';

    NoteProcessor.process(event);
    NoteProcessor.process(event);
    expect(state.processCalls).toBe(1);
  });
});
