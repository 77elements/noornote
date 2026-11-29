/**
 * Regression tests for the mention-chip self-healing patch path.
 *
 * What broke: ContentProcessor.getNonBlockingProfile fired a ONE-SHOT
 * getUserProfile() after rendering the "…" placeholder. A name-less resolve
 * (cold relay pool after a fast reload → fetch timeout → cooldown) never
 * scheduled a mention patch and never retried — the chip stayed "…" for the
 * note's lifetime even though the profile was in the persistent store and a
 * later attempt would have resolved it. The fix subscribes the mention path
 * to UserProfileService's self-healing loop (bounded retries + connectivity
 * sweep) and unsubscribes once real data patched.
 *
 * Also covered: flushMentionPatches matches mention hrefs case-insensitively
 * (the npub regex is case-insensitive, so an uppercase source npub must not
 * strand its chip unpatched).
 */

// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';

const subscribers = new Map<string, Set<(profile: unknown) => void>>();

vi.mock('./UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({
      getCachedProfile: () => null,
      subscribeToAnyProfileUpdate: () => () => {},
      subscribeToProfile: (pubkey: string, cb: (p: unknown) => void) => {
        if (!subscribers.has(pubkey)) subscribers.set(pubkey, new Set());
        subscribers.get(pubkey)!.add(cb);
        return () => subscribers.get(pubkey)?.delete(cb);
      },
    }),
    // Statics used by patchMentionLinks (real ones add npub fallbacks)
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

import { ContentProcessor } from './ContentProcessor';
import { hexToNpub } from '../helpers/nip19';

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

const flushFrame = (): Promise<void> =>
  new Promise(resolve =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => resolve())
      : setTimeout(resolve, 20)
  );

describe('ContentProcessor mention self-healing', () => {
  beforeEach(() => {
    subscribers.clear();
    document.body.innerHTML = '';
  });

  it('subscribes (instead of one-shot fetch) when the resolver misses', () => {
    const cp = ContentProcessor.getInstance();
    cp.getNonBlockingProfile(HEX);
    expect(subscribers.get(HEX)?.size).toBe(1);
  });

  it('patches the placeholder when a later resolve delivers real data, then unsubscribes', async () => {
    const cp = ContentProcessor.getInstance();
    const npub = encode(HEX);
    const link = addPlaceholderLink(npub);
    cp.getNonBlockingProfile(HEX);

    // First delivery: name-less (cooldown path) — must NOT patch or unsubscribe.
    const cb = subscribers.get(HEX)!.values().next().value as (
      p: unknown
    ) => void;
    cb({ pubkey: HEX, lastUpdated: 1 });
    await flushFrame();
    expect(link.textContent).toBe('...');
    expect(subscribers.get(HEX)?.size).toBe(1);

    // Second delivery: real profile — patches and unsubscribes.
    cb({ pubkey: HEX, name: 'alp', picture: 'https://img/x.png' });
    await flushFrame();
    expect(link.querySelector('.mention-name')?.textContent).toBe('alp');
    expect(link.querySelector('img')?.getAttribute('src')).toBe(
      'https://img/x.png'
    );
    expect(link.hasAttribute('data-loading')).toBe(false);
    expect(subscribers.get(HEX)?.size ?? 0).toBe(0);
  });

  it('flushes via timer when the tab is hidden (rAF starvation in background tabs)', async () => {
    // Background/occluded tabs never fire requestAnimationFrame — patches
    // scheduled with rAF there would strand the chip on "…" until a manual
    // re-render. Hidden state must fall back to the timer path.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      const cp = ContentProcessor.getInstance();
      const hexLate = 'c'.repeat(64);
      const npub = encode(hexLate);
      const link = addPlaceholderLink(npub);
      cp.getNonBlockingProfile(hexLate);
      const cb = subscribers.get(hexLate)!.values().next().value as (
        p: unknown
      ) => void;
      cb({ pubkey: hexLate, name: 'Late Bloomer' });
      // No rAF tick — only the setTimeout fallback may flush.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(link.querySelector('.mention-name')?.textContent).toBe(
        'Late Bloomer'
      );
    } finally {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
    }
  });

  it('matches uppercase source npubs case-insensitively', async () => {
    const cp = ContentProcessor.getInstance();
    const npub = encode(HEX_UP_NPUB_SOURCE);
    const link = addPlaceholderLink(npub.toUpperCase());
    cp.getNonBlockingProfile(HEX_UP_NPUB_SOURCE);

    const cb = subscribers.get(HEX_UP_NPUB_SOURCE)!.values().next().value as (
      p: unknown
    ) => void;
    cb({ pubkey: HEX_UP_NPUB_SOURCE, name: 'Alp' });
    await flushFrame();
    expect(link.querySelector('.mention-name')?.textContent).toBe('Alp');
  });
});
