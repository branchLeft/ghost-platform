import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  executeOnboarding,
  planOnboarding,
  type ExecutePorts,
  type RegisterEntry,
} from '../../src/index.js';
import { promotionHostPorts, type PromotionDeps } from '../../src/promotionHosts.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

// A direct sign-up's plan, requests, records and result must be exactly main's, whether the
// promotion switch is off (no deps) or on. The golden file was captured on origin/main by the same
// capture, with the promotion wrapper absent: test/fixtures/direct-parity.main.json.

const GOLDEN = JSON.parse(
  readFileSync(new URL('../fixtures/direct-parity.main.json', import.meta.url), 'utf8')
) as Record<string, unknown>;

const PRIVATE: RegisterEntry = {
  ...ENTRY,
  hostnames: [],
  mail: false,
  mediaMode: 's3',
  backups: false,
};

/** Every promotion port throws: a direct sign-up must reach none of them. */
function refusingDeps(): PromotionDeps {
  const boom = (): never => {
    throw new Error('a promotion port was used by a direct sign-up');
  };
  return {
    source: { record: boom, demoBindingOf: boom, demoOriginOf: boom },
    ledger: { append: boom, history: boom },
    spool: { put: boom, take: boom, drop: boom },
    marks: { markFailed: boom, markPromoted: boom },
    tenant: { send: boom, stream: boom },
    demo: { exportApproved: boom },
    drain: { drain: boom, undrain: boom },
    steps: { isComplete: boom },
    colourOf: boom,
    now: boom,
  } as unknown as PromotionDeps;
}

type Variant = 'plain' | 'switch-off' | 'switch-on';

async function capture(entry: RegisterEntry, variant: Variant) {
  const world = new World();
  world.entry = entry;
  const base = world.ports();
  const ports: ExecutePorts =
    variant === 'plain'
      ? base
      : {
          ...base,
          hosts: promotionHostPorts(
            base.hosts,
            variant === 'switch-on' ? refusingDeps() : undefined
          ),
        };
  const plan = await planOnboarding(APPROVAL.approvalId, ports);
  const result = await executeOnboarding(APPROVAL.approvalId, ports);
  return {
    plan: plan.steps,
    calls: world.calls.map((c) => ({ entryPoint: c.entryPoint, request: c.request })),
    records: world.state.records,
    result: {
      status: result.status,
      ran: result.ran,
      skipped: result.skipped,
      notApplicable: result.notApplicable,
    },
  };
}

describe('a direct sign-up is main, with the promotion switch on or off', () => {
  for (const variant of ['plain', 'switch-off', 'switch-on'] as const) {
    it(`${variant}: the plan, requests, records and result equal main's`, async () => {
      const got = {
        ENTRY: await capture(ENTRY, variant),
        PRIVATE: await capture(PRIVATE, variant),
      };
      expect(JSON.parse(JSON.stringify(got))).toEqual(GOLDEN);
    });
  }
});
