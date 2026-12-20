import { describe, expect, it } from 'vitest';
import { buildSteps, type OnboardingStepId } from '../../src/plan.js';
import { orderSteps } from '../../src/order.js';
import type { RegisterEntry } from '../../src/ports.js';

const BASE: RegisterEntry = {
  tenantId: 't',
  mediaFolder: 'm',
  stateFolder: 's',
  mediaBucket: 'b',
  appHostSlot: 'slot-1',
  hostnames: ['x.example'],
};

const orderOf = (entry: RegisterEntry): OnboardingStepId[] =>
  orderSteps(buildSteps(entry)).map((s) => s.id);

describe('promotion import steps', () => {
  it('run after the owner account and before publication, which waits for the status check', () => {
    const order = orderOf({ ...BASE, promotionId: 'promo-1' });
    const at = (id: OnboardingStepId): number => order.indexOf(id);
    expect(at('create-owner-account')).toBeLessThan(at('import-key'));
    expect(at('import-key')).toBeLessThan(at('export-demo'));
    expect(at('export-demo')).toBeLessThan(at('import-promotion'));
    expect(at('import-promotion')).toBeLessThan(at('confirm-import-status'));
    expect(at('confirm-import-status')).toBeLessThan(at('publish-hostnames'));
  });

  it('a direct sign-up has the import steps not applicable and still checks the status', () => {
    const steps = buildSteps(BASE);
    const find = (id: OnboardingStepId) => steps.find((s) => s.id === id)!;
    expect(find('import-key').notApplicable).toBe('direct-sign-up');
    expect(find('export-demo').notApplicable).toBe('direct-sign-up');
    expect(find('import-promotion').notApplicable).toBe('direct-sign-up');
    expect(find('confirm-import-status').notApplicable).toBeUndefined();
    expect(find('first-deploy').inputs['promotion_id']).toBeUndefined();
  });

  it('a promotion first deploy carries its promotion id, and the export runs on the demo host', () => {
    const steps = buildSteps({ ...BASE, promotionId: 'promo-1' });
    const find = (id: OnboardingStepId) => steps.find((s) => s.id === id)!;
    expect(find('first-deploy').inputs['promotion_id']).toBe('promo-1');
    expect(find('export-demo').entryPoint).toBe('demo-host');
    expect(find('publish-hostnames').dependsOn).toContain('confirm-import-status');
  });
});
