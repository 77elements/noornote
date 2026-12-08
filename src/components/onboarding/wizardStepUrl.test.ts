/**
 * Wizard step URL parsing — one URL per step (docs/todos/
 * wizard-step-urls.md): /setup = step 1, /setup/stepN = step N.
 */

import { describe, expect, it } from 'vitest';
import { parseWizardStepParam } from './AccountSetupWizard';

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
