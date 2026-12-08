/**
 * Shared Follow Pack member-list renderer — the ONE component consumed by
 * FollowPackDetailView, the Follow Packs addon and the onboarding wizard.
 * Tests pin the contract all three depend on: row markup/names, follow
 * state from the per-account follows list, toggle writes + onToggle hook,
 * and the linkRows switch (the wizard must NOT navigate mid-onboarding).
 */

/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PK1 = '11'.repeat(32);
const PK2 = '22'.repeat(32);

vi.mock('../../services/DiagnosticLogger', () => ({
  diagLog: vi.fn(),
}));

vi.mock('../../lists/relays', async () => {
  const { makeInertRelayMock } = await import('../../lists/syncRelayTestMock');
  return makeInertRelayMock('aa'.repeat(32));
});

vi.mock('../../services/AuthService', async () => {
  const { makeAuthServiceMock } = await import('../../lists/syncRelayTestMock');
  return makeAuthServiceMock('aa'.repeat(32));
});

vi.mock('../../services/Router', () => {
  const navigate = vi.fn();
  return { Router: { getInstance: () => ({ navigate }) } };
});

vi.mock('../../services/UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({
      getUserProfiles: vi.fn(async (pubkeys: string[]) => {
        const map = new Map<
          string,
          { pubkey: string; name: string; picture: string; lastUpdated: number }
        >();
        if (pubkeys.includes(PK1)) {
          map.set(PK1, {
            pubkey: PK1,
            name: 'alice',
            picture: 'https://cdn.example/alice.png',
            lastUpdated: 0,
          });
        }
        return map;
      }),
    }),
  },
}));

import { renderFollowPackMembers } from './renderFollowPackMembers';
import { Router } from '../../services/Router';
import { hexToNpub } from '../../helpers/nip19';
import {
  clearFollowItems,
  getFollowItems,
  setFollowItems,
} from '../../lists/follows';
import type { FollowPack } from '../../helpers/parseFollowPack';

const router = Router.getInstance() as unknown as {
  navigate: ReturnType<typeof vi.fn>;
};

function makePack(userPubkeys: string[]): FollowPack {
  return {
    title: 'Test Pack',
    description: '',
    coverImage: '',
    authorPubkey: PK1,
    userPubkeys,
  } as unknown as FollowPack;
}

describe('renderFollowPackMembers', () => {
  beforeEach(() => {
    clearFollowItems();
    router.navigate.mockClear();
  });

  it('renders one row per member with profile name and follow state', async () => {
    setFollowItems([{ id: PK2, pubkey: PK2, relay: '', addedAt: 1 }]);

    const container = document.createElement('div');
    await renderFollowPackMembers(makePack([PK1, PK2]), container);

    const rows = container.querySelectorAll('.follow-packs__member-item');
    expect(rows).toHaveLength(2);

    // Profile known → name + picture; unknown → pubkey fallback.
    const row1 = rows[0]!;
    expect(row1.querySelector('.follow-packs__member-name')!.textContent).toBe(
      'alice'
    );
    expect(row1.querySelector('img')!.getAttribute('src')).toBe(
      'https://cdn.example/alice.png'
    );
    const btn1 = row1.querySelector<HTMLButtonElement>(
      '.follow-packs__member-action-btn'
    )!;
    expect(btn1.textContent).toBe('Follow');
    expect(btn1.className).toContain('btn-v2--filled');

    const row2 = rows[1]!;
    const btn2 = row2.querySelector<HTMLButtonElement>(
      '.follow-packs__member-action-btn'
    )!;
    expect(btn2.textContent).toBe('Unfollow');
    expect(btn2.className).toContain('btn-v2--outline');
  });

  it('default: row click navigates to the member profile', async () => {
    const container = document.createElement('div');
    await renderFollowPackMembers(makePack([PK1]), container);

    container
      .querySelector('.follow-packs__member-content')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(router.navigate).toHaveBeenCalledWith(`/profile/${hexToNpub(PK1)}`);
  });

  it('linkRows: false → row click does NOT navigate (wizard)', async () => {
    const container = document.createElement('div');
    await renderFollowPackMembers(makePack([PK1]), container, {
      linkRows: false,
    });

    container
      .querySelector('.follow-packs__member-content')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('Follow toggle writes the list and fires onToggle(pk, true/false)', async () => {
    const container = document.createElement('div');
    const onToggle = vi.fn();
    await renderFollowPackMembers(makePack([PK1]), container, { onToggle });

    const btn = container.querySelector<HTMLButtonElement>(
      '.follow-packs__member-action-btn'
    )!;

    // Follow → public follow item lands in the list, button flips.
    btn.click();
    expect(onToggle).toHaveBeenCalledWith(PK1, true);
    const items = getFollowItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: PK1,
      pubkey: PK1,
      relay: '',
    });
    expect(btn.textContent).toBe('Unfollow');
    expect(btn.className).toContain('btn-v2--outline');

    // Unfollow → removed from the list, button flips back.
    btn.click();
    expect(onToggle).toHaveBeenCalledWith(PK1, false);
    expect(getFollowItems()).toEqual([]);
    expect(btn.textContent).toBe('Follow');
    expect(btn.className).toContain('btn-v2--filled');
  });

  it('toggling a member does not touch unrelated follows', async () => {
    setFollowItems([{ id: PK2, pubkey: PK2, relay: '', addedAt: 1 }]);

    const container = document.createElement('div');
    await renderFollowPackMembers(makePack([PK1, PK2]), container);

    // Follow PK1, then unfollow PK2 — PK1 stays.
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      '.follow-packs__member-action-btn'
    );
    buttons[0]!.click();
    buttons[1]!.click();

    const pubkeys = getFollowItems().map(item => item.pubkey);
    expect(pubkeys).toEqual([PK1]);
  });
});
