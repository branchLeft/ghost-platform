import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SLOT_COUNT } from '../src/demoStates.js';
import type * as ProvisionerModule from '../src/provisioner/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { OwnerDb } from '../src/owner/index.js';
import type { MoveApprovalInput } from '../src/owner/moveApproval.js';
import { demoStopRequest, moveApproval } from '../src/schema.js';
import { attemptAgainstDemoLock } from './demoStopLock.js';
import { createFixture, rootMessage, signUpFromTrial, type Fixture } from './helpers.js';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.js';

// Each guard that keeps a move approval and a stop apart is proven by sabotage:
// one mechanism is broken at a time (in a copy of the real TypeScript source, or
// in the trigger function on the fixture database), and the expectation that
// depends on it must go red. The GREEN case runs the real code.

const PROVISIONER_SOURCE = 'provisioner/index.ts';
const GUARD_FILE = fileURLToPath(
  new URL('../drizzle/0044_move_approval_stop_guard.sql', import.meta.url)
);

// The guard's text as committed: the statement that creates the function, read from 0044.
const GUARD_SQL = (() => {
  const statement = readFileSync(GUARD_FILE, 'utf-8')
    .split('--> statement-breakpoint')
    .find((chunk) =>
      chunk.includes('CREATE OR REPLACE FUNCTION "portal"."move_approval_stop_guard"')
    );
  if (statement === undefined) throw new Error('0044 does not create the guard function');
  return statement.trim();
})();

type Provisioning = typeof ProvisionerModule;

let fx: Fixture;
let provisioner: ProvisionerDb;
let owner: OwnerDb;
/** Cycles through the valid slots, as demoStop.test.ts does. */
let nextSlot = 0;
function takeSlot(): number {
  const slot = nextSlot;
  nextSlot = (nextSlot + 1) % SLOT_COUNT;
  return slot;
}

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
  cleanupSabotageTmp();
});

async function approve(tenantId: string, demoId: string, requestId = randomUUID()): Promise<void> {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  await fx.adminDb.insert(moveApproval).values({
    approvalId: randomUUID(),
    requestId,
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date(now.getTime() - 60_000),
    consentWordingVersion: 'v1',
    approvedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    signature: null,
    state: 'live',
  });
}

/** A renewal of the request's approval, written the way the owner's writer writes one. */
function renewalOf(tenantId: string, demoId: string, requestId: string): MoveApprovalInput {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  return {
    approvalId: randomUUID(),
    requestId,
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date(now.getTime() - 60_000),
    consentWordingVersion: 'v1',
    approvedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    signature: null,
  };
}

async function askStop(demoId: string): Promise<void> {
  await fx.adminDb.insert(demoStopRequest).values({ demoId });
}

/**
 * The real expectation, run against a broken copy, must fail with `mechanism` in
 * its message: a crash or a setup error does not match and so fails the test.
 */
async function goesRed(mechanism: RegExp, check: () => Promise<void>): Promise<void> {
  await expect(check(), 'the broken copy must turn its expectation red').rejects.toThrow(mechanism);
}

/** A LIVE demo on a fresh slot of the real tenant flow. */
async function liveDemo(name: string): Promise<{ tenantId: string; demoId: string; slot: number }> {
  const slot = takeSlot();
  const { tenantId, demoId } = await signUpFromTrial(fx, slot, name);
  return { tenantId, demoId, slot };
}

/** The provisioner module with one source fragment replaced; the fragment must occur exactly once. */
async function mutantProvisioner(from: string, to: string): Promise<ProvisionerDb> {
  const module = await importSabotaged<Provisioning>(PROVISIONER_SOURCE, from, to);
  return new module.ProvisionerDb(fx.provisioner);
}

/**
 * Replaces one fragment of the guard function on the fixture database for the
 * length of `body`, then restores the committed text, even when `body` fails.
 */
async function withGuard(from: string, to: string, body: () => Promise<void>): Promise<void> {
  if (GUARD_SQL.split(from).length !== 2) {
    throw new Error('the guard mutation target must occur exactly once in 0044');
  }
  await fx.admin.query(GUARD_SQL.replace(from, to));
  try {
    await body();
  } finally {
    await fx.admin.query(GUARD_SQL);
  }
}

describe('the move approval and stop guards, real code', () => {
  it('GREEN: the real code refuses a stop claim and a kill for a demo with a move approval, and an approval after a stop', async () => {
    const approved = await liveDemo('green-approved');
    await approve(approved.tenantId, approved.demoId);
    await askStop(approved.demoId);
    expect(
      await provisioner.claimStop(approved.demoId, String(approved.slot)),
      'the real claimStop must refuse a demo with a move approval'
    ).toBe(false);
    const killRefusal = await provisioner
      .markKilled(approved.demoId)
      .then(() => 'killed', rootMessage);
    expect(killRefusal, 'the real markKilled must refuse a demo with a move approval').toMatch(
      /has a move approval/
    );

    const stopped = await liveDemo('green-stopped');
    await askStop(stopped.demoId);
    const approvalRefusal = await approve(stopped.tenantId, stopped.demoId).then(
      () => 'approved',
      rootMessage
    );
    expect(approvalRefusal, 'the real trigger must refuse an approval after a stop').toMatch(
      /has a stop/
    );
  });
});

describe('the TypeScript guards, sabotaged one at a time', () => {
  it('RED (a): claimStop without its approval check stops a demo that has a move approval', async () => {
    const mutant = await mutantProvisioner(
      'if (await moveApprovalExists(tx, demoId)) return false;',
      'if (false) return false;'
    );
    const demo = await liveDemo('sabotage-a');
    await approve(demo.tenantId, demo.demoId);
    await askStop(demo.demoId);
    await goesRed(/claimStop must refuse a demo with a move approval/, async () => {
      expect(
        await mutant.claimStop(demo.demoId, String(demo.slot)),
        'claimStop must refuse a demo with a move approval'
      ).toBe(false);
    });
  });

  it('RED (b): markKilled without its approval check kills a demo that has a move approval', async () => {
    const mutant = await mutantProvisioner(
      'if (await moveApprovalExists(tx, demoId)) {',
      'if (false) {'
    );
    const demo = await liveDemo('sabotage-b');
    await approve(demo.tenantId, demo.demoId);
    await goesRed(/markKilled must refuse a demo with a move approval/, async () => {
      const refusal = await mutant.markKilled(demo.demoId).then(() => 'killed', rootMessage);
      expect(refusal, 'markKilled must refuse a demo with a move approval').toMatch(
        /has a move approval/
      );
    });
  });

  it('RED (e1): claimStop without its demo lock does not wait for a session holding the lock', async () => {
    const mutant = await mutantProvisioner(
      'await lockDemoApprovals(tx, demoId);\n      if (!(await lockDemo(tx, demoId))) return false;',
      'if (!(await lockDemo(tx, demoId))) return false;'
    );
    const demo = await liveDemo('sabotage-e1');
    await askStop(demo.demoId);
    await goesRed(/claimStop must wait for the demo lock/, async () => {
      const attempt = await attemptAgainstDemoLock(fx.adminDb, demo.demoId, () =>
        mutant.claimStop(demo.demoId, String(demo.slot))
      );
      expect(attempt.settledWhileHeld, 'claimStop must wait for the demo lock').toBe(false);
    });
  });

  it('RED (e2): markKilled without its demo lock does not wait for a session holding the lock', async () => {
    const mutant = await mutantProvisioner(
      'await lockDemoApprovals(tx, demoId);\n      if (!(await lockDemo(tx, demoId))) throw new UnknownDemoError',
      'if (!(await lockDemo(tx, demoId))) throw new UnknownDemoError'
    );
    const demo = await liveDemo('sabotage-e2');
    await goesRed(/markKilled must wait for the demo lock/, async () => {
      const attempt = await attemptAgainstDemoLock(fx.adminDb, demo.demoId, () =>
        mutant.markKilled(demo.demoId)
      );
      expect(attempt.settledWhileHeld, 'markKilled must wait for the demo lock').toBe(false);
    });
  });
});

describe('the stop claim guards, sabotaged one at a time', () => {
  it('RED (g): claimStop without its stop-table check claims a trial that is not on the stop table', async () => {
    const mutant = await mutantProvisioner(
      'if (!(await stopRequestExists(tx, demoId))) return false;',
      'if (false) return false;'
    );
    const demo = await liveDemo('sabotage-g');
    await goesRed(/claimStop must refuse a trial that is not on the stop table/, async () => {
      expect(
        await mutant.claimStop(demo.demoId, String(demo.slot)),
        'claimStop must refuse a trial that is not on the stop table'
      ).toBe(false);
    });
  });

  it('RED (h): claimStop without its slot match resets a slot the trial does not hold', async () => {
    const mutant = await mutantProvisioner(
      'return bound !== undefined && String(bound.slot) === slot;',
      'return bound !== undefined;'
    );
    const demo = await liveDemo('sabotage-h');
    await askStop(demo.demoId);
    await goesRed(/claimStop must refuse a slot the trial does not hold/, async () => {
      for (const wrong of [demo.slot + 1000, (demo.slot + 1) % SLOT_COUNT]) {
        expect(
          await mutant.claimStop(demo.demoId, String(wrong)),
          'claimStop must refuse a slot the trial does not hold'
        ).toBe(false);
      }
    });
  });

  it('RED (i): claimStop without its running-state check resets a promoted trial', async () => {
    const mutant = await mutantProvisioner(
      'if (latest === undefined || !RUNNING_STATES.includes(latest.toState)) return false;',
      'if (latest === undefined) return false;'
    );
    const demo = await liveDemo('sabotage-i');
    await askStop(demo.demoId);
    await provisioner.transition(demo.demoId, 'PROMOTING');
    await provisioner.transition(demo.demoId, 'PROMOTED');
    await goesRed(/claimStop must refuse a trial that is no longer running/, async () => {
      expect(
        await mutant.claimStop(demo.demoId, String(demo.slot)),
        'claimStop must refuse a trial that is no longer running'
      ).toBe(false);
    });
  });
});

describe('the trigger guard, sabotaged one at a time on the fixture database', () => {
  it('RED (c): the trigger without its stop refusal approves a demo that has a stop on record', async () => {
    await goesRed(/the trigger must refuse a move approval for a demo with a stop on record/, () =>
      withGuard(
        "RAISE EXCEPTION 'the demo has a stop, so it takes no move approval' USING ERRCODE = 'check_violation';",
        'NULL;',
        async () => {
          const demo = await liveDemo('sabotage-c');
          await askStop(demo.demoId);
          const refusal = await approve(demo.tenantId, demo.demoId).then(
            () => 'approved',
            rootMessage
          );
          expect(
            refusal,
            'the trigger must refuse a move approval for a demo with a stop on record'
          ).toMatch(/has a stop/);
        }
      )
    );
  });

  it('RED (d): the trigger without its demo lock approves while another session holds the lock', async () => {
    await goesRed(/the trigger must take the demo lock before it checks for a stop/, () =>
      withGuard(
        'PERFORM pg_advisory_xact_lock(hashtextextended(NEW.demo_id::text, 0));',
        'NULL;',
        async () => {
          const demo = await liveDemo('sabotage-d');
          const attempt = await attemptAgainstDemoLock(fx.adminDb, demo.demoId, () =>
            approve(demo.tenantId, demo.demoId)
          );
          expect(
            attempt.settledWhileHeld,
            'the trigger must take the demo lock before it checks for a stop'
          ).toBe(false);
        }
      )
    );
  });

  it('RED (f): the trigger that refuses every demo with a stop refuses a renewal the product accepts', async () => {
    await goesRed(/must accept a renewed approval once the demo has an earlier approval/, () =>
      withGuard(
        'AND NOT EXISTS (SELECT 1 FROM portal.move_approval a WHERE a.demo_id = NEW.demo_id)',
        'AND TRUE',
        async () => {
          const demo = await liveDemo('sabotage-f');
          const requestId = randomUUID();
          await approve(demo.tenantId, demo.demoId, requestId);
          await askStop(demo.demoId);
          const renewal = await owner
            .recordMoveApproval(renewalOf(demo.tenantId, demo.demoId, requestId))
            .then((ended) => ({ ended }), rootMessage);
          expect(
            renewal,
            'the trigger must accept a renewed approval once the demo has an earlier approval, though it has a stop'
          ).toEqual({ ended: 1 });
        }
      )
    );
  });

  it('restores the committed trigger after each sabotage: a stop still refuses an approval', async () => {
    const demo = await liveDemo('sabotage-restored');
    await askStop(demo.demoId);
    const refusal = await approve(demo.tenantId, demo.demoId).then(() => 'approved', rootMessage);
    expect(refusal, 'the committed trigger must refuse an approval after a stop').toMatch(
      /has a stop/
    );
  });
});
