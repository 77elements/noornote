/**
 * v2 Focus-UI dropdown exception — regression guard for the reaction pills.
 *
 * What broke: the shell's v2 outline aesthetic (`html.ui--focus .nn-dropdown`
 * → 2px accent ring on every dropdown trigger) reached the reaction pulldown
 * pills rendered by buildEmojiMenu(). The pills' own v1 badge-row already
 * paints a 1px hover border — the ring doubled it into a two-ring hover
 * state, and even the idle pill carried the foreign 2px ring.
 *
 * The exception is keyed to the COMPONENT (.reaction-menu), not to a host
 * container: buildEmojiMenu() is the single creation site and the same
 * pulldown renders inside the LikesList reaction tree AND the analytics
 * modal — a container-scoped exception (.likes-list) would leak the ring
 * back into the analytics host. Icon dropdowns (--icon variant) never carry
 * the class and keep the full v2 look.
 *
 * Like cssPipeline.test.ts this compiles the REAL stylesheet and asserts the
 * shipped cascade, not the source.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const run = promisify(execFile);

let compiled = '';

interface CssRule {
  selector: string;
  body: string;
}

const rules = (): CssRule[] =>
  [...compiled.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
    selector: m[1].trim(),
    body: m[2],
  }));

beforeAll(async () => {
  const sassBin = resolve(__dirname, '../../node_modules/.bin/sass');
  const { stdout } = await run(sassBin, ['src/styles/main.scss'], {
    cwd: resolve(__dirname, '../..'),
  });
  compiled = stdout;
}, 120_000);

describe('v2 dropdown exception for reaction pulldowns (compiled cascade)', () => {
  it('scopes the v2 trigger ring to non-reaction, non-ISL dropdowns via the chained exclusions', () => {
    const v2Ring = rules().find(
      r =>
        r.selector ===
          'html.ui--focus .nn-dropdown:not(.reaction-menu):not(.isl-repost-menu) .nn-dropdown__trigger' &&
        r.body.includes('border: 2px solid var(--color-4)')
    );
    expect(
      v2Ring,
      'the v2 outline block lost its exclusions (reaction menus + the ISL repost menu keep the v1 recipe)'
    ).toBeTruthy();
  });

  it('reaction menu triggers keep the v1 recipe (no ring under the shell gate)', () => {
    // A selector may legitimately carry the exclusion itself (:not(.reaction-menu))
    // — strip it before testing whether a rule TARGETS reaction menus.
    const ringed = rules().filter(
      r =>
        r.selector
          .replace(/:not\(\.reaction-menu\)/g, '')
          .includes('.reaction-menu') &&
        r.selector.includes('html.ui--focus') &&
        r.selector.includes('.nn-dropdown__trigger') &&
        r.body.includes('border: 2px')
    );
    expect(ringed).toEqual([]);
  });

  it('icon dropdown variants keep the v2 look (exception must not touch them)', () => {
    const iconRule = rules().find(
      r =>
        r.selector === 'html.ui--focus .nn-dropdown--icon .nn-dropdown__trigger'
    );
    expect(
      iconRule,
      'the icon trigger circle-geometry rule went missing'
    ).toBeTruthy();
    expect(iconRule?.body).toContain('border-radius: 50%');
    // The exception must never be folded into the icon variant rule — icon
    // dropdowns elsewhere (composer, chrome) rely on the ring, not v1.
    expect(iconRule?.selector).not.toContain(':not(');
  });

  it('every shell-gated dropdown trigger/menu rule either excludes reactions or is the icon variant', () => {
    const offenders = rules()
      .filter(
        r =>
          r.selector.includes('html.ui--focus') &&
          (r.selector.includes('.nn-dropdown__trigger') ||
            r.selector.includes('.nn-dropdown__menu'))
      )
      .filter(r => !r.selector.includes(':not(.reaction-menu)'))
      .filter(r => !r.selector.includes('.nn-dropdown--icon'));
    expect(
      offenders.map(r => r.selector),
      'a v2-scoped dropdown rule reaches reaction menus — the pill hover border would double again'
    ).toEqual([]);
  });
});
