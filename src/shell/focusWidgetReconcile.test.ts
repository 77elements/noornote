/**
 * focusWidgetReconcile tests — the Inventory Principle's decision core.
 *
 * Gate + reconcile are pure; the wiring test reads the stage source
 * directly (the 2026-11-30 widget-loss regression lived in wiring no test
 * infrastructure could reach — now it fails the build instead).
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  WIDGETS_BY_DOMAIN,
  WIDGET_IDS,
  domainOfWidget,
  reconcileWidgetHosts,
  widgetAllowed,
  type FocusWidgetLike,
  type WidgetGateDeps,
} from './focusWidgetReconcile';

const widget = (): FocusWidgetLike => ({ setFocusHost: () => {} });

const ALL_ON: WidgetGateDeps = {
  hidden: [],
  liveStreams: { enabled: true, sidebarWidget: true, backgroundPin: false },
  nostrMajlis: { sidebarWidget: true, quranDaily: true },
  btcPrice: { enabled: true, sidebarWidget: true },
  trending: { enabled: true, sidebarWidget: true },
  walletBalance: { connected: true },
  webUpdate: { available: true },
  whatsNew: { dismissed: false },
};

describe('widgetAllowed — Inventory Principle entitlement gate', () => {
  it('every flag-driven widget id is entitled with all flags ON', () => {
    // The mini-player is transient (background pin), not flag-driven —
    // covered by its own test below.
    for (const id of WIDGET_IDS) {
      if (id === 'live-streams-mini-player') continue;
      expect(widgetAllowed(id, ALL_ON)).toBe(true);
    }
  });

  it('an unknown id is never entitled', () => {
    expect(widgetAllowed('no-such-widget', ALL_ON)).toBe(false);
  });

  it('hidden domain → not entitled (no ensure-load for hidden domains)', () => {
    const deps: WidgetGateDeps = {
      ...ALL_ON,
      hidden: [domainOfWidget('btc-price') as string],
    };
    expect(widgetAllowed('btc-price', deps)).toBe(false);
  });

  it('a HIDDEN domain does not leak entitlement to its sibling widgets', () => {
    const deps: WidgetGateDeps = { ...ALL_ON, hidden: ['live-streams'] };
    expect(widgetAllowed('live-streams', deps)).toBe(false);
    expect(widgetAllowed('live-streams-mini-player', deps)).toBe(false);
  });

  it('btc-price: master OFF → not entitled (no zombie runtime)', () => {
    expect(
      widgetAllowed('btc-price', {
        ...ALL_ON,
        btcPrice: { enabled: false, sidebarWidget: true },
      })
    ).toBe(false);
  });

  it('btc-price: widget switch OFF → not entitled', () => {
    expect(
      widgetAllowed('btc-price', {
        ...ALL_ON,
        btcPrice: { enabled: true, sidebarWidget: false },
      })
    ).toBe(false);
  });

  it('live-streams: master OFF with widget switch ON → not entitled', () => {
    expect(
      widgetAllowed('live-streams', {
        ...ALL_ON,
        liveStreams: {
          enabled: false,
          sidebarWidget: true,
          backgroundPin: false,
        },
      })
    ).toBe(false);
  });

  it('mini-player rides the background pin only (independent of the widget switch)', () => {
    expect(
      widgetAllowed('live-streams-mini-player', {
        ...ALL_ON,
        liveStreams: {
          enabled: false,
          sidebarWidget: false,
          backgroundPin: true,
        },
      })
    ).toBe(true);
  });

  it('wallet-balance: no live NWC connection → no widget', () => {
    expect(
      widgetAllowed('wallet-balance', {
        ...ALL_ON,
        walletBalance: { connected: false },
      })
    ).toBe(false);
  });

  it('web-update: no newer deployment detected → no widget', () => {
    expect(
      widgetAllowed('web-update', {
        ...ALL_ON,
        webUpdate: { available: false },
      })
    ).toBe(false);
  });

  it('wallet-balance: object hidden in the SV → no widget (even connected)', () => {
    expect(
      widgetAllowed('wallet-balance', {
        ...ALL_ON,
        hidden: ['wallet-balance'],
        walletBalance: { connected: true },
      })
    ).toBe(false);
  });

  it('whats-new hint: entitled by default, gone once dismissed for this version', () => {
    expect(widgetAllowed('whats-new', ALL_ON)).toBe(true);
    // Dismissed for this version → gone; the next release bumps
    // __APP_VERSION__ and the hint re-entitles itself.
    expect(
      widgetAllowed('whats-new', {
        ...ALL_ON,
        whatsNew: { dismissed: true },
      })
    ).toBe(false);
  });

  it('majlis quran widget rides quranDaily, not the sidebar switch', () => {
    expect(
      widgetAllowed('nostr-majlis-quran', {
        ...ALL_ON,
        nostrMajlis: { sidebarWidget: false, quranDaily: true },
      })
    ).toBe(true);
    expect(
      widgetAllowed('nostr-majlis-quran', {
        ...ALL_ON,
        nostrMajlis: { sidebarWidget: true, quranDaily: false },
      })
    ).toBe(false);
  });
});

describe('reconcileWidgetHosts — host lifecycle decisions', () => {
  const ids = ['btc-price', 'wallet-balance'] as const;

  it('runtime ready + no host → mount with the resolved widget', () => {
    const w = widget();
    const actions = reconcileWidgetHosts(
      ids,
      new Map([['btc-price', w]]),
      new Map()
    );
    expect(actions).toEqual([{ kind: 'mount', id: 'btc-price', widget: w }]);
  });

  it('unchanged instance + existing host → zero actions', () => {
    const w = widget();
    const actions = reconcileWidgetHosts(
      ids,
      new Map([['btc-price', w]]),
      new Map([['btc-price', w]])
    );
    expect(actions).toEqual([]);
  });

  it('replaced instance + existing host → rebind with the NEW widget', () => {
    const stale = widget();
    const fresh = widget();
    const actions = reconcileWidgetHosts(
      ids,
      new Map([['btc-price', fresh]]),
      new Map([['btc-price', stale]])
    );
    expect(actions).toEqual([
      { kind: 'rebind', id: 'btc-price', widget: fresh },
    ]);
  });

  it('dead runtime + stale host → drop (session boundary after logout)', () => {
    const actions = reconcileWidgetHosts(
      ids,
      new Map([['btc-price', null]]),
      new Map([['btc-price', widget()]])
    );
    expect(actions).toEqual([{ kind: 'drop', id: 'btc-price' }]);
  });

  it('unresolved id without host → nothing (no phantom mount)', () => {
    const actions = reconcileWidgetHosts(ids, new Map(), new Map());
    expect(actions).toEqual([]);
  });
});

describe('widget registry sanity', () => {
  it('every widget id maps to a domain', () => {
    for (const id of WIDGET_IDS) {
      // web-update is core chrome backed by WebUpdateCheck state — no SV
      // object exists to hide, so it has no domain by design.
      if (id === 'web-update') continue;
      expect(domainOfWidget(id)).toBeDefined();
    }
  });

  it('every registered widget id is a known WIDGET_IDS entry (no drift)', () => {
    const known = Object.values(WIDGETS_BY_DOMAIN).flat();
    for (const id of known) {
      expect((WIDGET_IDS as readonly string[]).includes(id)).toBe(true);
    }
  });
});

describe('Inventory Principle — session-boundary re-arm wiring (2026-11-30 regression)', () => {
  // The hard gate: the bug lived in wiring — the stage's user:login
  // listener must re-arm the widget hosts, or the machinery delta (which
  // keeps widget addons on BOTH sides on purpose) never re-loads them and
  // the sidebar stays empty until reload. No DOM test infra exists for the
  // stage, so the wiring itself is asserted against the source.
  const HERE = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(HERE, 'focusStage.ts'), 'utf8');

  const loginListener = (): string => {
    const start = source.indexOf("on('user:login'");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf('window.addEventListener', start);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it('the user:login listener re-applies the focus machinery', () => {
    expect(loginListener()).toContain('reapplyFocusMachinery()');
  });

  it('the user:login listener re-arms the sidebar widgets', () => {
    expect(loginListener()).toContain('this.remountWidgets()');
  });

  it('remountWidgets still reconciles through the tested pure core', () => {
    expect(source).toContain('reconcileWidgetHosts(');
  });
});
