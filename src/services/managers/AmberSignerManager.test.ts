// @vitest-environment jsdom
/**
 * Regression tests for the "App crash" issue (2.0.5): the native signer
 * plugin does NOT catch ActivityNotFoundException, so a signing call with
 * the signer app uninstalled crashed the whole app. The manager must guard
 * every bridge call with an installed-check and fail with a clean error.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSigner = {
  isAvailable: vi.fn(),
  getPackageName: vi.fn(() => 'com.greenart7c3.nostrsigner'),
  signEvent: vi.fn(),
  nip04Encrypt: vi.fn(),
  nip04Decrypt: vi.fn(),
  nip44Encrypt: vi.fn(),
  nip44Decrypt: vi.fn(),
  setPackageName: vi.fn(),
  setNpub: vi.fn(),
  login: vi.fn(),
};

vi.mock('../AmberSignerService', () => ({
  AmberSignerService: {
    getInstance: () => mockSigner,
  },
}));

vi.mock('../DiagnosticLogger', () => ({
  diagLog: vi.fn(),
}));

import { AmberSignerManager } from './AmberSignerManager';
import { diagLog } from '../DiagnosticLogger';

describe('AmberSignerManager — missing-signer guard (crash regression)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    // Fresh singleton state: TTL cache must not leak between tests.
    (
      AmberSignerManager.prototype as unknown as {
        availabilityCache: unknown;
      }
    ).availabilityCache = null;
  });

  it('signEvent with uninstalled signer throws a clean error, cleans the session and logs', async () => {
    localStorage.setItem(
      'noornote_amber_session',
      JSON.stringify({
        packageName: 'com.greenart7c3.nostrsigner',
        pubkey: 'a'.repeat(64),
        npub: 'npub1test',
      })
    );
    mockSigner.isAvailable.mockResolvedValue(false);

    const manager = new AmberSignerManager();
    manager.restoreSession();

    await expect(
      manager.signEvent({
        kind: 1,
        content: 'hi',
        tags: [],
        created_at: 1,
        pubkey: 'a'.repeat(64),
      })
    ).rejects.toThrow('Signer app is not installed');

    // Session invalidated (next start lands on login, not the dead signer).
    expect(localStorage.getItem('noornote_amber_session')).toBeNull();
    expect(diagLog).toHaveBeenCalledWith(
      'system',
      'Signer app missing at call time',
      expect.objectContaining({ operation: 'signEvent' })
    );
  });

  it('signEvent with installed signer calls through (guard passes)', async () => {
    mockSigner.isAvailable.mockResolvedValue(true);
    mockSigner.signEvent.mockResolvedValue({
      signature: 'sig',
      event: '{"id":"1"}',
    });

    const manager = new AmberSignerManager();
    const result = await manager.signEvent({
      kind: 1,
      content: 'hi',
      tags: [],
      created_at: 1,
      pubkey: 'a'.repeat(64),
    });

    expect(result).toBe('{"id":"1"}');
    expect(mockSigner.signEvent).toHaveBeenCalledTimes(1);
    expect(diagLog).not.toHaveBeenCalled();
  });

  it('caches the availability check (no PackageManager query per sign)', async () => {
    mockSigner.isAvailable.mockResolvedValue(true);
    mockSigner.signEvent.mockResolvedValue({ signature: 's', event: '{}' });

    const manager = new AmberSignerManager();
    const event = {
      kind: 1,
      content: 'x',
      tags: [] as string[][],
      created_at: 1,
      pubkey: 'a'.repeat(64),
    };
    await manager.signEvent(event);
    await manager.signEvent(event);

    expect(mockSigner.isAvailable).toHaveBeenCalledTimes(1);
  });

  it('crypto paths are guarded too (nip44Encrypt with uninstalled signer)', async () => {
    mockSigner.isAvailable.mockResolvedValue(false);

    const manager = new AmberSignerManager();
    await expect(
      manager.nip44Encrypt('secret', 'b'.repeat(64))
    ).rejects.toThrow('Signer app is not installed');
    expect(mockSigner.nip44Encrypt).not.toHaveBeenCalled();
    expect(diagLog).toHaveBeenCalledWith(
      'system',
      'Signer app missing at call time',
      expect.objectContaining({ operation: 'nip44Encrypt' })
    );
  });
});
