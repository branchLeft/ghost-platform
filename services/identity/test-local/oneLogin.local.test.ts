import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState, ROLE_OWNER, ROLE_PROSPECT, ROLE_TENANT_ADMIN } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import type { Outputs } from '../src/reconcile.js';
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
  tenants: [
    { slug: 'alpha', displayName: 'ALPHA' },
    { slug: 'beta', displayName: 'BETA' },
  ],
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
    // As the front door and the portal ask it of a customer.
    requireVerifiedAddress: requiredRole === ROLE_PROSPECT,
    leewaySeconds: 30,
  });

/** Signs in by typing the email address, as the customer does; never by the user's id. */
async function signInByAddress(host: string, clientId: string): Promise<string> {
  const outcome = await signIn({
    clientId,
    redirectUri: `https://${host}.proof.test/auth/callback`,
    projectId: outputs.projectId,
    user: customer,
    loginName: address,
    extraScopes: ['email'],
  });
  if (outcome.token === undefined) throw new Error(`refused: ${outcome.refusal ?? 'no reason'}`);
  return outcome.token;
}

beforeAll(async () => {
  outputs = (await reconcile(client, desiredState(config))).outputs;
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
    const front = await verifierFor(frontdoorClient, ROLE_PROSPECT, prospectOrgId).verify(
      await signInByAddress('front', frontdoorClient)
    );
    const portal = await verifierFor(outputs.clientIds.portal, ROLE_PROSPECT, prospectOrgId).verify(
      await signInByAddress('portal', outputs.clientIds.portal)
    );
    expect(front).toMatchObject({ ok: true, orgId: prospectOrgId, subject: customer.userId });
    expect(portal).toMatchObject({ ok: true, orgId: prospectOrgId, subject: customer.userId });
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
