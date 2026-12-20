import { STEP_IDS, type OnboardingStepId } from '../../src/plan.js';

/**
 * The promotion steps a direct sign-up does not run (not applicable to a register with no
 * promotion). The rest of the plan runs for a direct sign-up, so a fixture that counts the steps
 * that run uses `RUN_STEP_IDS`, and `STEP_IDS` counts every planned step.
 */
export const DIRECT_NOT_APPLICABLE: ReadonlySet<OnboardingStepId> = new Set<OnboardingStepId>([
  'import-key',
  'drain-demo',
  'export-demo',
  'import-promotion',
  'take-first-dump',
  'record-promoted',
  'retire-demo-name',
  'reset-demo-slot',
]);

export const RUN_STEP_IDS: readonly OnboardingStepId[] = STEP_IDS.filter(
  (id) => !DIRECT_NOT_APPLICABLE.has(id)
);
