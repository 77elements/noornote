/**
 * Regression tests for the self-healing mention chips (MentionChipRegistry).
 *
 * What broke repeatedly: mention chips rendered as "…" placeholders
 * (`data-mention data-loading`, baked by npubToUsername html-multi when the
 * profile was not resolvable at process time) stayed stuck forever whenever
 * the HTML came from a cache (NoteProcessor memo) or a renderer without a
 * self-healing resolver (notifications preview, thread context) — even though
 * the profile was available. The registry is the single, generic fix: every
 * inserted chip hydrates itself via a UPS subscription.
 */

// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';

const subscribers = new Map<string, Set<(profile: unknown) => void>>();
const cachedProfiles = new Map<string, unknown>();

vi.mock('../services/UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({
      getCachedProfile: (pubkey: string) => cachedProfiles.get(pubkey) ?? null,
      subscribeToProfile: (pubkey: string, cb: (p: unknown) => void) => {
        if (!subscribers.has(pubkey)) subscribers.set(pubkey, new Set());
        subscribers.get(pubkey)!.add(cb);
        return () => subscribers.get(pubkey)?.delete(cb);
      },
    }),
    // Statics used by chip application (real ones add npub fallbacks)
    displayNameOf: (p: { name?: string; display_name?: string }) =>
      p.name || p.display_name || '',
    displayPictureOf: (p: { picture?: string }) => p.picture || '',
  },
}));

vi.mock('../addons/AddonLoader', () => ({
  AddonLoader: {
    getInstance: () => ({
      isAddonLoaded: () => false,
      getRuntime: () => null,
    }),
  },
}));

import { MentionChipRegistry } from './MentionChipRegistry';
import { hexToNpub } from './nip19';

const HEX = 'a'.repeat(64);
const HEX_UP_NPUB_SOURCE = 'b'.repeat(64);

const encode = (hex: string): string => hexToNpub(hex)!;

const addPlaceholderLink = (hrefNpub: string): HTMLElement => {
  const a = document.createElement('a');
  a.setAttribute('href', `/profile/${hrefNpub}`);
  a.setAttribute('data-mention', '');
  a.setAttribute('data-loading', '');
  a.innerHTML =
    '<img class="profile-pic profile-pic--mini" src="" width="18" height="18" />';
  a.appendChild(document.createTextNode('...'));
  document.body.appendChild(a);
  return a;
};

const deliver = (hex: string, profile: unknown): void => {
  subscribers.get(hex)!.forEach(cb => cb(profile));
};

describe('MentionChipRegistry', () => {
  beforeEach(() => {
    subscribers.clear();
    cachedProfiles.clear();
    document.body.innerHTML = '';
  });

  it('subscribes a loading chip so it can self-heal (the registry arms the fetch)', () => {
    const registry = MentionChipRegistry.getInstance();
    addPlaceholderLink(encode(HEX));

    registry.hydrate(document.body);

    expect(subscribers.get(HEX)?.size).toBe(1);
  });

  it('patches the placeholder when a later resolve delivers real data, then unsubscribes', () => {
    const registry = MentionChipRegistry.getInstance();
    const link = addPlaceholderLink(encode(HEX));
    registry.hydrate(document.body);

    // Name-less delivery (cooldown path) — must NOT patch or unsubscribe.
    deliver(HEX, { pubkey: HEX, lastUpdated: 1 });
    expect(link.textContent).toBe('...');
    expect(subscribers.get(HEX)?.size).toBe(1);

    // Real profile — patches and unsubscribes.
    deliver(HEX, { pubkey: HEX, name: 'alp', picture: 'https://img/x.png' });
    expect(link.querySelector('.mention-name')?.textContent).toBe('alp');
    expect(link.querySelector('img')?.getAttribute('src')).toBe(
      'https://img/x.png'
    );
    expect(link.hasAttribute('data-loading')).toBe(false);
    expect(subscribers.get(HEX)?.size ?? 0).toBe(0);
  });

  it('resolves instantly from the UPS cache without a subscription (warm path)', () => {
    const registry = MentionChipRegistry.getInstance();
    cachedProfiles.set(HEX, { pubkey: HEX, name: 'Warm' });
    const link = addPlaceholderLink(encode(HEX));

    registry.hydrate(document.body);

    expect(link.querySelector('.mention-name')?.textContent).toBe('Warm');
    expect(link.hasAttribute('data-loading')).toBe(false);
    expect(subscribers.size).toBe(0);
  });

  it('unsubscribes when the chip leaves the DOM before the profile arrives', () => {
    const registry = MentionChipRegistry.getInstance();
    const link = addPlaceholderLink(encode(HEX));
    registry.hydrate(document.body);
    expect(subscribers.get(HEX)?.size).toBe(1);

    link.remove();
    deliver(HEX, { pubkey: HEX, name: 'Too Late' });

    expect(subscribers.get(HEX)?.size ?? 0).toBe(0);
  });

  it('extracts the pubkey from simple-mode chips (no img, href only)', () => {
    const registry = MentionChipRegistry.getInstance();
    const a = document.createElement('a');
    a.setAttribute('href', `/profile/${encode(HEX)}`);
    a.setAttribute('data-mention', '');
    a.setAttribute('data-loading', '');
    a.textContent = '@...';
    document.body.appendChild(a);

    registry.hydrate(document.body);
    deliver(HEX, { pubkey: HEX, name: 'Simple' });

    expect(a.textContent).toBe('@Simple');
    expect(a.hasAttribute('data-loading')).toBe(false);
  });

  it('matches uppercase source npubs case-insensitively', () => {
    const registry = MentionChipRegistry.getInstance();
    const link = addPlaceholderLink(encode(HEX_UP_NPUB_SOURCE).toUpperCase());
    registry.hydrate(document.body);

    deliver(HEX_UP_NPUB_SOURCE, { pubkey: HEX_UP_NPUB_SOURCE, name: 'Alp' });

    expect(link.querySelector('.mention-name')?.textContent).toBe('Alp');
  });

  it('is idempotent — hydrating the same chip twice does not double-subscribe', () => {
    const registry = MentionChipRegistry.getInstance();
    addPlaceholderLink(encode(HEX));

    registry.hydrate(document.body);
    registry.hydrate(document.body);

    expect(subscribers.get(HEX)?.size).toBe(1);
  });
});
