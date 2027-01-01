import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TenantNotPaidError, type ApprovalReadiness } from 'ghost-platform-portal-data/owner';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { createOwnerConsole } from '../src/console/app.js';
import { approvalRecorder, createRequestsScreen } from '../src/console/requestsScreen.js';
import { createSignupLock, type SignupLock } from '../src/console/signupLock.js';
import {
  OWNER_CREDENTIAL,
  READY,
  requestId,
  startRig,
  TENANT_ONE,
  TENANT_ORG,
  TENANT_TWO,
  type Rig,
} from './ownerRequestsRig.js';
import { OWNER_ORG } from './idp.js';
import { clearMutants, CONSOLE, importSabotaged, REQUESTS } from './sourceSabotage.js';

// Each rule the approval checks add, broken on purpose: the test is red against the broken copy
// of the module and green against the real one.

interface RequestsModule {
  readonly createRequestsScreen: typeof createRequestsScreen;
  readonly approvalRecorder: typeof approvalRecorder;
}
interface ConsoleModule {
  readonly createOwnerConsole: typeof createOwnerConsole;
}
interface ReconcileModule {
  readonly createApprovalReconciler: typeof createApprovalReconciler;
}

const UNPAID: ApprovalReadiness = {
  ...READY,
  payment: 'unpaid',
  billingReference: null,
  blockers: ['not-paid'],
};
const NO_SIGN_IN: ApprovalReadiness = {
  ...UNPAID,
  signIn: 'refused',
  blockers: ['not-paid', 'sign-in-not-ready'],
};

let rig: Rig | undefined;
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

interface Drive {
  readonly outcome: string;
  readonly approved: number;
  readonly paid: number;
}

/** The screen under test, one waiting request, and the action driven with `fields`. */
async function drive(
  make: typeof createRequestsScreen,
  readiness: ApprovalReadiness,
  path: string,
  fields: Record<string, string>,
  org = OWNER_ORG,
  record?: () => Promise<{ inserted: boolean }>,
  lock?: SignupLock
): Promise<Drive> {
  rig = await startRig();
  rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
  let paid = 0;
  const screen = make(
    { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
    OWNER_ORG,
    () => Promise.resolve('someone@example.test'),
    record,
    undefined,
    lock,
    {
      readinessOf: () => Promise.resolve(readiness),
      recordReference: () => Promise.resolve({}),
      markPaid: () => {
        paid += 1;
        return Promise.resolve({});
      },
    }
  );
  let outcome: string;
  try {
    outcome =
      (await screen.actions[path]?.(
        true,
        { subject: 'user-1', orgId: org },
        new URLSearchParams({ request_id: requestId(1), ...fields })
      )) ?? 'none';
  } catch (error) {
    outcome = error instanceof Error ? `${error.name}:${error.message}` : 'threw';
  }
  return { outcome, approved: rig.mock.store.listRequests('approved').length, paid };
}

const broken = (name: string, target: string, replacement: string) =>
  importSabotaged<RequestsModule>(name, target, replacement, REQUESTS);

describe('sabotage: the rules run before the API is asked', () => {
  it('RED: without the check an unpaid tenant is approved at the API; GREEN: nothing is sent', async () => {
    const copy = await broken(
      'requests-no-pre-check',
      `      const stopped = await stoppedBy(waiting, reference);
      if (stopped !== undefined) return stopped;
`,
      ''
    );
    expect(await drive(copy.createRequestsScreen, UNPAID, '/requests/approve', {})).toMatchObject({
      outcome: '/requests',
      approved: 1,
    });
    await rig?.close();
    rig = undefined;
    expect(await drive(createRequestsScreen, UNPAID, '/requests/approve', {})).toEqual({
      outcome: '/requests/blocked/not-paid',
      approved: 0,
      paid: 0,
    });
  });
});

describe('sabotage: a customer with no trial is refused before anything is recorded', () => {
  const NO_TRIAL: ApprovalReadiness = { ...UNPAID, blockers: ['no-trial', 'not-paid'] };
  const click = { reference: 'INV-2026-0042' };

  it('RED: without the check the click pays and the API holds the approval; GREEN: neither', async () => {
    const copy = await broken(
      'requests-no-trial-ignored',
      "readiness.blockers.filter((blocker) => blocker !== 'not-paid')",
      "readiness.blockers.filter((blocker) => blocker !== 'not-paid' && blocker !== 'no-trial')"
    );
    expect(
      await drive(copy.createRequestsScreen, NO_TRIAL, '/requests/pay-and-approve', click)
    ).toEqual({ outcome: '/requests', approved: 1, paid: 1 });
    await rig?.close();
    rig = undefined;
    expect(await drive(createRequestsScreen, NO_TRIAL, '/requests/pay-and-approve', click)).toEqual(
      { outcome: '/requests/blocked/no-trial', approved: 0, paid: 0 }
    );
  });
});

describe('sabotage: the one click pays only when nothing else stands in the way', () => {
  it('RED: paid is written though sign-in would refuse; GREEN: nothing is written', async () => {
    const copy = await broken(
      'requests-pay-before-other-rules',
      `    const [first] = blockers;
    if (first !== undefined) return blockedPath(first);
`,
      ''
    );
    const fields = { reference: 'INV-2026-0042' };
    const red = await drive(
      copy.createRequestsScreen,
      NO_SIGN_IN,
      '/requests/pay-and-approve',
      fields
    );
    expect(red.paid).toBe(1);
    await rig?.close();
    rig = undefined;
    expect(
      await drive(createRequestsScreen, NO_SIGN_IN, '/requests/pay-and-approve', fields)
    ).toEqual({ outcome: '/requests/blocked/sign-in-not-ready', approved: 0, paid: 0 });
  });

  it('RED: a card-like reference is written as paid; GREEN: it is refused and nothing is written', async () => {
    const copy = await broken(
      'requests-no-reference-check',
      "    // Without the database's rules in this process there is nothing to mark paid in.\n    if (checks === undefined) return NOT_APPROVABLE_PATH;\n    if (reference === '' || !referenceIsAcceptable(reference)) return REFERENCE_REFUSED_PATH;\n",
      "    // Without the database's rules in this process there is nothing to mark paid in.\n    if (checks === undefined) return NOT_APPROVABLE_PATH;\n"
    );
    const fields = { reference: '4242 4242 4242 4242' };
    const red = await drive(copy.createRequestsScreen, UNPAID, '/requests/pay-and-approve', fields);
    expect(red.paid).toBe(1);
    await rig?.close();
    rig = undefined;
    expect(await drive(createRequestsScreen, UNPAID, '/requests/pay-and-approve', fields)).toEqual({
      outcome: '/requests/reference-refused',
      approved: 0,
      paid: 0,
    });
  });

  it('RED: a tenant organisation session pays and approves; GREEN: the action throws', async () => {
    const copy = await broken(
      'requests-pay-no-owner-check',
      `  const payAndApproveAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');
`,
      '  const payAndApproveAction: Action = async (_bound, identity, form) => {\n'
    );
    const fields = { reference: 'INV-2026-0042' };
    const red = await drive(
      copy.createRequestsScreen,
      UNPAID,
      '/requests/pay-and-approve',
      fields,
      TENANT_ORG
    );
    expect(red).toMatchObject({ outcome: '/requests', paid: 1, approved: 1 });
    await rig?.close();
    rig = undefined;
    expect(
      await drive(createRequestsScreen, UNPAID, '/requests/pay-and-approve', fields, TENANT_ORG)
    ).toEqual({ outcome: 'ProvisioningError:not-owner', approved: 0, paid: 0 });
  });

  it('RED: outside the lock, paying and approving goes on while the expiry decides; GREEN: it waits', async () => {
    const copy = await broken(
      'requests-pay-outside-lock',
      "return exclusive(() => approve(form.get('request_id') ?? '', reference));",
      "return approve(form.get('request_id') ?? '', reference);"
    );
    /** What the click had done while the expiry's tick still held the lock. */
    const whileHeld = async (make: typeof createRequestsScreen): Promise<Drive['paid']> => {
      const lock = createSignupLock();
      let release!: () => void;
      const tick = lock.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
      let finished = 0;
      const clicked = drive(
        make,
        UNPAID,
        '/requests/pay-and-approve',
        { reference: 'INV-2026-0042' },
        OWNER_ORG,
        undefined,
        lock
      ).then((result) => {
        finished = result.paid;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const before = finished;
      release();
      await tick;
      await clicked;
      expect(finished).toBe(1);
      return before;
    };
    expect(await whileHeld(copy.createRequestsScreen)).toBe(1);
    await rig?.close();
    rig = undefined;
    expect(await whileHeld(createRequestsScreen)).toBe(0);
  });
});

describe('sabotage: Approve is off when a rule stands in the way', () => {
  const queue = async (make: typeof createRequestsScreen): Promise<string> => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const screen = make(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      OWNER_ORG,
      () => Promise.resolve(undefined),
      undefined,
      undefined,
      undefined,
      {
        readinessOf: () => Promise.resolve(UNPAID),
        recordReference: () => Promise.resolve({}),
        markPaid: () => Promise.resolve({}),
      }
    );
    return (await screen.pages['/requests']?.(true, { subject: 'user-1', orgId: OWNER_ORG })) ?? '';
  };

  it('RED: the button is live for an unpaid tenant; GREEN: it is disabled', async () => {
    const copy = await broken(
      'requests-approve-never-disabled',
      "${disabled ? ' disabled' : ''}",
      ''
    );
    expect(await queue(copy.createRequestsScreen)).toContain(
      '<button type="submit">Approve</button>'
    );
    await rig?.close();
    rig = undefined;
    const green = await queue(createRequestsScreen);
    expect(green).toContain('<button type="submit" disabled>Approve</button>');
    expect(green).not.toContain('<button type="submit">Approve</button>');
  });
});

describe('sabotage: an approval the database holds back is waiting, not failed', () => {
  const holdsBack = async (
    make: typeof createRequestsScreen,
    reconcile: typeof createApprovalReconciler
  ): Promise<{ readonly click: string; readonly pass: unknown }> => {
    rig = await startRig({ recordFails: true });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const refuse = () => Promise.reject(new TenantNotPaidError());
    const screen = make(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      OWNER_ORG,
      () => Promise.resolve('someone@example.test'),
      refuse
    );
    let click: string;
    try {
      click =
        (await screen.actions['/requests/approve']?.(
          true,
          { subject: 'user-1', orgId: OWNER_ORG },
          new URLSearchParams({ request_id: requestId(1) })
        )) ?? 'none';
    } catch (error) {
      click = error instanceof Error ? error.message : 'threw';
    }
    const pass = await reconcile(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      refuse
    ).run();
    return { click, pass };
  };

  it('RED: the refusal is the generic step and the pass counts it failed; GREEN: waiting', async () => {
    const copy = await broken(
      'requests-refusal-not-named',
      '  if (error instanceof TenantNotPaidError) return NOT_PAID;\n',
      ''
    );
    const red = await holdsBack(copy.createRequestsScreen, createApprovalReconciler);
    expect(red.click).toBe('record-approval');
    await rig?.close();
    rig = undefined;
    const green = await holdsBack(createRequestsScreen, createApprovalReconciler);
    expect(green.click).toBe('/requests/waiting/not-paid');
  });

  it('RED: the reconcile counts a waiting approval failed; GREEN: waiting, and the failed count stays 0', async () => {
    const copy = await importSabotaged<ReconcileModule>(
      'reconcile-waiting-is-failed',
      'const step = waitingStepOf(error);',
      'const step = undefined as WaitingStep | undefined;',
      'console/approvalReconcile.ts'
    );
    const red = await holdsBack(createRequestsScreen, copy.createApprovalReconciler);
    expect(red.pass).toMatchObject({ failed: 1 });
    await rig?.close();
    rig = undefined;
    const green = await holdsBack(createRequestsScreen, createApprovalReconciler);
    expect(green.pass).toEqual({
      seen: 1,
      recorded: 0,
      failed: 0,
      missing: 0,
      tenants: [TENANT_ONE],
      waiting: { 'not-paid': 1 },
    });
  });
});

describe('sabotage: the rules hold with no estate settings', () => {
  const tryApproving = async (
    build: typeof createOwnerConsole
  ): Promise<{ readonly approveCalls: number; readonly location: string | null }> => {
    // No estate; the tenant is unpaid as far as the database's own look is concerned.
    rig = await startRig({ build, readiness: () => Promise.resolve(UNPAID) });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const reply = await rig.post(await rig.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    return { approveCalls: rig.approveCalls.length, location: reply.location };
  };

  it('RED: with the checks tied to the file an unpaid tenant reaches the API; GREEN: it is stopped first', async () => {
    const broken = await importSabotaged<ConsoleModule>(
      'console-checks-only-with-estate',
      'const checks = {',
      'const checks = estate === undefined ? undefined : {',
      CONSOLE
    );
    expect(await tryApproving(broken.createOwnerConsole)).toEqual({
      approveCalls: 1,
      location: '/requests',
    });
    await rig?.close();
    rig = undefined;
    expect(await tryApproving(createOwnerConsole)).toEqual({
      approveCalls: 0,
      location: '/requests/blocked/not-paid',
    });
  });

  it('RED: a recorder that only records when there is no file lets an unpaid tenant in; GREEN: the checked write refuses it', async () => {
    const copy = await broken(
      'requests-recorder-plain-without-file',
      'return ({ move, ...approval }) => db.approveAndPlace(approval, estate, move);',
      'return ({ move, ...approval }) =>\n    estate === undefined ? Promise.resolve(approval) : db.approveAndPlace(approval, estate, move);'
    );
    const write = async (make: typeof approvalRecorder): Promise<string> => {
      const record = make(
        { approveAndPlace: () => Promise.reject(new TenantNotPaidError()) },
        undefined
      );
      try {
        await record({
          approvalId: requestId(1),
          tenantId: TENANT_ONE,
          approvedAt: '2026-12-12T10:00:00.000Z',
          scopes: ['setup'],
        });
        return 'recorded';
      } catch (error) {
        return error instanceof Error ? error.name : 'threw';
      }
    };
    expect(await write(copy.approvalRecorder)).toBe('recorded');
    expect(await write(approvalRecorder)).toBe('TenantNotPaidError');
  });
});

describe('sabotage: each waiting row shows its own customer names', () => {
  const NAMES = new Map([
    [TENANT_ONE, { siteName: 'SWAP_SITE_ONE', publicationName: 'SWAP_PUB_ONE' }],
    [TENANT_TWO, { siteName: 'SWAP_SITE_TWO', publicationName: 'SWAP_PUB_TWO' }],
  ]);
  const queue = async (make: typeof createRequestsScreen): Promise<string> => {
    rig = await startRig({ registered: [TENANT_ONE, TENANT_TWO] });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const screen = make(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      OWNER_ORG,
      () => Promise.resolve(undefined),
      undefined,
      undefined,
      undefined,
      {
        readinessOf: () => Promise.resolve(READY),
        recordReference: () => Promise.resolve({}),
        markPaid: () => Promise.resolve({}),
      },
      (ids) =>
        Promise.resolve(
          new Map(ids.flatMap((id) => (NAMES.has(id) ? [[id, NAMES.get(id)!] as const] : [])))
        )
    );
    return (await screen.pages['/requests']?.(true, { subject: 'user-1', orgId: OWNER_ORG })) ?? '';
  };
  const rowFor = (page: string, n: number) =>
    page.split('<tr>').find((row) => row.includes(requestId(n))) ?? '';

  it('RED: the names are taken from the row beside it; GREEN: each row shows its own', async () => {
    const copy = await broken(
      'requests-names-swapped',
      'namesHtml(request.tenant_id, names.get(request.tenant_id))',
      "namesHtml(request.tenant_id, names.get(pending[pending.length - 1 - index]?.tenant_id ?? ''))"
    );
    const red = await queue(copy.createRequestsScreen);
    expect(rowFor(red, 1)).not.toContain('SWAP_SITE_ONE');
    await rig?.close();
    rig = undefined;
    const green = await queue(createRequestsScreen);
    expect(rowFor(green, 1)).toContain('SWAP_SITE_ONE');
    expect(rowFor(green, 2)).toContain('SWAP_SITE_TWO');
  });
});
