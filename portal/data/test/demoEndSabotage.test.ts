import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EndRefusedError, ExtensionRefusedError } from '../src/demoLifecycle.js';
import { ProspectDb } from '../src/prospect/index.js';
import * as provisionerModule from '../src/provisioner/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { storedEventRows } from './demoHelpers.js';
import { createFixture, type Fixture } from './helpers.js';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.js';

// Each control of the end-on-request path is proven by sabotage: the same
// scenario runs against the real module (the control holds) and against the
// real source with that one protection removed (the harm happens).

const SOURCE = 'provisioner/index.ts';
const REQUEST_CHECK =
  "if (!(await endRequestExists(tx, demoId))) throw new EndRefusedError(demoId, 'request');";
const EARLIER_ONLY = 'endsAt: sql`least(now(), ${term.endsAt})`,';
const EXTENSION_REFUSAL = 'if (await this.run((tx) => endRequestExists(tx, demoId))) {';

type Module = typeof provisionerModule;

let fx: Fixture;
let prospect: ProspectDb;
let real: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  real = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
  cleanupSabotageTmp();
});

async function mutant(from: string, to: string): Promise<ProvisionerDb> {
  const module = await importSabotaged<Module>(SOURCE, from, to);
  return new module.ProvisionerDb(fx.provisioner);
}

async function liveDemo(): Promise<{ address: string; demoId: string }> {
  const address = `prospect-${randomUUID()}@example.test`;
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await real.beginDemo(demoId);
  for (const step of ['CLAIMED', 'PROVISIONING', 'LIVE'] as const) {
    if (step === 'PROVISIONING') await real.allocateHostname(demoId);
    await real.transition(demoId, step);
  }
  return { address, demoId };
}

describe('sabotage: the worker ends a demo only with the prospect request on record', () => {
  it('refuses a demo nobody asked to end', async () => {
    const { demoId } = await liveDemo();
    const refused = await real.endAtRequest(demoId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EndRefusedError);
  });

  it('with the check removed, the same demo is moved to EXPIRING: the refusal test would be red', async () => {
    const { demoId } = await liveDemo();
    const event = await (await mutant(REQUEST_CHECK, '')).endAtRequest(demoId);
    expect(event.toState).toBe('EXPIRING');
  });
});

describe('sabotage: a term only ever moves earlier', () => {
  async function staleDemo(): Promise<string> {
    const { address, demoId } = await liveDemo();
    await fx.adminDb.execute(
      sql`UPDATE portal.demo_state_event SET lease_ends_at = now() - interval '1 hour', lease_issued_at = now() - interval '2 hours' WHERE demo_id = ${demoId} AND sequence = (SELECT max(sequence) FROM portal.demo_state_event WHERE demo_id = ${demoId})`
    );
    await prospect.requestEnd(address);
    return demoId;
  }

  async function endsBeforeAndAfter(worker: ProvisionerDb): Promise<[string, string]> {
    const demoId = await staleDemo();
    await worker.endAtRequest(demoId);
    const rows = await storedEventRows(fx.adminDb, demoId);
    return [rows[rows.length - 2]!.lease_ends_at!, rows[rows.length - 1]!.lease_ends_at!];
  }

  it('keeps a past end as it was', async () => {
    const [before, after] = await endsBeforeAndAfter(real);
    expect(after).toBe(before);
  });

  it('with the bound removed, a past end is moved later: the earlier-only test would be red', async () => {
    const [before, after] = await endsBeforeAndAfter(
      await mutant(EARLIER_ONLY, 'endsAt: sql`now()`,')
    );
    expect(new Date(after).getTime()).toBeGreaterThan(new Date(before).getTime());
  });
});

describe('sabotage: an extension does not undo an end', () => {
  async function endedDemo(): Promise<string> {
    const { address, demoId } = await liveDemo();
    await prospect.requestExtension(address, {
      stillEvaluating: 'EVALUATING_ANSWER',
      audienceSize: 'audience-small',
      chargesReaders: false,
      moveWhen: 'move-soon',
      consent: true,
      consentWording: 'EXTENSION_CONSENT_WORDING',
    });
    await prospect.requestEnd(address);
    await real.endAtRequest(demoId);
    return demoId;
  }

  it('refuses to extend a demo the prospect asked to end', async () => {
    const demoId = await endedDemo();
    const refused = await real.grantExtension(demoId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExtensionRefusedError);
    expect((refused as ExtensionRefusedError).reason).toBe('ended');
  });

  it('with the refusal removed, the ended demo is EXTENDED again: the refusal test would be red', async () => {
    const demoId = await endedDemo();
    const event = await (await mutant(EXTENSION_REFUSAL, 'if (false) {')).grantExtension(demoId);
    expect(event.toState).toBe('EXTENDED');
  });
});

describe('the sabotage helper', () => {
  it('refuses a target that is not in the module exactly once, so no sabotage is a no-op', async () => {
    await expect(importSabotaged<Module>(SOURCE, 'no such text', 'x')).rejects.toThrow(
      /exactly once/
    );
  });
});
