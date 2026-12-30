import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState, ROLE_OWNER, ROLE_PROSPECT, ROLE_TENANT_ADMIN } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { readBrandingAssets } from '../src/brandingAssets.js';
import type { Outputs } from '../src/reconcile.js';
import { withConfirmedAddress } from '../src/confirmedAddress.js';
import { createTokenVerifier } from '../src/verifier.js';
import { api, createUser, instanceUrl, projectGrantId, signIn } from './signin.js';
import type { TestUser } from './signin.js';

// One login per customer, against a real instance: a user of the prospect organisation whose
// login name is their email address signs in by that address to the front door and to the
// tenant portal, as the same subject, and holds nothing the console accepts.

const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const config = validateConfig({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  // None: the proof that creates tenants must find none made here, whichever runs first.
  tenants: [],
});
const client = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

const address = `customer-${randomUUID().slice(0, 8)}@proof.test`;
let outputs: Outputs;
let prospectOrgId: string;
let customer: TestUser;

const verifierFor = (clientId: string, requiredRole: string, orgId: string) =>
  createTokenVerifier({
    issuer: instanceUrl,
    clientId,
    requiredRole,
    allowedOrgIds: new Set([orgId]),
    leewaySeconds: 30,
  });

/** As the front door and the portal ask it of a customer: the address must be confirmed too. */
const customerVerifier = (clientId: string) =>
  withConfirmedAddress(verifierFor(clientId, ROLE_PROSPECT, prospectOrgId), {
    issuer: instanceUrl,
  });

/** Signs in by typing the email address, as the customer does; never by the user's id. */
async function signInByAddress(
  host: string,
  clientId: string,
  extraScopes: readonly string[] = ['email']
): Promise<string> {
  const outcome = await signIn({
    clientId,
    redirectUri: `https://${host}.proof.test/auth/callback`,
    projectId: outputs.projectId,
    user: customer,
    loginName: address,
    extraScopes,
  });
  if (outcome.token === undefined) throw new Error(`refused: ${outcome.refusal ?? 'no reason'}`);
  return outcome.token;
}

beforeAll(async () => {
  outputs = (await reconcile(client, desiredState(config), {}, readBrandingAssets())).outputs;
  if (outputs.prospectOrgId === undefined) throw new Error('no prospect organisation');
  prospectOrgId = outputs.prospectOrgId;
  customer = await createUser({
    orgId: prospectOrgId,
    projectId: outputs.projectId,
    roleKey: ROLE_PROSPECT,
    projectGrantId: await projectGrantId(outputs.ownerOrgId, outputs.projectId, prospectOrgId),
    address,
  });
}, 120000);

describe('a customer with one login', () => {
  it('signs in to the front door and to the portal by email address, as the same person', async () => {
    const frontdoorClient = outputs.clientIds.prospect;
    if (frontdoorClient === undefined) throw new Error('no front door client');
    const front = await customerVerifier(frontdoorClient).verify(
      await signInByAddress('front', frontdoorClient)
    );
    const portal = await customerVerifier(outputs.clientIds.portal).verify(
      await signInByAddress('portal', outputs.clientIds.portal)
    );
    const same = { ok: true, orgId: prospectOrgId, subject: customer.userId, address };
    expect(front).toEqual(same);
    expect(portal).toEqual(same);
  });

  it('is refused when the sign-in service gives no address, though the token itself passes', async () => {
    const { portal } = outputs.clientIds;
    const token = await signInByAddress('portal', portal, []);
    expect((await verifierFor(portal, ROLE_PROSPECT, prospectOrgId).verify(token)).ok).toBe(true);
    expect((await customerVerifier(portal).verify(token)).ok).toBe(false);
  });

  it('holds neither the tenant role nor the owner role, so the other checks refuse it', async () => {
    const token = await signInByAddress('portal', outputs.clientIds.portal);
    const asTenant = verifierFor(outputs.clientIds.portal, ROLE_TENANT_ADMIN, prospectOrgId);
    expect((await asTenant.verify(token)).ok).toBe(false);
    const asOwner = verifierFor(outputs.clientIds.console, ROLE_OWNER, outputs.ownerOrgId);
    expect((await asOwner.verify(token)).ok).toBe(false);
  });

  it('is the only user on the instance with that address', async () => {
    const found = await api('/v2/users', {
      queries: [{ emailQuery: { emailAddress: address } }],
    });
    const users = found['result'] as { userId: string }[];
    expect(users.map((user) => user.userId)).toEqual([customer.userId]);
  });
});
