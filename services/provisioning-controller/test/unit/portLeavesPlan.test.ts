import { describe, expect, it } from 'vitest';
import {
  executeOnboarding,
  planOnboarding,
  STEP_IDS,
  type RecordedApproval,
  type RegisterEntry,
  type StateRecord,
} from '../../src/index.js';
import { buildDepartureSteps } from '../../src/departurePlan.js';
import { buildSteps } from '../../src/plan.js';
import { invalidFields } from '../../src/validate.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

/**
 * The host owns a tenant's port and uid, so neither is a plan input. A plan that carried them
 * could not be made for a new tenant (the number is known only after the host has claimed it),
 * and recording the true number later would change the digest of every step that had already
 * completed and stop the run.
 */

const NO_PLACEMENT: RegisterEntry = (() => {
  const { legacyPlacement: _legacy, ...rest } = ENTRY;
  return rest;
})();

/** What the register's own file holds for the one finished run on a host (the 4 December run). */
const DEMO: RegisterEntry = {
  tenantId: '6f3c9a1e-2b7d-4e58-8a14-9d0c5b7e2f61',
  mediaFolder: 'demo-tenant',
  stateFolder: 'f3a9c1d27b4e86a05d19c7e2',
  mediaBucket: 'branchleft-media-demo-tenant',
  appHostSlot: 'demo-tenant',
  legacyPlacement: { port: 8101, uid: 30001 },
  hostnames: [],
  mail: false,
  backups: false,
  mediaMode: 's3',
  imageDigest: 'sha256:8c9f2dc488c03454609e6573674f10f27ca162a440ff3f5910eaab48bafd9f3d',
};
const DEMO_APPROVAL: RecordedApproval = {
  ...APPROVAL,
  approvalId: 'appr-demo',
  tenantId: DEMO.tenantId,
};

/**
 * Every step's input digest as the plan on origin/main (9d8386c4) recorded it for `DEMO`, in
 * plan order. Computed by that plan's own code (`buildSteps` at that commit), not by hand.
 * `moved` marks the six steps whose digest changes when the port and uid leave the plan.
 */
const RECORDED: readonly (readonly [id: string, digest: string, moved: boolean])[] = [
  [
    'confirm-register-assignment',
    '4b261d8e5c851fc664eb8b90e575d1bf6587824d6f8583514b87aca146ee2a49',
    true,
  ],
  ['create-database', '67960fc92b83a6f9b4e0b9b2d2ba1644c6bc641c18638001f8c859a96f1aace0', false],
  [
    'mint-media-credential',
    '9ccb32655db2e7497d31080b58d88d68774ee5e413bd16cf764afe4f34e5b8b1',
    false,
  ],
  ['render-host-secrets', 'e28005b1a4f0c7ab1cc662b09ea17f77cf442819e226a435de56342b7b8fa27b', true],
  ['render-compose-file', 'e28005b1a4f0c7ab1cc662b09ea17f77cf442819e226a435de56342b7b8fa27b', true],
  ['register-host-keys', '011bbcd5d6dfa9746aa378155233fbb47ce33ffd3bbcc83a93ad2230f763130c', false],
  [
    'create-app-host-slot',
    'e28005b1a4f0c7ab1cc662b09ea17f77cf442819e226a435de56342b7b8fa27b',
    true,
  ],
  ['publish-mail-dns', '45fb57a78322e762bfdadf1396f8be79a4c1f32372d4571614319515cc34f109', false],
  ['first-deploy', '58fbaa5b15500be8891bda98d2223071bbb661504a93b1bc61c3c943f4ed05bf', true],
  [
    'create-owner-account',
    '5736382d5b627d704f7d70c191c96e26ff96eae621d072f10e7a032b8e3539d1',
    false,
  ],
  ['publish-hostnames', 'd98928cab82da10637c414869577d0f1d623987da80e248a8696b5231cf8a80e', true],
  ['enrol-backups', 'd9ad3005fb231cffd6bc33b27f45034e30a683b889a2341b5aeb7aaf5207c2b8', false],
];

const at = '2026-12-04T14:00:00.000Z';
const finishedRun = (approvalId: string): StateRecord[] => [
  ...RECORDED.flatMap(([id, digest]): StateRecord[] => {
    const key = `${DEMO.tenantId}/${id}`;
    return [
      { at, approvalId, event: 'started', key, inputDigest: digest, attempt: 1 },
      { at, approvalId, event: 'complete', key, inputDigest: digest, attempt: 1 },
    ];
  }),
  { at, approvalId, event: 'run-complete' },
];

const demoWorld = (entry: RegisterEntry = DEMO): World => {
  const world = new World();
  world.approval = DEMO_APPROVAL;
  world.entry = entry;
  world.state.records.push(...finishedRun(DEMO_APPROVAL.approvalId));
  return world;
};

describe('the port and uid are not plan inputs', () => {
  it.each([
    ['an entry with no placement', NO_PLACEMENT],
    ['an entry that still carries the numbers of an earlier run', ENTRY],
  ])('no onboarding or departure step carries a port or a uid, for %s', (_name, entry) => {
    for (const step of [...buildSteps(entry), ...buildDepartureSteps(entry)]) {
      expect(Object.keys(step.inputs), step.id).not.toContain('port');
      expect(Object.keys(step.inputs), step.id).not.toContain('uid');
    }
  });

  it('plans a tenant that has no port or uid yet, as a new tenant has none until its host claims one', async () => {
    expect(invalidFields(NO_PLACEMENT)).toEqual([]);
    const world = new World();
    world.entry = NO_PLACEMENT;
    const plan = await planOnboarding(APPROVAL.approvalId, world.ports());
    expect(plan.steps.map((s) => s.id)).toEqual([...STEP_IDS]);
  });

  it('does not judge the numbers an earlier run carried: they are not an input, so none is refused', () => {
    expect(invalidFields({ ...ENTRY, legacyPlacement: { port: 80, uid: 0 } })).toEqual([]);
  });

  it('gives every step the same digest whatever the register holds for the port and uid', () => {
    const a = buildSteps(NO_PLACEMENT).map((s) => s.inputDigest);
    const b = buildSteps({ ...ENTRY, legacyPlacement: { port: 40000, uid: 30001 } }).map(
      (s) => s.inputDigest
    );
    const c = buildSteps({ ...ENTRY, legacyPlacement: { port: 40004, uid: 30002 } }).map(
      (s) => s.inputDigest
    );
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    const departing = (e: RegisterEntry): string[] =>
      buildDepartureSteps(e).map((s) => s.inputDigest);
    expect(departing({ ...ENTRY, legacyPlacement: { port: 40000, uid: 30001 } })).toEqual(
      departing(NO_PLACEMENT)
    );
  });
});

describe('a run that is part done when the host claim is recorded', () => {
  it('resumes: nothing already complete is stopped or run again, and the rest runs', async () => {
    const world = new World();
    world.entry = NO_PLACEMENT;
    world.failAlways.add(`${ENTRY.tenantId}/first-deploy`);
    const first = await executeOnboarding(APPROVAL.approvalId, world.ports(), {
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    });
    expect(first.status).toBe('stopped');
    expect(first.stoppedAt?.key).toBe(`${ENTRY.tenantId}/first-deploy`);

    // The host's number is now recorded: the register carries it where it did not before.
    world.entry = { ...ENTRY, legacyPlacement: { port: 40000, uid: 30001 } };
    world.failAlways.clear();
    world.calls.length = 0;
    const second = await executeOnboarding(APPROVAL.approvalId, world.ports());

    expect(second.status).toBe('complete');
    expect(second.stoppedAt).toBeUndefined();
    expect(second.skipped).toEqual(first.ran);
    expect(world.calls.map((c) => c.request.id)).not.toContain('confirm-register-assignment');
  });
});

describe('the finished run recorded before the port and uid left the plan', () => {
  it('moves the digest of exactly six steps, and the old digest is recognised for each', async () => {
    const plan = await planOnboarding(DEMO_APPROVAL.approvalId, demoWorld().ports());
    expect(plan.steps.map((s) => s.id).filter((id) => RECORDED.some(([r]) => r === id))).toEqual(
      RECORDED.map(([id]) => id)
    );
    for (const [id, old, moved] of RECORDED) {
      const step = plan.steps.find((s) => s.id === id);
      if (moved) {
        expect(step?.inputDigest, id).not.toBe(old);
        expect(step?.priorDigest, id).toBe(old);
      } else {
        expect(step?.inputDigest, id).toBe(old);
        expect(step?.priorDigest, id).toBeUndefined();
      }
    }
    expect(RECORDED.filter(([, , moved]) => moved).map(([id]) => id)).toEqual([
      'confirm-register-assignment',
      'render-host-secrets',
      'render-compose-file',
      'create-app-host-slot',
      'first-deploy',
      'publish-hostnames',
    ]);
  });

  it('reads as complete: no step is run again, none is refused, and nothing is written but the run-complete line', async () => {
    const world = demoWorld();
    const before = world.state.records.length;
    const result = await executeOnboarding(DEMO_APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('complete');
    expect(result.stoppedAt).toBeUndefined();
    expect(result.ran).toEqual([`${DEMO.tenantId}/confirm-import-status`]);
    expect(result.skipped).toEqual(RECORDED.map(([id]) => `${DEMO.tenantId}/${id}`));
    expect(world.calls.map((c) => c.request.id)).toEqual(['confirm-import-status']);
    expect(world.state.records.slice(before).map((r) => r.event).at(-1)).toBe('run-complete');
    expect(world.state.records.slice(before).filter((r) => r.event === 'started').map((r) => r.key)).toEqual([
      `${DEMO.tenantId}/confirm-import-status`,
    ]);
  });

  it.each([
    [
      'the file register now carries other numbers',
      { ...DEMO, legacyPlacement: { port: 8102, uid: 30001 } },
    ],
    [
      'the register carries none (read from the database)',
      (() => {
        const { legacyPlacement: _l, ...rest } = DEMO;
        return rest;
      })(),
    ],
    ['the slot has changed', { ...DEMO, appHostSlot: 'other-slot' }],
  ] as const)(
    'stops at the first moved step and runs no host step when %s',
    async (_name, entry) => {
      const world = demoWorld(entry);
      const result = await executeOnboarding(DEMO_APPROVAL.approvalId, world.ports());

      expect(result.status).toBe('stopped');
      expect(result.stoppedAt).toEqual({
        key: `${DEMO.tenantId}/confirm-register-assignment`,
        reason: 'input-changed',
      });
      expect(result.ran).toEqual([]);
      expect(world.calls).toEqual([]);
    }
  );

  it('does not take a digest for a different step as the old digest of this one', async () => {
    // render-host-secrets and render-compose-file share a digest; a record for one is not the other's.
    const world = demoWorld();
    world.state.records.splice(
      0,
      world.state.records.length,
      ...finishedRun(DEMO_APPROVAL.approvalId).filter(
        (r) => r.key !== `${DEMO.tenantId}/render-compose-file`
      )
    );
    const result = await executeOnboarding(DEMO_APPROVAL.approvalId, world.ports());
    expect(result.status).toBe('complete');
    expect(result.ran).toEqual([
      `${DEMO.tenantId}/render-compose-file`,
      `${DEMO.tenantId}/confirm-import-status`,
    ]);
    // Only the step the history lacks is run, with the new digest; the stack file is the host's to judge.
    expect(world.calls.map((c) => c.request.id)).toEqual([
      'render-compose-file',
      'confirm-import-status',
    ]);
  });
});
