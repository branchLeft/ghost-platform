import { describe, expect, it } from 'vitest';
import { STEP_IDS, executeOnboarding, planOnboarding } from '../../src/index.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

// The customer's slug is recorded on every run-state record, so the alert on the ops host can name
// the customer. The value here is a placeholder; no real slug appears in the repository.
const SLUG = 'slug-placeholder';
const key = (id: string): string => `${ENTRY.tenantId}/${id}`;
const firstKey = key(STEP_IDS[0] as string);

const worldWithSlug = (): World => {
  const world = new World();
  world.entry = { ...ENTRY, slug: SLUG };
  return world;
};

describe('the plan carries the tenant slug from the register', () => {
  it('names the slug the register holds for the tenant', async () => {
    const plan = await planOnboarding(APPROVAL.approvalId, worldWithSlug().ports());
    expect(plan.tenantSlug).toBe(SLUG);
  });

  it('carries no slug when the register holds none', async () => {
    const plan = await planOnboarding(APPROVAL.approvalId, new World().ports());
    expect(plan.tenantSlug).toBeUndefined();
  });
});

describe('every run-state record names the tenant slug', () => {
  it('stamps each record of a full run with the slug', async () => {
    const world = worldWithSlug();
    await executeOnboarding(APPROVAL.approvalId, world.ports());
    expect(world.state.records.length).toBeGreaterThan(0);
    for (const record of world.state.records) {
      expect(record.tenantSlug).toBe(SLUG);
    }
  });

  it('stamps the record that stops a run, so a stop names the customer', async () => {
    const world = worldWithSlug();
    world.permanent.add(firstKey);
    const result = await executeOnboarding(APPROVAL.approvalId, world.ports());
    expect(result.status).toBe('stopped');
    const failed = world.state.records.find((r) => r.event === 'step-failed');
    expect(failed?.key).toBe(firstKey);
    expect(failed?.tenantSlug).toBe(SLUG);
  });

  it('adds no slug field when the register holds none', async () => {
    const world = new World();
    await executeOnboarding(APPROVAL.approvalId, world.ports());
    expect(world.state.records.length).toBeGreaterThan(0);
    for (const record of world.state.records) {
      expect(record).not.toHaveProperty('tenantSlug');
    }
  });
});
