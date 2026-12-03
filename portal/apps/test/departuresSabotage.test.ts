import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Browser } from './browser.js';
import { CLIENT_CONSOLE, mint, OWNER_ORG } from './idp.js';
import {
  OWNER_CREDENTIAL,
  startRig,
  TENANT_ONE,
  TENANT_ORG,
  type Rig,
} from './ownerRequestsRig.js';
import { CONSOLE, DEPARTURES, clearMutants, importSabotaged } from './sourceSabotage.js';
import { createOwnerConsole } from '../src/console/app.js';
import { createDeparturesScreen } from '../src/console/departuresScreen.js';

interface ConsoleModule {
  readonly createOwnerConsole: typeof createOwnerConsole;
}
interface DeparturesModule {
  readonly createDeparturesScreen: typeof createDeparturesScreen;
}

let rig: Rig | undefined;
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** A tenant-role holder in the owner's own organisation tries to start a departure. */
async function tryStartingOne(build: typeof createOwnerConsole): Promise<{
  readonly signIn: number;
  readonly approved: number;
}> {
  rig = await startRig({ build, registered: [TENANT_ONE] });
  const browser = new Browser(rig.console_.origin);
  const token = mint({ org: OWNER_ORG, client: CLIENT_CONSOLE, role: 'tenant-admin' });
  const signIn = (await browser.finish(rig.issuer.issue(token))).status;
  await rig.post(browser, '/departures/approve', { tenant_id: TENANT_ONE });
  return { signIn, approved: rig.mock.store.listDepartures().length };
}

describe('sabotage: only the owner role may start a departure', () => {
  it('RED: a console that does not require the owner role lets a tenant-role session start one, GREEN: the real one refuses it', async () => {
    const broken = await importSabotaged<ConsoleModule>(
      'departures-console-no-owner-role',
      'requiredRole: ROLE_OWNER,',
      "requiredRole: 'tenant-admin',",
      CONSOLE
    );
    expect(await tryStartingOne(broken.createOwnerConsole)).toEqual({ signIn: 302, approved: 1 });
    await rig?.close();
    rig = undefined;

    expect(await tryStartingOne(createOwnerConsole)).toEqual({ signIn: 403, approved: 0 });
  });
});

describe('sabotage: the Approve action checks the organisation itself', () => {
  const reach = async (
    make: typeof createDeparturesScreen
  ): Promise<{ readonly outcome: string; readonly approved: number }> => {
    rig = await startRig();
    const screen = make(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      OWNER_ORG,
      () => Promise.resolve([TENANT_ONE])
    );
    const action = screen.actions['/departures/approve'];
    const form = new URLSearchParams({ tenant_id: TENANT_ONE });
    let outcome: string;
    try {
      outcome = (await action?.(true, { subject: 'user-1', orgId: TENANT_ORG }, form)) ?? 'none';
    } catch (error) {
      outcome = error instanceof Error ? error.name : 'threw';
    }
    return { outcome, approved: rig.mock.store.listDepartures().length };
  };

  it('RED: without the check a tenant organisation session starts a departure, GREEN: the real action throws and records nothing', async () => {
    const broken = await importSabotaged<DeparturesModule>(
      'departures-no-owner-check',
      "if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');",
      '',
      DEPARTURES
    );
    expect(await reach(broken.createDeparturesScreen)).toEqual({
      outcome: '/departures',
      approved: 1,
    });
    await rig?.close();
    rig = undefined;

    expect(await reach(createDeparturesScreen)).toEqual({
      outcome: 'ProvisioningError',
      approved: 0,
    });
  });
});

describe('sabotage: the residual window starts at the controller report, never at the approval', () => {
  const pageAfterApproval = async (make: typeof createDeparturesScreen): Promise<string> => {
    rig = await startRig();
    const screen = make(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      OWNER_ORG,
      () => Promise.resolve([TENANT_ONE])
    );
    await screen.actions['/departures/approve']?.(
      true,
      { subject: 'user-1', orgId: OWNER_ORG },
      new URLSearchParams({ tenant_id: TENANT_ONE })
    );
    return (
      (await screen.pages['/departures']?.(true, { subject: 'user-1', orgId: OWNER_ORG })) ?? ''
    );
  };

  it('RED: a page that counts from the approval states a window the moment the owner clicks, GREEN: the real one states none', async () => {
    const broken = await importSabotaged<DeparturesModule>(
      'departures-window-from-approval',
      'departure.backup_key_destroyed_at === null ? null : new Date(departure.backup_key_destroyed_at)',
      'new Date(departure.backup_key_destroyed_at ?? departure.approval.approved_at)',
      DEPARTURES
    );
    const red = await pageAfterApproval(broken.createDeparturesScreen);
    expect(red).toContain('ERASURE_RESIDUAL_AROUND_DAYS');
    await rig?.close();
    rig = undefined;

    const green = await pageAfterApproval(createDeparturesScreen);
    expect(green).not.toContain('ERASURE_RESIDUAL');
    expect(green).toContain('DEPARTURE_NO_RESIDUAL_WINDOW_YET');
  });
});
