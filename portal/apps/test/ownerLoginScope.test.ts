import { afterEach, describe, expect, it } from 'vitest';
import { OWNER_ORG } from './idp.js';
import { startRig, type Rig } from './ownerRequestsRig.js';

// One browser holds one session at the sign-in service, shared by every application. The service
// uses it without asking unless the sign-in names an organisation it does not belong to.

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('the console asks the sign-in service for the owner organisation', () => {
  it('names it in the scope of every sign-in it starts', async () => {
    rig = await startRig();
    const browser = await rig.ownerBrowser();
    const started = await browser.request('/login');
    const scopes = (new URL(started.location ?? '').searchParams.get('scope') ?? '').split(' ');
    expect(scopes).toContain(`urn:zitadel:iam:org:id:${OWNER_ORG}`);
  });
});
