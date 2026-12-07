// @vitest-environment jsdom
/**
 * ZapsList rendering tests.
 *
 * Slice 1 (production bugfix): zapper retries — the same payment published
 * twice under different event ids — must render as ONE row (dedupe by
 * bolt11, one payment = one invoice = one row).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ME = 'a'.repeat(64);

const { getApiMock } = vi.hoisted(() => ({
  getApiMock: vi.fn((_id: string) => null),
}));

vi.mock('../../services/UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({
      getUserProfile: vi.fn(async () => ({
        pubkey: 'd'.repeat(64),
        name: 'alp',
        display_name: 'Alp',
        picture: 'https://img.test/alp.png',
      })),
    }),
  },
}));
vi.mock('../../services/AuthService', () => ({
  AuthService: {
    getInstance: () => ({ getCurrentUser: () => ({ pubkey: ME }) }),
  },
}));
vi.mock('../../core/ModuleLoader', () => ({
  ModuleLoader: { getInstance: () => ({ getApi: getApiMock }) },
}));
vi.mock('./UserHoverCard', () => ({
  UserHoverCard: { getInstance: () => ({ show: vi.fn(), hide: vi.fn() }) },
}));
vi.mock('./Tooltip', () => ({ Tooltip: { attach: vi.fn() } }));
vi.mock('../../services/ViewNavigationController', () => ({
  getViewNavigationController: () => ({ openView: vi.fn() }),
}));

import { ZapsList } from './ZapsList';
import type { ZapPendingState } from '../../services/ZapService';

function pending(
  invoice: string,
  amount: number,
  comment?: string
): ZapPendingState {
  return {
    invoice,
    noteId: 'c'.repeat(64),
    amount,
    state: 'succeeded',
    startedAt: 0,
    ...(comment && { comment }),
  };
}

function receipt(id: string, bolt11: string, comment = '') {
  // Real receipts carry the zap request (kind 9734) — and with it the
  // comment — inside the `description` tag as embedded JSON.
  const tags: string[][] = [
    ['bolt11', bolt11],
    ['p', 'e'.repeat(64)],
  ];
  if (comment) {
    tags.push([
      'description',
      JSON.stringify({ pubkey: 'd'.repeat(64), content: comment }),
    ]);
  }
  return {
    id,
    kind: 9735,
    pubkey: 'd'.repeat(64),
    tags,
    content: '',
  } as never;
}

function badgeTexts(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll('.zaps-list__amount')).map(
    el => el.textContent ?? ''
  );
}

describe('ZapsList receipt rendering', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('zapper retry (two receipts, same bolt11, different ids) renders once', async () => {
    const bolt11 = 'lnbc50m1zaptestinvoice';
    const list = new ZapsList([receipt('r1', bolt11), receipt('r2', bolt11)]);
    document.body.appendChild(list.getElement());
    await vi.waitFor(() => {
      expect(
        list.getElement().querySelectorAll('.zaps-list__badge').length
      ).toBe(1);
    });
    expect(badgeTexts(list.getElement())).toEqual(['5,000,000']);
  });

  it('different invoices render as separate rows', async () => {
    const list = new ZapsList([
      receipt('r1', 'lnbc50m1a'),
      receipt('r2', 'lnbc21m1b'),
    ]);
    document.body.appendChild(list.getElement());
    await vi.waitFor(() => {
      expect(
        list.getElement().querySelectorAll('.zaps-list__badge').length
      ).toBe(2);
    });
  });

  it('comment zaps show the comment, comment-less pills have no text span', async () => {
    const list = new ZapsList([
      receipt('r1', 'lnbc50m1a', 'Great post!'),
      receipt('r2', 'lnbc21m1b'),
    ]);
    document.body.appendChild(list.getElement());
    await vi.waitFor(() => {
      expect(
        list.getElement().querySelectorAll('.zaps-list__badge').length
      ).toBe(2);
    });

    // The comment zap carries its comment as the pill text; the
    // comment-less zap shows nothing (no "Zapped by" filler).
    const texts = Array.from(
      list.getElement().querySelectorAll('.zaps-list__text')
    ).map(el => el.textContent);
    expect(texts).toEqual(['Great post!']);
    expect(badgeTexts(list.getElement())).toEqual(['5,000,000', '2,100,000']);
  });

  it('silent (anonymous) zap pills keep a text span: "Anon"', async () => {
    const anon = {
      id: 'r1',
      kind: 9735,
      pubkey: 'd'.repeat(64),
      tags: [
        ['bolt11', 'lnbc50m1a'],
        ['p', 'e'.repeat(64)],
        [
          'description',
          JSON.stringify({
            pubkey: 'eph'.padEnd(64, '0'),
            content: '',
            tags: [['anon', '']],
          }),
        ],
      ],
      content: '',
    } as never;
    const list = new ZapsList([anon]);
    document.body.appendChild(list.getElement());
    await vi.waitFor(() => {
      expect(
        list.getElement().querySelector('.zap-menu .nn-dropdown__item')
      ).not.toBeNull();
    });

    const text = list.getElement().querySelector('.zaps-list__text')!;
    expect(text.textContent).toBe('Anon');
  });

  describe('optimistic pending rows (exact same markup as receipt rows)', () => {
    it('pending without comment renders "⚡ amount Zapped by <own name>"', async () => {
      const list = new ZapsList([], [pending('lnbc50m1p', 50)]);
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelectorAll('.zaps-list__badge').length
        ).toBe(1);
      });

      const badge = list.getElement().querySelector('.zaps-list__badge')!;
      // Same markup classes as receipt rows — no invented pending styling
      expect(badge.classList.contains('zaps-list__badge--menu')).toBe(false);
      expect(badge.classList.contains('pulsate')).toBe(false);
      expect(badgeTexts(list.getElement())).toEqual(['50']);
      expect(badge.querySelector('.zaps-list__avatar')).not.toBeNull();
      // No receipt event → no pulldown menu
      expect(badge.classList.contains('zaps-list__badge--menu')).toBe(false);
    });

    it('pending with comment renders the comment text (own avatar)', async () => {
      const list = new ZapsList([], [pending('lnbc50m1p', 50, 'Great post!')]);
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelectorAll('.zaps-list__badge').length
        ).toBe(1);
      });

      const badge = list.getElement().querySelector('.zaps-list__badge')!;
      expect(badge.querySelector('.zaps-list__avatar')).not.toBeNull();
      const text = badge.querySelector('.zaps-list__text')!;
      expect(text.textContent).toBe('Great post!');
      expect(badgeTexts(list.getElement())).toEqual(['50']);
    });

    it('receipt wins over pending with the same bolt11 — no duplicate row', async () => {
      const bolt11 = 'lnbc50m1same';
      const list = new ZapsList([receipt('r1', bolt11)], [pending(bolt11, 50)]);
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelectorAll('.zaps-list__badge').length
        ).toBe(1);
      });
      // The rendered row is the RECEIPT row (with pulldown menu)
      const badge = list.getElement().querySelector('.zaps-list__badge')!;
      expect(badge.classList.contains('zaps-list__badge--menu')).toBe(true);
    });

    it('pending and unrelated receipts coexist, sorted by amount', async () => {
      const list = new ZapsList(
        [receipt('r1', 'lnbc50m1a')],
        [pending('lnbc210m1p', 210)]
      );
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelectorAll('.zaps-list__badge').length
        ).toBe(2);
      });
      // sorted by amount descending: 5,000,000 (receipt) before 210 (pending)
      expect(badgeTexts(list.getElement())).toEqual(['5,000,000', '210']);
    });
  });

  describe('ZapsList zap-pill pulldown', () => {
    beforeEach(() => {
      document.body.innerHTML = '';
      getApiMock.mockReset();
      getApiMock.mockReturnValue(null);
    });

    function anonReceipt(id: string, bolt11: string) {
      return {
        id,
        kind: 9735,
        pubkey: 'd'.repeat(64),
        tags: [
          ['bolt11', bolt11],
          ['p', 'e'.repeat(64)],
          [
            'description',
            JSON.stringify({
              pubkey: 'eph'.padEnd(64, '0'),
              content: '',
              tags: [['anon', '']],
            }),
          ],
        ],
        content: '',
      } as never;
    }

    function menuValues(root: HTMLElement): string[] {
      return Array.from(
        root.querySelectorAll('.zap-menu .nn-dropdown__item')
      ).map(el => el.getAttribute('data-value') ?? '');
    }

    it('identifiable receipt pill: menu with React + Reply options, pill inside trigger', async () => {
      const list = new ZapsList([receipt('r1', 'lnbc50m1a')]);
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelector('.zap-menu .nn-dropdown__item')
        ).not.toBeNull();
      });

      expect(menuValues(list.getElement())).toEqual(['react', 'reply']);
      // The pill is the trigger content
      const trigger = list.getElement().querySelector('.nn-dropdown__trigger')!;
      expect(trigger.querySelector('.zaps-list__badge--menu')).not.toBeNull();
      expect(trigger.querySelector('.zaps-list__amount')!.textContent).toBe(
        '5,000,000'
      );
    });

    it('anonymous receipt pill: menu with only the React option', async () => {
      const list = new ZapsList([anonReceipt('r1', 'lnbc50m1a')]);
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelector('.zap-menu .nn-dropdown__item')
        ).not.toBeNull();
      });

      expect(menuValues(list.getElement())).toEqual(['react']);
    });
  });

  describe('ZapsList reaction hints', () => {
    beforeEach(() => {
      document.body.innerHTML = '';
      getApiMock.mockReset();
      getApiMock.mockReturnValue(null);
    });

    function reactionsDoubleWith(overrides: {
      peekDetailedStats: (id: string) => unknown;
    }) {
      return {
        batchFetchStats: vi.fn(async () => new Map()),
        getZapReplyCounts: vi.fn(async () => new Map()),
        peekDetailedStats: overrides.peekDetailedStats,
      };
    }

    it('pill whose receipt has reactions gets a tiny grouped emoji overlay', async () => {
      const reaction = (id: string, pubkey: string, content: string) => ({
        id,
        kind: 7,
        pubkey,
        created_at: 1,
        tags: [],
        content,
        sig: '',
      });
      getApiMock.mockImplementation((id: string) =>
        id === 'reactions'
          ? reactionsDoubleWith({
              peekDetailedStats: (id: string) =>
                id === 'r1'
                  ? {
                      reactionEvents: [
                        reaction('x1', '2'.repeat(64), '💜'),
                        reaction('x2', '3'.repeat(64), '💜'),
                        reaction('x3', '4'.repeat(64), '👍'),
                      ],
                      lastUpdated: Date.now(),
                    }
                  : null,
            })
          : null
      );

      const list = new ZapsList([
        receipt('r1', 'lnbc50m1a'),
        receipt('r2', 'lnbc21m1b'),
      ]);
      document.body.appendChild(list.getElement());
      await vi.waitFor(() => {
        expect(
          list.getElement().querySelector('.zaps-list__reaction-hint')
        ).not.toBeNull();
      });

      const badges = list.getElement().querySelectorAll('.zaps-list__badge');
      // r1 (5,000,000 sats) sorts before r2 — hint on r1 only
      const hint1 = badges[0]!.querySelector('.zaps-list__reaction-hint');
      expect(hint1).not.toBeNull();
      expect(hint1!.textContent).toContain('💜');
      expect(
        hint1!.querySelector('.zaps-list__reaction-count')!.textContent
      ).toBe('2');
      expect(hint1!.textContent).toContain('👍');
      expect(badges[1]!.querySelector('.zaps-list__reaction-hint')).toBeNull();
    });

    it('receipt without reactions gets no hint', async () => {
      getApiMock.mockImplementation((id: string) =>
        id === 'reactions'
          ? reactionsDoubleWith({ peekDetailedStats: () => null })
          : null
      );
      const list = new ZapsList([receipt('r1', 'lnbc50m1a')]);
      document.body.appendChild(list.getElement());
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(
        list.getElement().querySelector('.zaps-list__reaction-hint')
      ).toBeNull();
    });
  });
});
