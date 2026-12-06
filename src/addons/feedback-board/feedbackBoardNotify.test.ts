/**
 * Pure classifier tests for the feedback board watcher
 * (feedbackBoardNotify.ts) — no singletons, no I/O.
 *
 * Relevance rule (docs/features/feedback-board.md):
 *   - Dev: foreign new tickets + foreign comments on any ticket.
 *   - Ticket author: foreign comments / status moves / archives on their
 *     OWN ticket.
 *   - Self-actions never notify. Items at/below the cursor never notify.
 */

import { describe, expect, it } from 'vitest';
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import {
  FEEDBACK_DEV_PUBKEY,
  cardAddress,
  statusToS,
} from './feedbackBoardConstants';
import { buildComments, foldCards } from './feedbackBoardReducer';
import { classifyBoardActivity } from './feedbackBoardNotify';

const AUTHOR =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER =
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const D = 'noornote-feedback-1700000000000';
const BOARD = cardAddress(FEEDBACK_DEV_PUBKEY, 'noornote-feedback');

function makeEvent(
  kind: number,
  pubkey: string,
  createdAt: number,
  tags: string[][],
  content = '',
  id = 'unused-id'
): NostrEvent {
  return {
    id,
    kind,
    pubkey,
    created_at: createdAt,
    tags,
    content,
    sig: 'fake',
  } as unknown as NostrEvent;
}

function card(
  pubkey: string,
  createdAt: number,
  id: string,
  overrides: Record<string, string> = {},
  content = 'My title\n\nMy description'
): NostrEvent {
  const merged: Record<string, string> = {
    d: D,
    title: 'My title',
    description: 'My description',
    s: statusToS('todo'),
    a: BOARD,
    ...overrides,
  };
  const tags = Object.entries(merged).map(([k, v]) => [k, v]);
  return makeEvent(30302, pubkey, createdAt, tags, content, id);
}

function comment(
  pubkey: string,
  createdAt: number,
  content: string
): NostrEvent {
  return makeEvent(
    1111,
    pubkey,
    createdAt,
    [
      ['A', cardAddress(AUTHOR, D)],
      ['a', cardAddress(AUTHOR, D)],
      ['E', 'card-1'],
      ['e', 'card-1'],
      ['K', '30302'],
      ['k', '30302'],
    ],
    content,
    `comment-${createdAt}`
  );
}

describe('classifyBoardActivity', () => {
  it('notifies the dev about a foreign new ticket above the cursor', () => {
    const { tickets, cardEvents } = foldCards([card(AUTHOR, 200, 'card-1')]);
    const items = classifyBoardActivity({
      viewerPubkey: FEEDBACK_DEV_PUBKEY,
      isDev: true,
      tickets,
      cardEvents,
      comments: new Map(),
      cursorTs: 100,
    });
    expect(items).toEqual([
      { kind: 'ticket', dTag: D, title: 'My title', createdAt: 200 },
    ]);
  });

  it('never notifies the author about their own new ticket', () => {
    const { tickets, cardEvents } = foldCards([card(AUTHOR, 200, 'card-1')]);
    const items = classifyBoardActivity({
      viewerPubkey: AUTHOR,
      isDev: false,
      tickets,
      cardEvents,
      comments: new Map(),
      cursorTs: 100,
    });
    expect(items).toEqual([]);
  });

  it('does not notify the dev about tickets at or below the cursor', () => {
    const { tickets, cardEvents } = foldCards([card(AUTHOR, 100, 'card-1')]);
    const items = classifyBoardActivity({
      viewerPubkey: FEEDBACK_DEV_PUBKEY,
      isDev: true,
      tickets,
      cardEvents,
      comments: new Map(),
      cursorTs: 100,
    });
    expect(items).toEqual([]);
  });

  it('notifies the author about a foreign status move on their ticket', () => {
    const devMove = card(FEEDBACK_DEV_PUBKEY, 300, 'card-1', {
      s: statusToS('in-progress'),
    });
    const { tickets, cardEvents } = foldCards([
      card(AUTHOR, 100, 'card-1'),
      devMove,
    ]);
    const items = classifyBoardActivity({
      viewerPubkey: AUTHOR,
      isDev: false,
      tickets,
      cardEvents,
      comments: new Map(),
      cursorTs: 200,
    });
    expect(items).toEqual([
      {
        kind: 'status',
        dTag: D,
        title: 'My title',
        createdAt: 300,
        status: 'in-progress',
      },
    ]);
  });

  it('self-guard: the dev moving their own ticket notifies nobody', () => {
    // The dev authored the ticket AND the move — winner.pubkey === viewer.
    const { tickets, cardEvents } = foldCards([
      card(FEEDBACK_DEV_PUBKEY, 100, 'card-1'),
      card(FEEDBACK_DEV_PUBKEY, 300, 'card-1', {
        s: statusToS('in-progress'),
      }),
    ]);
    const items = classifyBoardActivity({
      viewerPubkey: FEEDBACK_DEV_PUBKEY,
      isDev: true,
      tickets,
      cardEvents,
      comments: new Map(),
      cursorTs: 200,
    });
    expect(items).toEqual([]);
  });

  it('notifies the dev about a foreign comment, not about their own', () => {
    const { tickets, cardEvents } = foldCards([card(AUTHOR, 100, 'card-1')]);
    const comments = buildComments(
      [
        comment(OTHER, 300, 'Reproduced on Android'),
        comment(FEEDBACK_DEV_PUBKEY, 310, 'Fixed'),
      ],
      cardEvents
    );
    const items = classifyBoardActivity({
      viewerPubkey: FEEDBACK_DEV_PUBKEY,
      isDev: true,
      tickets,
      cardEvents,
      comments,
      cursorTs: 200,
    });
    expect(items).toEqual([
      {
        kind: 'comment',
        dTag: D,
        title: 'My title',
        createdAt: 300,
        snippet: 'Reproduced on Android',
      },
    ]);
  });

  it('notifies the author about foreign comments on their own ticket only', () => {
    const devTicket = card(FEEDBACK_DEV_PUBKEY, 100, 'dev-card', {
      d: 'dev-d',
      title: 'Dev title',
    });
    const { tickets, cardEvents } = foldCards([
      card(AUTHOR, 100, 'card-1'),
      devTicket,
    ]);
    const comments = buildComments(
      [
        comment(FEEDBACK_DEV_PUBKEY, 300, 'Fixed in 2.0.5'),
        makeEvent(
          1111,
          OTHER,
          310,
          [
            ['A', cardAddress(FEEDBACK_DEV_PUBKEY, 'dev-d')],
            ['a', cardAddress(FEEDBACK_DEV_PUBKEY, 'dev-d')],
            ['K', '30302'],
            ['k', '30302'],
          ],
          'on the dev ticket',
          'comment-310'
        ),
      ],
      cardEvents
    );
    const items = classifyBoardActivity({
      viewerPubkey: AUTHOR,
      isDev: false,
      tickets,
      cardEvents,
      comments,
      cursorTs: 200,
    });
    expect(items).toEqual([
      {
        kind: 'comment',
        dTag: D,
        title: 'My title',
        createdAt: 300,
        snippet: 'Fixed in 2.0.5',
      },
    ]);
  });

  it('ignores rogue republishes (not original author, not dev)', () => {
    const rogueMove = card(OTHER, 300, 'rogue', {
      s: statusToS('done'),
    });
    const { tickets, cardEvents } = foldCards([
      card(AUTHOR, 100, 'card-1'),
      rogueMove,
    ]);
    const items = classifyBoardActivity({
      viewerPubkey: AUTHOR,
      isDev: false,
      tickets,
      cardEvents,
      comments: new Map(),
      cursorTs: 200,
    });
    // The rogue version never wins the fold — no status notification.
    expect(items).toEqual([]);
  });
});
