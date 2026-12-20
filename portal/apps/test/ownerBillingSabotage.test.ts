import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createBillingScreen } from '../src/console/billingScreen.js';
import { createOwnerConsole } from '../src/console/app.js';
import { Browser } from './browser.js';
import { CLIENT_CONSOLE, mint, OWNER_ORG } from './idp.js';
import { startBillingRig, STATE_FORM, type BillingRig } from './ownerBillingRig.js';
import { TENANT_ORG } from './ownerRequestsRig.js';
import { BILLING, CONSOLE, clearMutants, importSabotaged } from './sourceSabotage.js';

interface ConsoleModule {
  readonly createOwnerConsole: typeof createOwnerConsole;
}
interface BillingModule {
  readonly createBillingScreen: typeof createBillingScreen;
}

const REAL_A = '11111111-1111-4111-8111-111111111111';

let rig: BillingRig | undefined;
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('sabotage: only the owner role may change billing', () => {
  async function tryChanging(build: typeof createOwnerConsole): Promise<{
    readonly signIn: number;
    readonly changed: number;
  }> {
    rig = await startBillingRig({ build, registered: [REAL_A] });
    const browser = new Browser(rig.console_.origin);
    const token = mint({ org: OWNER_ORG, client: CLIENT_CONSOLE, role: 'tenant-admin' });
    const signIn = (await browser.finish(rig.issuer.issue(token))).status;
    await rig.post(browser, '/billing/state', STATE_FORM(REAL_A, 'paid'));
    return { signIn, changed: rig.store.calls.length };
  }

  it('RED: a console that does not require the owner role lets a tenant-role session change state; GREEN: the real one refuses it', async () => {
    const broken = await importSabotaged<ConsoleModule>(
      'billing-console-no-owner-role',
      'requiredRole: ROLE_OWNER,',
      "requiredRole: 'tenant-admin',",
      CONSOLE
    );
    expect(await tryChanging(broken.createOwnerConsole)).toEqual({ signIn: 302, changed: 1 });
    await rig?.close();
    rig = undefined;

    expect(await tryChanging(createOwnerConsole)).toEqual({ signIn: 403, changed: 0 });
  });
});

describe('sabotage: the change action checks the organisation itself', () => {
  const reach = async (
    make: typeof createBillingScreen
  ): Promise<{ readonly outcome: string; readonly changed: number }> => {
    let changed = 0;
    const db = {
      setPaymentState: () => {
        changed += 1;
        return Promise.resolve({});
      },
      setBillingReference: () => {
        changed += 1;
        return Promise.resolve({});
      },
      listOverdue: () => Promise.resolve([]),
      listBilling: () => Promise.resolve([]),
    } as unknown as Pick<
      OwnerDb,
      'setPaymentState' | 'setBillingReference' | 'listOverdue' | 'listBilling'
    >;
    const action = make(db, OWNER_ORG).actions['/billing/state'];
    let outcome: string;
    try {
      outcome =
        (await action?.(
          true,
          { subject: 'user-1', orgId: TENANT_ORG },
          new URLSearchParams(STATE_FORM(REAL_A, 'paid'))
        )) ?? 'none';
    } catch (error) {
      outcome = error instanceof Error ? error.name : 'threw';
    }
    return { outcome, changed };
  };

  it('RED: without the check a tenant-organisation identity changes a state; GREEN: the real action throws and changes nothing', async () => {
    const broken = await importSabotaged<BillingModule>(
      'billing-screen-no-org-check',
      "if (identity.orgId !== ownerOrgId) throw new BillingError('not-owner');\n    const tenant = fields.get('tenant_id') ?? '';\n    const value = fields.get('state')",
      "const tenant = fields.get('tenant_id') ?? '';\n    const value = fields.get('state')",
      BILLING
    );
    expect((await reach(broken.createBillingScreen)).changed).toBe(1);
    expect(await reach(createBillingScreen)).toEqual({ outcome: 'BillingError', changed: 0 });
  });
});
