import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { LoginPolicyFields } from '../src/client.js';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { readBrandingAssets } from '../src/brandingAssets.js';
import { instanceUrl } from './signin.js';

const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';

const client = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

const config = validateConfig({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  tenants: [],
});

/** The public organisation sign-up page: 404 once the instance disallows it. */
const orgSignUpStatus = async (): Promise<number> =>
  (await fetch(`${instanceUrl}/ui/login/register/org`, { redirect: 'manual' })).status;

let openedLogin: LoginPolicyFields;

beforeAll(async () => {
  // Reopen both settings, as on a fresh instance, so the first assertion sees
  // the state the reconciler must change. Other proofs reconcile afterwards.
  await client.setRestrictions({ disallowPublicOrgRegistration: false });
  const current = await client.getLoginPolicy();
  await client.setLoginPolicy({ ...current, allowRegister: true });
  openedLogin = await client.getLoginPolicy();
});

describe('the sign-up settings on the real instance', () => {
  it('starts with public organisation registration and self-registration allowed', async () => {
    expect((await client.getRestrictions()).disallowPublicOrgRegistration).toBe(false);
    expect(openedLogin.allowRegister).toBe(true);
    expect(await orgSignUpStatus()).not.toBe(404);
  });

  it('is closed by the reconciler, and every other login policy field is kept', async () => {
    const result = await reconcile(client, desiredState(config), {}, readBrandingAssets());
    expect(result.actions).toContainEqual(
      expect.objectContaining({ kind: 'restriction', status: 'updated' })
    );
    expect(result.actions).toContainEqual(
      expect.objectContaining({ kind: 'policy', status: 'updated' })
    );
    expect((await client.getRestrictions()).disallowPublicOrgRegistration).toBe(true);
    expect(await client.getLoginPolicy()).toEqual({ ...openedLogin, allowRegister: false });
    expect(await orgSignUpStatus()).toBe(404);
  });

  it('changes nothing on a second run', async () => {
    const second = await reconcile(client, desiredState(config), {}, readBrandingAssets());
    expect(
      second.actions
        .filter((a) => a.kind === 'policy' || a.kind === 'restriction')
        .every((a) => a.status === 'unchanged')
    ).toBe(true);
  });
});
