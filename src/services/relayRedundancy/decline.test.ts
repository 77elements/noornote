/**
 * Decline persistence logic (docs/todos/relay-redundancy-guard.md §7):
 * re-prompt ONLY on strict deterioration vs. the baseline — never
 * periodically. Storage is mocked; the module under test is the
 * baseline comparison + persistence round-trip.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, unknown>();

vi.mock('../PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: {
    getInstance: () => ({
      get: <T>(key: string, defaultValue: T): T =>
        store.has(key) ? (store.get(key) as T) : defaultValue,
      set: (key: string, value: unknown) => {
        store.set(key, value);
      },
      remove: (key: string) => {
        store.delete(key);
      },
    }),
  },
  StorageKeys: {
    RELAY_REDUNDANCY_DECLINED: 'noornote_relay_redundancy_declined_map',
  },
}));

import {
  clearDecline,
  getDecline,
  setDecline,
  shouldRepromptAfterDecline,
} from './decline';

const KEY = 'noornote_relay_redundancy_declined_map';

describe('decline baseline', () => {
  beforeEach(() => {
    store.clear();
  });

  it('stores and returns the decline', () => {
    setDecline({ write: 1, inbox: null });
    const decline = getDecline();
    expect(decline).not.toBeNull();
    expect(decline?.baseline).toEqual({ write: 1, inbox: null });
    expect(decline?.version).toBe(1);
    expect(store.get(KEY)).toBeDefined();
  });

  it('clearDecline removes it', () => {
    setDecline({ write: 1, inbox: null });
    clearDecline();
    expect(getDecline()).toBeNull();
    expect(store.has(KEY)).toBe(false);
  });

  it('no decline → always re-prompt', () => {
    expect(shouldRepromptAfterDecline({ write: 2, inbox: 2 })).toBe(true);
  });

  it('same state as at decline time → silent', () => {
    setDecline({ write: 1, inbox: 1 });
    expect(shouldRepromptAfterDecline({ write: 1, inbox: 1 })).toBe(false);
  });

  it('improvement → silent', () => {
    setDecline({ write: 1, inbox: 1 });
    expect(shouldRepromptAfterDecline({ write: 2, inbox: 3 })).toBe(false);
  });

  it('write deteriorated (1 → 0) → re-prompt', () => {
    setDecline({ write: 1, inbox: null });
    expect(shouldRepromptAfterDecline({ write: 0, inbox: null })).toBe(true);
  });

  it('inbox deteriorated → re-prompt', () => {
    setDecline({ write: null, inbox: 1 });
    expect(shouldRepromptAfterDecline({ write: null, inbox: 0 })).toBe(true);
  });

  it('previously-unknown deficiency surfaced → re-prompt', () => {
    setDecline({ write: 1, inbox: null });
    expect(shouldRepromptAfterDecline({ write: 1, inbox: 1 })).toBe(true);
  });

  it('non-issue now → silent even if it was an issue before', () => {
    setDecline({ write: 1, inbox: 1 });
    expect(shouldRepromptAfterDecline({ write: null, inbox: null })).toBe(
      false
    );
  });
});
