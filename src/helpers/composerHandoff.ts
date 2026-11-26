/**
 * One-shot handoff for pre-filled composer opens (initial content, NIP-84
 * highlight source, reply parent). The v2 Focus UI opens the composers as
 * flat views with their own URLs — navigation there cannot carry a payload,
 * so the caller stashes the request here and the composer view consumes
 * it on mount (in-memory, consumed exactly once).
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { encodeNaddr } from '../services/NostrToolsAdapter';
import { encodeNeventWithHints } from './encodeNeventWithHints';
import { delegateToFocusUi } from './focusUiNavigation';

/** NIP-84 highlight request: the selected text passage (verbatim quote of
 *  the source) + the source event being highlighted. */
export interface HighlightSource {
  /** The selected text passage (verbatim quote of source) */
  selectedText: string;
  /** The source event being highlighted */
  event: NostrEvent;
}

export interface PendingReplyParent {
  /** Canonical parent reference as carried in the URL (nevent / naddr / hex). */
  ref: string;
  /** Prefetched parent event (instant open — no cache/fetch roundtrip). */
  event?: NostrEvent;
}

export interface PendingComposerRequest {
  initialContent?: string;
  highlightSource?: HighlightSource;
  /**
   * Quote-ref prefill: focus the textarea and park the cursor at the
   * very start — the prefill already carries the 2-line gap above the
   * reference, so the comment goes on top without the manual
   * click-cursor-Enter dance.
   */
  cursorAtStart?: boolean;
  /** Reply-composer request (the flat reply view consumes it). */
  replyParent?: PendingReplyParent;
}

let pending: PendingComposerRequest | null = null;

/** Stash a composer request for the next composer mount. */
export function setPendingComposerRequest(req: PendingComposerRequest): void {
  pending = req;
}

/** Consume the stashed request (returns null when none is pending). */
export function takePendingComposerRequest(): PendingComposerRequest | null {
  const req = pending;
  pending = null;
  return req;
}

/**
 * Canonical URL ref for a reply parent: events with an id (notes, zap
 * receipts, …) encode as nevent with relay hints; addressable events
 * (articles, listings) as naddr. Non-encodable input passes through —
 * hex ids are valid refs (decodeEventReference handles them).
 */
function canonicalReplyRef(fallback: string, event?: NostrEvent): string {
  if (!event) return fallback;
  try {
    const dTag = event.tags.find(tag => tag[0] === 'd')?.[1];
    if (
      event.kind !== undefined &&
      event.kind >= 30000 &&
      event.kind <= 39999 &&
      dTag
    ) {
      return encodeNaddr({
        pubkey: event.pubkey,
        kind: event.kind,
        identifier: dTag,
      });
    }
    if (event.id) return encodeNeventWithHints(event);
  } catch {
    // Encoding failed — fall through to the caller's ref.
  }
  return fallback;
}

/**
 * Open the note composer with an optional prefill/highlight request.
 * Stashes the request and opens the flat composer view via the focus
 * navigation seam (/timeline/new-note).
 */
export function openNoteComposer(
  request: string | PendingComposerRequest = {}
): void {
  if (typeof request === 'string' && request.startsWith('nostr:')) {
    // Bare quoted-reference prefill (ISL quote, listing/calendar share):
    // the comment goes ABOVE the reference — prefill a 2-line gap and
    // park the cursor at the very start.
    request = { initialContent: `\n\n${request}`, cursorAtStart: true };
  }
  setPendingComposerRequest(
    typeof request === 'string' ? { initialContent: request } : request
  );
  delegateToFocusUi('new-note');
}

/**
 * Open the reply composer for a parent event (NIP-10 reply or NIP-22
 * comment — decided inside the composer): the flat reply view at
 * /note/:ref/reply (or /article/:naddr/reply) via the focus seam.
 *
 * @param parentRef - Parent reference as the caller has it (hex id,
 *   nevent/note/naddr); canonicalized for the URL when the event is at hand.
 * @param parentEvent - Optional parent event (avoids the fetch — instant open).
 * @param initialContent - Optional prefill (reply draft re-open).
 */
export function openReplyComposer(
  parentRef: string,
  parentEvent?: NostrEvent,
  initialContent?: string
): void {
  const ref = canonicalReplyRef(parentRef, parentEvent);
  setPendingComposerRequest({
    ...(initialContent ? { initialContent } : {}),
    replyParent: {
      ref,
      ...(parentEvent ? { event: parentEvent } : {}),
    },
  });
  delegateToFocusUi('note-reply', ref);
}
