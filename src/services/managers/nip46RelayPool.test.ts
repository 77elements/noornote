// @vitest-environment jsdom
/**
 * pickReachableRelays — the nostrconnect handshake only works via the
 * relays written INTO the URI, so dead pool members must be filtered at
 * flow start. Regression guard for the 2026-12-04 report: 2 of the 3
 * hardcoded relays shared one Hetzner box, died together, and the
 * handshake timed out (bunker URIs with a signer-chosen relay kept
 * working).
 */
import { describe, expect, it } from 'vitest';
import { pickReachableRelays } from './nip46RelayPool';

describe('pickReachableRelays', () => {
  it('keeps only relays whose probe resolves true, order preserved', async () => {
    const probe = async (url: string) => url !== 'wss://dead.example';
    const pool = ['wss://a.example', 'wss://dead.example', 'wss://b.example'];
    expect(await pickReachableRelays(pool, probe)).toEqual([
      'wss://a.example',
      'wss://b.example',
    ]);
  });

  it('returns the FULL pool when nothing answers (offline device)', async () => {
    const probe = async () => false;
    const pool = ['wss://a.example', 'wss://b.example'];
    expect(await pickReachableRelays(pool, probe)).toEqual(pool);
  });

  it('returns the full pool untouched when everything is reachable', async () => {
    const probe = async () => true;
    const pool = ['wss://a.example', 'wss://b.example'];
    expect(await pickReachableRelays(pool, probe)).toEqual(pool);
  });
});
