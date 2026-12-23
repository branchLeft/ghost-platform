// The upgrade rehearsal. local/prove.sh runs this file twice on one database: with
// PROOF_UPGRADE_PHASE=before against the previous sign-in service version, and with
// PROOF_UPGRADE_PHASE=after once the pinned version has started on that database. Any other
// run skips both blocks. It uses its own tenant, so the proof's tenant expectations are unchanged.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkReconcile } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { ROLE_TENANT_ADMIN, desiredState } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { api, createUser, instanceUrl, projectGrantId, signIn } from './signin.js';
import type { TestUser } from './signin.js';

const phase = process.env['PROOF_UPGRADE_PHASE'];
const stateDir = process.env['PROOF_STATE_DIR'] ?? '';
const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const statePath = join(stateDir, 'upgrade.json');
const sinkLog = join(stateDir, 'sink.ndjson');
const portalRedirect = 'https://portal.proof.test/auth/callback';

const config = validateConfig({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  tenants: [{ slug: 'rehearsal', displayName: 'REHEARSAL' }],
});

const client = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

interface Saved {
  readonly orgId: string;
  readonly projectId: string;
  readonly portalClientId: string;
  readonly user: TestUser;
}

interface SinkEntry {
  readonly event: string;
  readonly to?: string[];
  readonly body?: string;
}

/** Every message the mail sink has logged for one address. */
const mailTo = (address: string): SinkEntry[] =>
  existsSync(sinkLog)
    ? readFileSync(sinkLog, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as SinkEntry)
        .filter((entry) => entry.event === 'message' && (entry.to ?? []).includes(address))
    : [];

async function until(what: string, limitMs: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe.skipIf(phase !== 'before')('the previous sign-in service version, before the upgrade', () => {
  it('reconciles the rehearsal tenant, and a person made there signs in', async () => {
    const result = await reconcile(client, desiredState(config));
    expect(result.drift).toBe(false);
    const orgId = result.outputs.tenantOrgIds['rehearsal'] ?? '';
    expect(orgId).not.toBe('');
    const user = await createUser({
      orgId,
      projectId: result.outputs.projectId,
      roleKey: ROLE_TENANT_ADMIN,
      projectGrantId: await projectGrantId(result.outputs.ownerOrgId, result.outputs.projectId, orgId),
    });
    const outcome = await signIn({
      clientId: result.outputs.clientIds.portal,
      redirectUri: portalRedirect,
      projectId: result.outputs.projectId,
      user,
    });
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.token).toBeDefined();

    const saved: Saved = {
      orgId,
      projectId: result.outputs.projectId,
      portalClientId: result.outputs.clientIds.portal,
      user,
    };
    writeFileSync(statePath, JSON.stringify(saved), { mode: 0o600 });
  });
});

describe.skipIf(phase !== 'after')('the pinned sign-in service version, on the same database', () => {
  const saved = (): Saved => JSON.parse(readFileSync(statePath, 'utf8')) as Saved;

  it('finds the configuration as wanted, and a second run changes nothing', async () => {
    const report = await checkReconcile(client, desiredState(config), {});
    expect(report.problem).toBeUndefined();
    expect(report.code).toBe(0);

    const again = await reconcile(client, desiredState(config));
    expect(again.drift).toBe(false);
    expect(again.actions.every((action) => action.status === 'unchanged')).toBe(true);
  });

  it('still signs the person made before the upgrade in', async () => {
    const before = saved();
    const outcome = await signIn({
      clientId: before.portalClientId,
      redirectUri: portalRedirect,
      projectId: before.projectId,
      user: before.user,
    });
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.token).toBeDefined();
  });

  it('sends a password reset to that person', async () => {
    const before = saved();
    const person = await client.getPerson(before.orgId, before.user.userId);
    const address = person?.email ?? '';
    expect(address).toMatch(/@proof\.test$/);
    const already = mailTo(address).length;

    // No medium in the request: Zitadel emails its default link.
    await api(`/v2/users/${encodeURIComponent(before.user.userId)}/password_reset`, {}, before.orgId);
    await until('the password reset', 45000, () => mailTo(address).length > already);
    expect(mailTo(address)).toHaveLength(already + 1);
  });

  it('creates an invitable person and sends the invitation', async () => {
    const before = saved();
    const name = `inv${randomUUID().slice(0, 8)}`;
    const address = `${name}@proof.test`;
    const invitedId = await client.createInvitableUser(before.orgId, {
      username: name,
      givenName: 'TEST',
      familyName: 'INVITEE',
      email: address,
    });
    await client.sendInvite(invitedId);
    await until('the invitation', 45000, () => mailTo(address).length > 0);
    expect(mailTo(address)[0]?.body).toContain('invite');
    expect(mailTo(address)).toHaveLength(1);
  });
});
