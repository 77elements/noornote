/**
 * Regression tests for ContentProcessor's profile resolution.
 *
 * What broke: getNonBlockingProfile used to fire its own one-shot fetch and
 * DOM patching (its own subscription + a document-wide scrape). That is now
 * the MentionChipRegistry's job (single owner of chip DOM updates, see
 * MentionChipRegistry.test.ts) — getNonBlockingProfile is PURE resolution:
 * UPS cache first, secondary cache second, null otherwise, never caching a
 * null fallback (which used to shadow real UPS profiles and strand chips).
 */

// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';

const subscribers = new Map<string, Set<(profile: unknown) => void>>();
const cachedProfiles = new Map<string, unknown>();

vi.mock('./UserProfileService', () => ({
  UserProfileService: {
    getInstance: () => ({
      getCachedProfile: (pubkey: string) => cachedProfiles.get(pubkey) ?? null,
      getUserProfiles: async () => new Map(),
      subscribeToAnyProfileUpdate: () => () => {},
      subscribeToProfile: (pubkey: string, cb: (p: unknown) => void) => {
        if (!subscribers.has(pubkey)) subscribers.set(pubkey, new Set());
        subscribers.get(pubkey)!.add(cb);
        return () => subscribers.get(pubkey)?.delete(cb);
      },
    }),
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

const HEX = 'a'.repeat(64);
const HEX_OTHER = 'b'.repeat(64);

describe('ContentProcessor profile resolution (pure)', () => {
  beforeEach(() => {
    subscribers.clear();
    cachedProfiles.clear();
    // Fresh singleton per test — the read-through profileCache persists
    // across tests otherwise and would shadow the scenarios below.
    (
      ContentProcessor as unknown as { instance: ContentProcessor | undefined }
    ).instance = undefined;
  });

  it('returns the UPS-cached profile (authoritative source first)', () => {
    cachedProfiles.set(HEX, { pubkey: HEX, name: 'alp' });
    expect(
      ContentProcessor.getInstance().getNonBlockingProfile(HEX)?.name
    ).toBe('alp');
  });

  it('returns null when no real data exists — and arms NO subscription or fetch', () => {
    expect(
      ContentProcessor.getInstance().getNonBlockingProfile(HEX)
    ).toBeNull();
    expect(subscribers.size).toBe(0);
  });

  it('never caches a null fallback that would shadow a later UPS resolve', () => {
    const cp = ContentProcessor.getInstance();
    expect(cp.getNonBlockingProfile(HEX)).toBeNull();

    // Profile arrives via another path (NoteHeader, HoverCard, …).
    cachedProfiles.set(HEX, { pubkey: HEX, name: 'late' });
    expect(cp.getNonBlockingProfile(HEX)?.name).toBe('late');
  });

  it('serves the secondary cache only when it carries real data', () => {
    const cp = ContentProcessor.getInstance();
    // Simulate a prior batch fetch having cached a name-less fallback.
    (
      cp as unknown as {
        profileCache: { set: (k: string, v: unknown) => void };
      }
    ).profileCache.set(HEX_OTHER, { pubkey: HEX_OTHER, lastUpdated: 1 });
    expect(cp.getNonBlockingProfile(HEX_OTHER)).toBeNull();
  });
});
