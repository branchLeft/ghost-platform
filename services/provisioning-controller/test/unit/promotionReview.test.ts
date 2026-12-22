import { describe, expect, it } from 'vitest';
import { buildSteps } from '../../src/plan.js';
import { ImportRefusal } from '../../src/promotionImport.js';
import { guardPromotionRegister } from '../../src/promotionRegister.js';
import {
  DEMO_HOSTNAME,
  DRAIN_SLOT,
  ENTRY,
  PROMO,
  PromotionWorld,
  RECORD,
  TENANT_ID,
} from '../support/promotionWorld.js';

// The reviewer's cases on ghost-platform#1530 at d16db375, each as one run through the real executor
// with stand-in hosts. Each is red at d16db375 and green after the fix.

const noHostCalls = (w: PromotionWorld): void => {
  expect(w.calls('drain ')).toEqual([]);
  expect(w.calls('undrain ')).toEqual([]);
  expect(w.calls('export-approved')).toEqual([]);
  expect(w.calls('tenant ')).toEqual([]);
  expect(w.calls('app-host:first-deploy')).toEqual([]);
  expect(w.calls('edge:')).toEqual([]);
};

/** Passes until one completes: the release is sent on one pass and confirmed on a later one. */
async function untilDone(w: PromotionWorld) {
  let result = await w.run();
  for (let pass = 1; pass < 4 && (result === 'died' || result.status !== 'complete'); pass += 1) {
    result = await w.run();
  }
  return result;
}

describe('1. whether the demo is closed is asked again, and a failed run does not resume past the drain', () => {
  it('an unreadable status after the import fails the promotion; the next run drains and exports again or refuses, never both open', async () => {
    const w = new PromotionWorld();
    w.garbleStatusAfterImport = 'once';
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(w.demoOpen).toBe(true);
    const second = await untilDone(w);
    expect(w.invariants()).toEqual([]);
    expect(w.published && w.demoOpen).toBe(false);
    // The new attempt begins by asking the tenant host to empty the earlier import; it then imports once more and goes through.
    expect(second).toMatchObject({ status: 'complete' });
    expect(w.resets).toBe(1);
    expect(w.promoted).toBe(true);
  });

  it('after an undrain a new run starts again from the drain with a new export, and an older bundle is never imported', async () => {
    const w = new PromotionWorld();
    w.visitorsWriteWhenOpen = true;
    w.drainReplies = [];
    w.entry = ENTRY;
    // Fail once at the demo host after the drain: the export is refused as not ready.
    let failed = false;
    w.onHostCall = (label) => {
      if (label === 'export' && !failed) {
        failed = true;
        w.demoOpen = true; // somebody reopened the demo: the host refuses as not drained
      }
    };
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    w.onHostCall = undefined;
    expect(await untilDone(w)).toMatchObject({ status: 'complete' });
    expect(w.calls('drain ').length).toBeGreaterThanOrEqual(2);
    expect(w.invariants()).toEqual([]);
    expect(w.promoted).toBe(true);
    expect(w.importedVersion).toBe(w.demoVersion);
  });
});

describe('2. a promotion needs a first backup, and nothing is undrained once publishing may have happened', () => {
  it('with backups off the promotion is refused before anything is closed or deployed', async () => {
    const w = new PromotionWorld();
    w.entry = { ...ENTRY, backups: false };
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    noHostCalls(w);
    expect(w.published).toBe(false);
  });

  it('a refused PROMOTED after publishing is never marked failed, leaves the demo drained, and the next pass can finish', async () => {
    const w = new PromotionWorld();
    w.markPromotedReply = 'refused';
    // The release is sent on the first pass; the publish and the refused record come on the second.
    expect(await w.run()).toMatchObject({
      status: 'stopped',
      stoppedAt: { key: `${TENANT_ID}/release-mail` },
    });
    expect(await w.run()).toMatchObject({
      status: 'stopped',
      stoppedAt: { key: `${TENANT_ID}/record-promoted` },
    });
    expect(w.published).toBe(true);
    expect(w.demoOpen).toBe(false);
    expect(w.calls('undrain ')).toEqual([]);
    // Once publishing was attempted the move is never failed: the approval stays live for the next pass.
    expect(w.failedMarks).toEqual([]);
    expect(w.invariants()).toEqual([]);
  });
});

describe('3. the record must be the one the approval names', () => {
  it('a record for another request is refused before any step', async () => {
    const w = new PromotionWorld();
    w.record = () => ({ ...RECORD, request_id: 'other-request-0000-0000' });
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    noHostCalls(w);
  });

  it('a record for another tenant is refused before any step', async () => {
    const w = new PromotionWorld();
    w.record = () => ({ ...RECORD, tenant_id: 'tenant-b2' });
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    noHostCalls(w);
  });

  it('a record that changes while a host call is out is refused at the answer', async () => {
    const w = new PromotionWorld();
    w.onHostCall = (label) => {
      if (label === 'import-key') w.record = () => ({ ...RECORD, demo_id: 'demo-id-8' });
    };
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(w.calls('drain ')).toEqual([]);
    expect(w.calls('export-approved')).toEqual([]);
  });
});

describe('4. after a lost reply or a death the import status is asked first', () => {
  it('an import that passed but whose reply was lost carries on and imports once', async () => {
    const w = new PromotionWorld();
    w.loseImportReply = true;
    expect(await untilDone(w)).toMatchObject({ status: 'complete' });
    expect(w.importsRun).toBe(1);
    expect(w.streams).toEqual(['awaiting']);
    expect(w.promoted).toBe(true);
    expect(w.invariants()).toEqual([]);
  });

  it('a status that cannot be read after an import was sent stops, and never imports again', async () => {
    const w = new PromotionWorld();
    w.loseImportReply = true;
    w.garbleStatusAfterImport = 'always';
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(w.streams.length).toBe(1);
    expect(w.published).toBe(false);
    expect(w.invariants()).toEqual([]);
  });
});

describe('5. the drain uses the demo’s own slot, the demo’s hostname and the promotion', () => {
  it('drain and undrain are sent to the demo slot of the binding, never the new site’s', async () => {
    const w = new PromotionWorld();
    w.garbleStatusAfterImport = 'once';
    await w.run();
    expect(w.calls('drain ')[0]).toBe(`drain ${DRAIN_SLOT} ${DEMO_HOSTNAME} ${PROMO}`);
    expect(w.calls('undrain ')[0]).toBe(`undrain ${DRAIN_SLOT} ${DEMO_HOSTNAME} ${PROMO}`);
    expect(w.violations).toEqual([]);
  });

  it('a drain refused because the hostname no longer matches stops the promotion for good, and is not retried', async () => {
    const w = new PromotionWorld();
    w.drainReplies = ['mismatch'];
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(w.calls('drain ').length).toBe(1);
    expect(w.calls('export-approved')).toEqual([]);
    expect(w.published).toBe(false);
    expect(w.failedMarks.length).toBeGreaterThan(0);
  });

  it('an undrain that was cut short is sent again until it is confirmed', async () => {
    const w = new PromotionWorld();
    w.garbleStatusAfterImport = 'once';
    w.undrainReplies = ['unconfirmed', 'unanswered'];
    await w.run();
    expect(w.calls('undrain ').length).toBe(3);
    expect(w.demoOpen).toBe(true);
  });
});

describe('6 and 7. the documents are what the two host programs accept, with whole seconds', () => {
  it('a record approved by the real store (milliseconds) goes out as a document the demo host accepts', async () => {
    const w = new PromotionWorld();
    expect(await untilDone(w)).toMatchObject({ status: 'complete' });
    expect(w.documents.length).toBeGreaterThan(0);
    for (const sent of w.documents) expect(sent.verdict).toBe('ok');
    const doc = JSON.parse(w.documents[0]?.raw ?? '{}') as Record<string, string>;
    expect(doc['slug']).toBe('demo-3');
    expect(doc['demo_slug']).toBeUndefined();
    for (const name of ['consent_recorded_at', 'approved_at', 'expires_at']) {
      expect(doc[name]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
    expect(w.violations).toEqual([]);
  });
});

describe('medium findings', () => {
  it('one busy from the demo host is retried as a new attempt', async () => {
    const w = new PromotionWorld();
    w.busyExports = 1;
    expect(await untilDone(w)).toMatchObject({ status: 'complete' });
    expect(w.attemptsUsed.size).toBe(2);
    expect(w.promoted).toBe(true);
  });

  it('a host that stays unavailable ends the promotion after the stated limit: marked failed, demo reopened, nothing published', async () => {
    const w = new PromotionWorld();
    w.tenantStatusDown = true;
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(w.failedMarks.length).toBe(1);
    expect(w.demoOpen).toBe(true);
    expect(w.published).toBe(false);
  });

  it('missing consent is refused before anything is closed or deployed', async () => {
    const w = new PromotionWorld();
    w.record = () => {
      const { consent: _consent, ...rest } = RECORD;
      return rest;
    };
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    noHostCalls(w);
  });

  it('the first dump waits for the import status check, so it is never a dump of an empty site', () => {
    const steps = buildSteps(ENTRY);
    const dump = steps.find((s) => s.id === 'enrol-backups');
    expect(dump?.dependsOn).toContain('confirm-import-status');
    // A direct sign-up's dump is main's: it waits for the first deploy only.
    const direct = buildSteps({ ...ENTRY, promotionId: undefined });
    expect(direct.find((s) => s.id === 'enrol-backups')?.dependsOn).toEqual(['first-deploy']);
  });
});

describe('an approved promotion whose id is not set can never run as a direct sign-up', () => {
  const reader = { read: async () => ({ ...ENTRY, promotionId: undefined }) };

  it('refuses when the controller holds an approved promotion for the tenant', async () => {
    const guarded = guardPromotionRegister(reader, { approvedFor: async () => PROMO });
    await expect(guarded.read(TENANT_ID)).rejects.toThrow(ImportRefusal);
    await expect(guarded.read(TENANT_ID)).rejects.toThrow(/promotion-id-not-set/);
  });

  it('refuses an entry that names another promotion than the approved one', async () => {
    const other = { read: async () => ({ ...ENTRY, promotionId: 'someone-elses-promotion' }) };
    const guarded = guardPromotionRegister(other, { approvedFor: async () => PROMO });
    await expect(guarded.read(TENANT_ID)).rejects.toThrow(/promotion-mismatch/);
  });

  it('a direct sign-up with no approved promotion reads through unchanged', async () => {
    const guarded = guardPromotionRegister(reader, { approvedFor: async () => undefined });
    expect(await guarded.read(TENANT_ID)).toEqual({ ...ENTRY, promotionId: undefined });
  });
});

describe('the second verdict on d16db375…0b196592', () => {
  it('a broker that closes the demo and answers 503 every time leaves the demo reopened, and a rerun does not leave it closed', async () => {
    const w = new PromotionWorld();
    w.drainReplies = ['closed:unconfirmed', 'unconfirmed', 'unconfirmed'];
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    expect(w.demoOpen).toBe(true);
    expect(w.calls('undrain ').length).toBeGreaterThan(0);
    // A later run finds the demo open and carries on from the drain, or refuses; never closed for good.
    await untilDone(w);
    expect(w.invariants()).toEqual([]);
    expect(w.published ? w.promoted : w.demoOpen).toBe(true);
  });

  it('a rerun after PROMOTED, once the slot is reset, leaves the promotion finished and asks nothing of any host', async () => {
    const w = new PromotionWorld();
    expect(await untilDone(w)).toMatchObject({ status: 'complete' });
    expect(w.promoted).toBe(true);
    w.bindingGone = true;
    const before = w.log.length;
    expect(await w.run()).toMatchObject({ status: 'complete' });
    expect(w.failedMarks).toEqual([]);
    expect(w.log.slice(before).filter((l) => !l.startsWith('write:'))).toEqual([]);
    expect(w.invariants()).toEqual([]);
  });
});
