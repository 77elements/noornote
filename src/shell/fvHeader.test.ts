/**
 * The FV header contract (fvHeader.ts) — regression pin for the
 * unification rounds (2026-11-27). Every focused view's header — on
 * EVERY breakpoint — is `.fv-header.l-row--split` with BOTH cells
 * always present (the composer cell stays empty when there is no
 * write affordance / lead), the control cluster in the fixed order
 * (sidebar-left reading: Settings, Scroll-to-top, Back, Close —
 * sidebar-right is the CSS direction mirror, DOM order never
 * changes). THE structural exception: the social timeline's list
 * state mounts `.fv-header-timeline` instead — on every breakpoint.
 *
 * The contract lives in code (fvHeader.ts, consumed by focusStage.ts)
 * — these tests pin the constants AND the sources, so a divergent
 * header assignment or a resurrected FAB fails the build.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FV_HEADER_ROW_CLASS,
  FV_HEADER_CONTROLS_ORDER,
  FV_HEADER_TIMELINE_CLASS,
} from './fvHeader';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(join(HERE, p), 'utf8');

describe('fv header contract — constants', () => {
  it('the unified row is fv-header on the l-row--split molecule', () => {
    expect(FV_HEADER_ROW_CLASS).toBe('fv-header l-row--split');
  });

  it('the control cluster order is the sidebar-left reading', () => {
    // Settings, Scroll-to-top, Back, Close (Close outermost, on the
    // drawer-opposite edge). Sidebar right renders the mirrored READING
    // via the CSS direction flip — the DOM order is static.
    expect(FV_HEADER_CONTROLS_ORDER).toEqual([
      'settings',
      'scroll-top',
      'back',
      'close',
    ]);
  });

  it('the timeline exception keeps its own header class', () => {
    expect(FV_HEADER_TIMELINE_CLASS).toBe('fv-header-timeline');
  });
});

describe('fv header contract — sources', () => {
  const focusStage = read('./focusStage.ts');

  it('mountFvHeader builds the row from the contract constant', () => {
    expect(focusStage).toContain('bar.className = FV_HEADER_ROW_CLASS;');
  });

  it('the only literal fv-header-timeline assignment is the exception', () => {
    // The unified contract: EVERY FV header is the one row (the
    // constant above) — the only allowed literal assignment is the
    // timeline exception. Any second variant (the old
    // `fv-header l-spread`, ad-hoc strings) fails here.
    const assignments = focusStage.match(
      /(?:bar|header)\.className = 'fv-header[^']*'/g
    );
    expect(assignments).toEqual(["bar.className = 'fv-header-timeline'"]);
  });

  it('the generic header carries the in-header data attribute', () => {
    // The timeline view's dropdown closer treats the header as chrome —
    // same contract as #fv-header-timeline.
    expect(focusStage).toContain(`bar.setAttribute('data-fv-header', '');`);
  });

  it('the floating write FAB and the wide-only header row stay dead', () => {
    // The composer affordance rides the header (quill) since the
    // unification — the old bottom FAB and the wide-only
    // dropdowns/actions row must not come back.
    expect(focusStage).not.toContain('post-focus-object');
    expect(focusStage).not.toContain('contentFab');
    expect(focusStage).not.toContain('fv-header__actions');
    expect(focusStage).not.toContain('fv-header__dropdowns');
  });

  it('the molecule is a wrap-free two-group split; .l-spread is gone', () => {
    const layouts = read('../styles/molecules/_layouts.scss');
    // No surviving .l-spread RULE (a historical comment mention is fine).
    expect(layouts.match(/\.l-spread\s*[,{]/g)).toBeNull();
    // Column flow + space-between: the row can never wrap.
    expect(layouts).toMatch(
      /\.l-row--split \{[^}]*grid-auto-flow: column;[^}]*justify-content: space-between;/
    );
  });

  it('the stylesheet carries no FAB block anymore', () => {
    const shell = read('../styles/components/_focus-shell.scss');
    expect(shell).not.toContain('.post-focus-object');
    expect(shell).toContain('fv-header__nav');
  });
});
