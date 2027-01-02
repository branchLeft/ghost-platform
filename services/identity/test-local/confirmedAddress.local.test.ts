import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { withConfirmedAddress } from '../src/confirmedAddress.js';
import { desiredState, ROLE_PROSPECT } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { readBrandingAssets } from '../src/brandingAssets.js';
import type { Outputs } from '../src/reconcile.js';
import { createTokenVerifier } from '../src/verifier.js';
import type { TokenVerifier } from '../src/verifier.js';
import { api, createUser, instanceUrl, projectGrantId, signIn } from './signin.js';
import type { TestUser } from './signin.js';

// The front door's sign-in check against a real instance: where a visitor's address comes
// from, and that a visitor whose address is not confirmed is refused.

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

const address = `visitor-${randomUUID().slice(0, 8)}@proof.test`;
let outputs: Outputs;
let frontDoor: string;
let visitor: TestUser;
/** The token's own checks, and the whole check the front door makes. */
let tokenAlone: TokenVerifier;
let whole: TokenVerifier;

async function tokenFor(extraScopes: readonly string[]): Promise<string> {
  const outcome = await signIn({
    clientId: frontDoor,
    redirectUri: 'https://front.proof.test/auth/callback',
    projectId: outputs.projectId,
    user: visitor,
    extraScopes,
  });
  if (outcome.token === undefined) throw new Error(`refused: ${outcome.refusal ?? 'no reason'}`);
  return outcome.token;
}

const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;

beforeAll(async () => {
  outputs = (await reconcile(client, desiredState(config), {}, readBrandingAssets())).outputs;
  const { prospectOrgId } = outputs;
  if (prospectOrgId === undefined || outputs.clientIds.prospect === undefined) {
    throw new Error('no prospect organisation or front door client');
  }
  frontDoor = outputs.clientIds.prospect;
  visitor = await createUser({
    orgId: prospectOrgId,
    projectId: outputs.projectId,
    roleKey: ROLE_PROSPECT,
    projectGrantId: await projectGrantId(outputs.ownerOrgId, outputs.projectId, prospectOrgId),
    address,
  });
  tokenAlone = createTokenVerifier({
    issuer: instanceUrl,
    clientId: frontDoor,
    requiredRole: ROLE_PROSPECT,
    allowedOrgIds: new Set([prospectOrgId]),
    leewaySeconds: 30,
  });
  whole = withConfirmedAddress(tokenAlone, { issuer: instanceUrl });
}, 120000);

describe('a visitor’s address, from a real sign-in service', () => {
  it('is not in the access token, even when the sign-in asked for it', async () => {
    const claims = claimsOf(await tokenFor(['email']));
    expect(claims['sub']).toBe(visitor.userId);
    expect(claims).not.toHaveProperty('email');
    expect(claims).not.toHaveProperty('email_verified');
  });

  it('is given by the service, and the visitor is admitted with it', async () => {
    expect(await whole.verify(await tokenFor(['email']))).toEqual({
      ok: true,
      orgId: outputs.prospectOrgId,
      subject: visitor.userId,
      address,
    });
  });

  it('is not given to a sign-in that did not ask for it, which is refused', async () => {
    const token = await tokenFor([]);
    expect((await tokenAlone.verify(token)).ok).toBe(true);
    expect((await whole.verify(token)).ok).toBe(false);
  });

  // Last: it leaves the visitor with an address nobody has confirmed.
  it('no longer admits the visitor once it is changed to one not confirmed', async () => {
    const token = await tokenFor(['email']);
    expect((await whole.verify(token)).ok).toBe(true);
    await api(`/v2/users/${visitor.userId}/email`, { email: `new-${address}`, returnCode: {} });
    // The service reads the user from a view it updates a moment after the change.
    await expect
      .poll(async () => (await whole.verify(token)).ok, { timeout: 15000, interval: 250 })
      .toBe(false);
    // Refused for the address alone: the token itself still passes.
    expect((await tokenAlone.verify(token)).ok).toBe(true);
  }, 30000);
});
