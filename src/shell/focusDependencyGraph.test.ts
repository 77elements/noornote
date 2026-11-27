import { describe, expect, it } from 'vitest';
import {
  canHideObject,
  FOCUS_HIDE_EFFECTS,
  hideBlockReason,
  hideImpact,
  sanitizeHiddenIds,
  visibleDomainIds,
} from './focusDependencyGraph';

/**
 * Registry stub mirroring the FOCUS_DOMAINS ids (subset + edge-less ids).
 * The graph data under test lives in FOCUS_DOMAIN_REQUIRES/LOCKED_DOMAINS
 * and FOCUS_HIDE_EFFECTS.
 */
const ALL_IDS = [
  'social',
  'articles',
  'media',
  'recipes',
  'messages',
  'notifications',
  'follows',
  'muted',
  'bookmarks',
  'profile',
  'bulk-delete',
];

/**
 * Full registry for the hide-impact tests — adds the edge-less domains
 * that carry FOCUS_HIDE_EFFECTS rows (tribes has an edge, so it stays
 * out of the ALL_IDS scenarios above on purpose).
 */
const GATE_IDS = [
  ...ALL_IDS,
  'tribes',
  'custom-emojis',
  'scheduled-posts',
  'search',
];

describe('canHideObject', () => {
  it('never hides a locked domain (profile)', () => {
    expect(canHideObject('profile', ALL_IDS, [])).toBe(false);
  });

  it('never offers hide for an already hidden domain', () => {
    expect(canHideObject('follows', ALL_IDS, ['follows'])).toBe(false);
  });

  it('hides edge-less domains while everything is visible', () => {
    // Nothing requires bulk-delete, it requires nothing blocking.
    expect(canHideObject('bulk-delete', ALL_IDS, [])).toBe(true);
    expect(canHideObject('bookmarks', ALL_IDS, [])).toBe(true);
  });

  it('blocks a domain required by a visible object (notifications)', () => {
    expect(canHideObject('notifications', ALL_IDS, [])).toBe(false);
  });

  it('unblocks notifications once no visible interactive object remains', () => {
    const hidden = ['social', 'articles', 'media', 'recipes'];
    expect(canHideObject('notifications', ALL_IDS, hidden)).toBe(true);
  });

  it('unblocks follows/muted once social is hidden', () => {
    expect(canHideObject('follows', ALL_IDS, ['social'])).toBe(true);
    expect(canHideObject('muted', ALL_IDS, ['social'])).toBe(true);
  });

  it('keeps notifications blocked while articles alone is visible', () => {
    expect(canHideObject('notifications', ALL_IDS, ['social'])).toBe(false);
  });
});

describe('hideBlockReason', () => {
  it('reports locked domains with their fixed reason', () => {
    const reason = hideBlockReason('profile', ALL_IDS, []);
    expect(reason?.kind).toBe('locked');
    expect(reason && reason.kind === 'locked' && reason.reason).toContain(
      'Login'
    );
  });

  it('names the visible requirers of a required domain', () => {
    const reason = hideBlockReason('notifications', ALL_IDS, []);
    expect(reason).toEqual({
      kind: 'required',
      requirers: ['social', 'articles', 'media', 'recipes'],
    });
  });

  it('shrinks the requirer list as requirers hide', () => {
    const hidden = ['social', 'articles'];
    expect(hideBlockReason('notifications', ALL_IDS, hidden)).toEqual({
      kind: 'required',
      requirers: ['media', 'recipes'],
    });
  });

  it('returns null for a hideable domain', () => {
    expect(hideBlockReason('bulk-delete', ALL_IDS, [])).toBeNull();
    expect(
      hideBlockReason('notifications', ALL_IDS, [
        'social',
        'articles',
        'media',
        'recipes',
      ])
    ).toBeNull();
  });
});

describe('visibleDomainIds', () => {
  it('returns the registry minus the hidden set', () => {
    expect(visibleDomainIds(ALL_IDS, ['social', 'bulk-delete'])).toEqual([
      'articles',
      'media',
      'recipes',
      'messages',
      'notifications',
      'follows',
      'muted',
      'bookmarks',
      'profile',
    ]);
  });
});

describe('sanitizeHiddenIds', () => {
  it('drops unknown ids and the locked domain', () => {
    expect(
      sanitizeHiddenIds(ALL_IDS, ['bookmarks', 'ghost', 'profile', 42])
    ).toEqual(['bookmarks']);
  });

  it('drops ids required by a visible object (stale storage)', () => {
    expect(sanitizeHiddenIds(ALL_IDS, ['notifications', 'follows'])).toEqual(
      []
    );
  });

  it('keeps ids whose requirers are themselves hidden', () => {
    // social hidden → its requirements (follows/muted) may stay hidden —
    // but only while NO other visible object needs them (articles/media
    // stay visible here → notifications still blocked).
    expect(sanitizeHiddenIds(ALL_IDS, ['social', 'follows', 'muted'])).toEqual([
      'social',
      'follows',
      'muted',
    ]);
    // All interactive requirers hidden → notifications may stay hidden.
    expect(
      sanitizeHiddenIds(ALL_IDS, [
        'social',
        'articles',
        'media',
        'recipes',
        'notifications',
      ])
    ).toEqual(['social', 'articles', 'media', 'recipes', 'notifications']);
  });

  it('resolves cascades iteratively (requirer dropped frees the required)', () => {
    // recipes requires articles; recipes visible → articles dropped. That
    // does NOT free notifications (recipes itself requires notifications).
    expect(sanitizeHiddenIds(ALL_IDS, ['articles', 'notifications'])).toEqual(
      []
    );
  });

  it('accepts non-array storage as empty', () => {
    expect(sanitizeHiddenIds(ALL_IDS, null)).toEqual([]);
    expect(sanitizeHiddenIds(ALL_IDS, 'nope')).toEqual([]);
  });
});

describe('FOCUS_HIDE_EFFECTS / hideImpact', () => {
  it('references only registry ids, with complete and unique rows', () => {
    for (const e of FOCUS_HIDE_EFFECTS) {
      expect(GATE_IDS).toContain(e.domainId);
      expect(e.consumer.length).toBeGreaterThan(0);
      expect(e.effect.length).toBeGreaterThan(0);
      expect(e.gate.length).toBeGreaterThan(0);
      expect(['affordance', 'machinery']).toContain(e.kind);
    }
    const keys = FOCUS_HIDE_EFFECTS.map(
      e => `${e.domainId}|${e.consumer}|${e.effect}`
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('answers the hide question for search (soft dependency)', () => {
    const impact = hideImpact('search', GATE_IDS, []);
    expect(impact.hardBlocked).toBe(false);
    expect(impact.effects).toHaveLength(1);
    expect(impact.effects[0].consumer).toBe('ProfileView');
    expect(impact.effects[0].kind).toBe('affordance');
  });

  it('answers the hide question for bookmarks (affordances + machinery)', () => {
    const impact = hideImpact('bookmarks', GATE_IDS, []);
    expect(impact.hardBlocked).toBe(false);
    expect(impact.effects).toHaveLength(4);
    expect(impact.effects.some(e => e.kind === 'machinery')).toBe(true);
  });

  it('answers the hide question for custom-emojis (composer + pickers)', () => {
    const impact = hideImpact('custom-emojis', GATE_IDS, []);
    expect(impact.hardBlocked).toBe(false);
    expect(impact.effects).toHaveLength(2);
    expect(impact.effects.map(e => e.kind)).toEqual([
      'affordance',
      'machinery',
    ]);
  });

  it('flags hard-blocked domains (notifications, profile)', () => {
    expect(hideImpact('notifications', GATE_IDS, []).hardBlocked).toBe(true);
    expect(hideImpact('profile', GATE_IDS, []).hardBlocked).toBe(true);
  });

  it('no longer flags a domain already hidden (block freed)', () => {
    const hidden = [
      'social',
      'articles',
      'media',
      'recipes',
      'marketplace',
      'live-streams',
    ];
    expect(hideImpact('notifications', GATE_IDS, hidden).hardBlocked).toBe(
      false
    );
  });
});
