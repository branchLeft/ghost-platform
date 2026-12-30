// The upgrade rehearsal. local/prove.sh runs this file on one database. With PROOF_UPGRADE_PHASE=before it runs
// against the previous sign-in service version; with after, once the pinned version has started on that database;
// with probe, on the previous version started on the upgraded database, one case at a time (prove.sh names each
// case with -t); with back, on the previous version started on the copy taken before the upgrade. Any other run
// skips every block. It uses its own tenant, so the proof's tenant expectations are unchanged.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkReconcile } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { ROLE_TENANT_ADMIN, desiredState } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { readBrandingAssets } from '../src/brandingAssets.js';
import { readSmtpPassword } from '../src/smtp.js';
import { api, createUser, instanceUrl, projectGrantId, signIn } from './signin.js';
import type { TestUser } from './signin.js';

const phase = process.env['PROOF_UPGRADE_PHASE'];
const stateDir = process.env['PROOF_STATE_DIR'] ?? '';
const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const smtpUser = process.env['PROOF_SMTP_USER'] ?? '';
const smtpPassword = process.env['PROOF_SMTP_PASSWORD'] ?? '';
const statePath = join(stateDir, 'upgrade.json');
const probePath = join(stateDir, 'probe.json');
const sinkLog = join(stateDir, 'sink.ndjson');
const smtpPasswordPath = join(stateDir, 'smtp-password');
const portalRedirect = 'https://portal.proof.test/auth/callback';

// The same mail provider the other local proofs configure, so this rehearsal's database holds the
// provider the later proofs expect to find as wanted.
const config = validateConfig({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  tenants: [{ slug: 'rehearsal', displayName: 'REHEARSAL' }],
  smtp: { host: 'localhost', port: 2525, tls: false, senderAddress: smtpUser, senderName: 'PROOF' },
});

/** The reconciler's secrets: the SMTP password, written to a 0600 file in the state directory. */
function reconcileSecrets(): { smtpPassword: string } {
  writeFileSync(smtpPasswordPath, `${smtpPassword}\n`, { mode: 0o600 });
  chmodSync(smtpPasswordPath, 0o600);
  return { smtpPassword: readSmtpPassword(smtpPasswordPath) };
}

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
  /** Written by the after phase: the person invited after the upgrade. */
  readonly invitedUserId?: string;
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

const savedPerson = (): Saved => JSON.parse(readFileSync(statePath, 'utf8')) as Saved;

/** Signs the person made before the upgrade in to the portal, on whichever version is running. */
async function expectPersonSignsIn(saved: Saved): Promise<void> {
  const outcome = await signIn({
    clientId: saved.portalClientId,
    redirectUri: portalRedirect,
    projectId: saved.projectId,
    user: saved.user,
  });
  expect(outcome.refusal).toBeUndefined();
  expect(outcome.token).toBeDefined();
}

/** The reconciler's read-only check finds the configuration as wanted. */
async function expectCheckFindsNothing(): Promise<void> {
  const report = await checkReconcile(
    client,
    desiredState(config),
    reconcileSecrets(),
    readBrandingAssets()
  );
  expect(report.problem).toBeUndefined();
  expect(report.code).toBe(0);
}

/** A password reset for the person made before the upgrade reaches the mail sink. */
async function expectPasswordResetMail(saved: Saved): Promise<void> {
  const person = await client.getPerson(saved.orgId, saved.user.userId);
  const address = person?.email ?? '';
  expect(address).toMatch(/@proof\.test$/);
  const already = mailTo(address).length;

  // No medium in the request: Zitadel emails its default link.
  await api(`/v2/users/${encodeURIComponent(saved.user.userId)}/password_reset`, {}, saved.orgId);
  await until('the password reset', 45000, () => mailTo(address).length > already);
  expect(mailTo(address)).toHaveLength(already + 1);
}

/** Makes a new invitable person and sends the invitation. The id is handed to `record` before the
 * invitation is sent, so a later failure still leaves it on record. */
async function inviteNewPerson(orgId: string, record: (userId: string) => void): Promise<void> {
  const name = `inv${randomUUID().slice(0, 8)}`;
  const address = `${name}@proof.test`;
  const invited = await client.createInvitableUser(orgId, {
    username: name,
    givenName: 'TEST',
    familyName: 'INVITEE',
    email: address,
  });
  record(invited.id);
  await client.sendInvite(invited.id);
  await until('the invitation', 45000, () => mailTo(address).length > 0);
  expect(mailTo(address)[0]?.body).toContain('invite');
  expect(mailTo(address)).toHaveLength(1);
}

describe.skipIf(phase !== 'before')(
  'the previous sign-in service version, before the upgrade',
  () => {
    it('reconciles the rehearsal tenant, and a person made there signs in', async () => {
      const result = await reconcile(
        client,
        desiredState(config),
        reconcileSecrets(),
        readBrandingAssets()
      );
      expect(result.drift).toBe(false);
      const orgId = result.outputs.tenantOrgIds['rehearsal'] ?? '';
      expect(orgId).not.toBe('');
      const user = await createUser({
        orgId,
        projectId: result.outputs.projectId,
        roleKey: ROLE_TENANT_ADMIN,
        projectGrantId: await projectGrantId(
          result.outputs.ownerOrgId,
          result.outputs.projectId,
          orgId
        ),
      });

      const saved: Saved = {
        orgId,
        projectId: result.outputs.projectId,
        portalClientId: result.outputs.clientIds.portal,
        user,
      };
      await expectPersonSignsIn(saved);
      writeFileSync(statePath, JSON.stringify(saved), { mode: 0o600 });
    });
  }
);

describe.skipIf(phase !== 'after')(
  'the pinned sign-in service version, on the same database',
  () => {
    it('finds the configuration as wanted, and a second run changes nothing', async () => {
      await expectCheckFindsNothing();

      const again = await reconcile(
        client,
        desiredState(config),
        reconcileSecrets(),
        readBrandingAssets()
      );
      expect(again.drift).toBe(false);
      expect(again.actions.every((action) => action.status === 'unchanged')).toBe(true);
    });

    it('still signs the person made before the upgrade in', () =>
      expectPersonSignsIn(savedPerson()));

    it('sends a password reset to that person', () => expectPasswordResetMail(savedPerson()));

    it('creates an invitable person and sends the invitation', async () => {
      const before = savedPerson();
      await inviteNewPerson(before.orgId, (userId) =>
        writeFileSync(statePath, JSON.stringify({ ...before, invitedUserId: userId }), {
          mode: 0o600,
        })
      );
    });
  }
);

// Each case runs in its own vitest run, selected by its name, so prove.sh can record each answer.
describe.skipIf(phase !== 'probe')(
  'the previous sign-in service version, on the upgraded database',
  () => {
    /** The mark prove.sh asks for before it prints a yes. Written last, so only a pass leaves it. */
    const passed = (mark: string): void =>
      writeFileSync(join(stateDir, `probe-passed-${mark}`), '');

    it('probe sign-in of the person made before the upgrade', async () => {
      await expectPersonSignsIn(savedPerson());
      passed('sign-in');
    });

    it('probe reconciler check finds nothing to change', async () => {
      await expectCheckFindsNothing();
      passed('check');
    });

    it('probe password reset email is sent', async () => {
      await expectPasswordResetMail(savedPerson());
      passed('reset');
    });

    it('probe invitation reaches a new person', async () => {
      const orgId = savedPerson().orgId;
      await inviteNewPerson(orgId, (userId) =>
        writeFileSync(probePath, JSON.stringify({ orgId, userId }), { mode: 0o600 })
      );
      passed('invitation');
    });
  }
);

describe.skipIf(phase !== 'back')(
  'the previous sign-in service version, on the copy taken before the upgrade',
  () => {
    it('still signs the person made before the upgrade in', () =>
      expectPersonSignsIn(savedPerson()));

    it('does not hold the person invited after the upgrade', async () => {
      const before = savedPerson();
      if (!before.invitedUserId) throw new Error('the after phase saved no invited person');
      expect(await client.getPerson(before.orgId, before.invitedUserId)).toBeNull();
    });

    // Skipped, not passed, when the probe saved no invitee: the probe's own line already says so.
    it.skipIf(!existsSync(probePath))(
      'does not hold the person invited during the probe',
      async () => {
        const probe = JSON.parse(readFileSync(probePath, 'utf8')) as {
          orgId: string;
          userId: string;
        };
        expect(await client.getPerson(probe.orgId, probe.userId)).toBeNull();
      }
    );
  }
);
