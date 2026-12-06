/**
 * Pure notification classifier for the Feedback Board watcher.
 *
 * No singletons, no I/O — the watcher fetches raw events, reduces them via
 * the board reducer and hands the folded state in; this module decides which
 * items are RELEVANT for the logged-in user and maps them to notification
 * payloads. Directly unit-testable (feedbackBoardNotify.test.ts).
 *
 * Relevance rule (mirrors the DM-era "other side" semantics, docs/features/
 * feedback-board.md):
 *   - Dev (board owner): any foreign NEW ticket, any foreign comment on any
 *     ticket.
 *   - Ticket author: foreign comments and foreign status moves / archives
 *     on their OWN ticket.
 *   - The current user's own actions never notify (self-guard).
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import {
  FEEDBACK_DEV_PUBKEY,
  type FeedbackTicket,
  type FeedbackTicketStatus,
} from './feedbackBoardConstants';
import type { FeedbackComment } from './feedbackBoardReducer';

export type FeedbackNotificationKind =
  | 'ticket'
  | 'comment'
  | 'status'
  | 'archive';

export interface BoardNotificationItem {
  kind: FeedbackNotificationKind;
  /** Card identity the activity belongs to. */
  dTag: string;
  title: string;
  createdAt: number;
  /** Comment text head (kind 'comment' only). */
  snippet?: string;
  /** New status (kind 'status' only). */
  status?: FeedbackTicketStatus;
}

export interface BoardActivityInput {
  viewerPubkey: string;
  isDev: boolean;
  /** Folded visible tickets (feedbackBoardReducer.foldCards). */
  tickets: Map<string, FeedbackTicket>;
  /** Raw card versions per `d` (foldCards' cardEvents). */
  cardEvents: Map<string, NostrEvent[]>;
  /** Comments per ticket `d` (buildComments). */
  comments: Map<string, FeedbackComment[]>;
  /** Only items strictly NEWER than this unix-seconds cursor are relevant. */
  cursorTs: number;
}

/**
 * The dev's eligible-republisher rule from the fold (original author or the
 * board creator) — a version by anyone else never drives notifications.
 */
function winnerVersion(
  versions: NostrEvent[]
): { originalAuthor: string; winner: NostrEvent } | null {
  const sorted = [...versions].sort((a, b) => a.created_at - b.created_at);
  if (!sorted.length) return null;
  const originalAuthor = sorted[0]!.pubkey;
  const eligible = sorted.filter(
    e => e.pubkey === originalAuthor || e.pubkey === FEEDBACK_DEV_PUBKEY
  );
  if (!eligible.length) return null;
  return { originalAuthor, winner: eligible[eligible.length - 1]! };
}

export function classifyBoardActivity(
  input: BoardActivityInput
): BoardNotificationItem[] {
  const items: BoardNotificationItem[] = [];

  for (const [dTag, ticket] of input.tickets) {
    const match = winnerVersion(input.cardEvents.get(dTag) ?? []);
    if (!match) continue;
    const isOwnTicket = ticket.authorPubkey === input.viewerPubkey;

    // New ticket: the ORIGINAL publication is newer than the cursor and
    // foreign — only the dev is notified about foreign tickets.
    if (ticket.createdAt > input.cursorTs && !isOwnTicket && input.isDev) {
      items.push({
        kind: 'ticket',
        dTag,
        title: ticket.title,
        createdAt: ticket.createdAt,
      });
    }

    // Status move / archive on the viewer's OWN ticket: a republish by
    // someone other than the original author (only the dev is eligible)
    // newer than the cursor. The dev performing it is the self-guard
    // (winner.pubkey === viewer).
    if (
      isOwnTicket &&
      match.winner.pubkey !== match.originalAuthor &&
      match.winner.created_at > input.cursorTs
    ) {
      const freshlyArchived =
        ticket.archived && (ticket.archivedAt ?? 0) > input.cursorTs;
      if (freshlyArchived) {
        items.push({
          kind: 'archive',
          dTag,
          title: ticket.title,
          createdAt: ticket.archivedAt ?? match.winner.created_at,
        });
      } else {
        items.push({
          kind: 'status',
          dTag,
          title: ticket.title,
          createdAt: match.winner.created_at,
          status: ticket.status,
        });
      }
    }

    // Foreign comments — the dev sees all threads, an author sees the
    // thread of their own ticket.
    for (const comment of input.comments.get(dTag) ?? []) {
      if (
        comment.createdAt > input.cursorTs &&
        comment.pubkey !== input.viewerPubkey &&
        (input.isDev || isOwnTicket)
      ) {
        items.push({
          kind: 'comment',
          dTag,
          title: ticket.title,
          createdAt: comment.createdAt,
          snippet: comment.content.slice(0, 80),
        });
      }
    }
  }

  return items.sort((a, b) => a.createdAt - b.createdAt);
}
