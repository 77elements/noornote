/**
 * Wizard step URL parsing — one URL per step (docs/todos/
 * wizard-step-urls.md): /setup = step 1, /setup/stepN = step N.
 */

import { describe, expect, it } from 'vitest';
import {
  parseWizardStepParam,
  parseWizardUrlParam,
} from './AccountSetupWizard';

describe('parseWizardStepParam', () => {
  it('bare /setup (no param) → null (caller shows step 1)', () => {
    expect(parseWizardStepParam(undefined, 9)).toBeNull();
  });

  it('step1 → index 0, step2 → index 1', () => {
    expect(parseWizardStepParam('step1', 9)).toBe(0);
    expect(parseWizardStepParam('step2', 9)).toBe(1);
    expect(parseWizardStepParam('step10', 10)).toBe(9);
  });

  it('out-of-range steps clamp to the last step', () => {
    expect(parseWizardStepParam('step99', 9)).toBe(8);
  });

  it('malformed params → null', () => {
    expect(parseWizardStepParam('foo', 9)).toBeNull();
    expect(parseWizardStepParam('step0', 9)).toBeNull();
    expect(parseWizardStepParam('steps3', 9)).toBeNull();
    expect(parseWizardStepParam('Step3', 9)).toBeNull();
  });
});

describe('parseWizardUrlParam', () => {
  it('bare /setup (no param) → null (caller shows step 1)', () => {
    expect(parseWizardUrlParam(undefined, 9)).toBeNull();
  });

  it('plain step → no pack', () => {
    expect(parseWizardUrlParam('step5', 9)).toEqual({
      stepIndex: 4,
      packNaddr: null,
    });
  });

  it('pack deep link → step + naddr', () => {
    expect(parseWizardUrlParam('step5/naddr1abc', 9)).toEqual({
      stepIndex: 4,
      packNaddr: 'naddr1abc',
    });
  });

  it('step1 deep link keeps the explicit segment', () => {
    expect(parseWizardUrlParam('step1/naddr1abc', 9)).toEqual({
      stepIndex: 0,
      packNaddr: 'naddr1abc',
    });
  });

  it('out-of-range step clamps to the last step (pack rides along)', () => {
    expect(parseWizardUrlParam('step99/naddr1abc', 9)).toEqual({
      stepIndex: 8,
      packNaddr: 'naddr1abc',
    });
  });

  it('malformed step or empty pack → null / no pack', () => {
    expect(parseWizardUrlParam('foo/naddr1abc', 9)).toBeNull();
    expect(parseWizardUrlParam('step0/naddr1abc', 9)).toBeNull();
    expect(parseWizardUrlParam('step5/', 9)).toEqual({
      stepIndex: 4,
      packNaddr: null,
    });
  });
});
