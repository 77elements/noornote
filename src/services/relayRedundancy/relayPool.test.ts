import { describe, expect, it } from 'vitest';
/** @vitest-environment jsdom */
import { RELAY_POOL } from './relayPool';
import {
  checkRelayReachable,
  probeRelayReachability,
} from '../RelayHealthMonitor';

describe('RELAY_POOL', () => {
  it('has at least 12 entries (diversified catalog, 2026-12-07 review)', () => {
    expect(RELAY_POOL.length).toBeGreaterThanOrEqual(12);
  });

  it('offers every entry for both roles (write + inbox)', () => {
    for (const entry of RELAY_POOL) {
      expect(entry.roles).toContain('write');
      expect(entry.roles).toContain('inbox');
    }
  });

  it('has at least 2 NIP-40-capable entries (inbox seeding needs 2)', () => {
    expect(
      RELAY_POOL.filter(entry => entry.supportsNip40).length
    ).toBeGreaterThanOrEqual(2);
  });

  it('only contains unique wss:// URLs', () => {
    const urls = RELAY_POOL.map(entry => entry.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) expect(url.startsWith('wss://')).toBe(true);
  });

  it('pins the fallback pairs the wizard seeds (single-pool rule)', () => {
    // The wizard derives its content fallback from pool positions and pins
    // the approved inbox pair — both pairs must remain pool members with
    // the right flags. Change consciously together with the wizard.
    expect(RELAY_POOL.slice(0, 2).map(entry => entry.url)).toEqual([
      'wss://relay.primal.net',
      'wss://nos.lol',
    ]);
    // Approved inbox pair (2026-12-08): primal + ditto — BOTH nip17Verified
    // (offchain.pub dropped: WoT-filters gift-wrap writes from unknown keys).
    const approvedInboxPair = [
      'wss://relay.primal.net',
      'wss://relay.ditto.pub',
    ];
    for (const url of approvedInboxPair) {
      const entry = RELAY_POOL.find(candidate => candidate.url === url);
      expect(entry).toBeDefined();
      expect(entry?.supportsNip40).toBe(true);
      expect(entry?.nip17Verified).toBe(true);
    }
  });

  it('has at least 2 nip17Verified entries (inbox seeding needs 2)', () => {
    expect(
      RELAY_POOL.filter(entry => entry.nip17Verified).length
    ).toBeGreaterThanOrEqual(2);
  });
});

describe('probeRelayReachability', () => {
  it('resolves a map with an entry per URL (offline-safe)', async () => {
    const map = await probeRelayReachability(
      ['wss://relay.invalid.example'],
      300
    );
    expect(map.size).toBe(1);
    expect(map.get('wss://relay.invalid.example')).toBe(false);
  });

  it('checkRelayReachable resolves false on garbage URL', async () => {
    expect(await checkRelayReachable('not-a-url', 300)).toBe(false);
  });
});
