import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { accountsClient } from '../src/accounts.js';
import type { Account, AccountsClient } from '../src/accounts.js';
import { validateConfig } from '../src/config.js';
import { withConfirmedAddress } from '../src/confirmedAddress.js';
import { desiredState, ROLE_PROSPECT } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import type { Outputs } from '../src/reconcile.js';
import { readSmtpPassword } from '../src/smtp.js';
import { createTokenVerifier } from '../src/verifier.js';
import { api, instanceUrl, signIn } from './signin.js';

// The program that makes strangers their accounts, against a real instance and with the only
// role it holds there: it may manage people in the prospect organisation and nothing else.

const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const stateDir = process.env['PROOF_STATE_DIR'] ?? '';
const sinkLog = join(stateDir, 'sink.ndjson');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const admin = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

let outputs: Outputs;
let programToken = '';
let accounts: AccountsClient;

/** What the service lists follows what it did by a moment. */
async function until<T>(what: string, probe: () => Promise<T | null | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const found = await probe().catch(() => undefined);
    if (found !== undefined && found !== null) return found;
    await sleep(500);
  }
  throw new Error(`gave up waiting for ${what}`);
}

const newPerson = () => ({
  address: `stranger-${randomUUID().slice(0, 8)}@proof.test`,
  givenName: 'GIVEN',
  familyName: 'FAMILY',
});

const mailsTo = (address: string): number =>
  !existsSync(sinkLog)
    ? 0
    : readFileSync(sinkLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; to?: string[] })
        .filter((entry) => entry.event === 'message' && entry.to?.includes(address)).length;

async function made(address: string): Promise<Account> {
  return until('the account', () => accounts.find(address));
}

/** Follows the invitation as the log-in page does: the code first, then a password. */
async function finish(id: string): Promise<string> {
  const { inviteCode } = await api(`/v2/users/${id}/invite_code`, { returnCode: {} });
  await api(`/v2/users/${id}/invite_code/verify`, { verificationCode: inviteCode });
  const password = `Aa1!${randomBytes(12).toString('hex')}`;
  await api(`/v2/users/${id}/password`, { newPassword: { password } });
  return password;
}

async function signInAs(address: string, userId: string, password: string) {
  const clientId = outputs.clientIds.prospect;
  const { token, refusal } = await signIn({
    clientId,
    redirectUri: 'https://front.proof.test/auth/callback',
    projectId: outputs.projectId,
    user: { userId, password },
    loginName: address,
    extraScopes: ['email'],
  });
  if (token === undefined) throw new Error(`refused: ${refusal ?? 'no reason'}`);
  const verifier = createTokenVerifier({
    issuer: instanceUrl,
    clientId,
    requiredRole: ROLE_PROSPECT,
    allowedOrgIds: new Set([outputs.prospectOrgId]),
    leewaySeconds: 30,
  });
  return withConfirmedAddress(verifier, { issuer: instanceUrl }).verify(token);
}

beforeAll(async () => {
  // The mail sink's password as it stands: the mail proof changes it, and either may run first.
  const rotated = join(stateDir, 'sink-password');
  const password = existsSync(rotated)
    ? readFileSync(rotated, 'utf8').trim()
    : (process.env['PROOF_SMTP_PASSWORD'] ?? '');
  const file = join(mkdtempSync(join(tmpdir(), 'proof-accounts-')), 'smtp-password');
  writeFileSync(file, `${password}\n`, { mode: 0o600 });
  const config = validateConfig({
    hostnames: {
      console: 'console.proof.test',
      portal: 'portal.proof.test',
      frontdoor: 'front.proof.test',
      identity: 'id.proof.test',
    },
    tenants: [],
    smtp: {
      host: 'localhost',
      port: 2525,
      tls: false,
      senderAddress: process.env['PROOF_SMTP_USER'] ?? '',
      senderName: 'PROOF',
    },
  });
  const smtpPassword = readSmtpPassword(file);
  outputs = (await reconcile(admin, desiredState(config), { smtpPassword })).outputs;

  const { prospectOrgId, projectId } = outputs;
  const machine = await api(
    '/management/v1/users/machine',
    {
      userName: `account-maker-${randomUUID().slice(0, 8)}`,
      name: 'account maker',
      accessTokenType: 'ACCESS_TOKEN_TYPE_BEARER',
    },
    prospectOrgId
  );
  const userId = String(machine['userId']);
  const member = { userId, roles: ['ORG_USER_MANAGER'] };
  await api('/management/v1/orgs/me/members', member, prospectOrgId);
  const expirationDate = '2030-01-01T00:00:00Z';
  const pat = await api(`/management/v1/users/${userId}/pats`, { expirationDate }, prospectOrgId);
  programToken = String(pat['token']);
  accounts = accountsClient({
    baseUrl: instanceUrl,
    token: () => programToken,
    fetch: (target, init) => fetch(target, init),
    orgId: prospectOrgId,
    projectId,
  });
  await until('the role to count', async () => {
    await accounts.find('nobody@proof.test');
    return true;
  });
}, 120000);

describe('an account made for a stranger', () => {
  it('sends one email, and opens nothing until its link is followed', async () => {
    const person = newPerson();
    expect(await accounts.make(person)).toBe(true);
    const account = await made(person.address);
    expect(account.confirmed).toBe(false);
    expect(Math.abs(Date.now() - account.createdAt.getTime())).toBeLessThan(60_000);

    await until('the invitation', async () => mailsTo(person.address) || undefined);
    // Long enough for a second one to have followed it.
    await sleep(8000);
    expect(mailsTo(person.address)).toBe(1);
    await expect(signInAs(person.address, account.id, 'Aa1!not-a-password')).rejects.toThrow();

    const password = await finish(account.id);
    expect(await signInAs(person.address, account.id, password)).toEqual({
      ok: true,
      orgId: outputs.prospectOrgId,
      subject: account.id,
      address: person.address,
    });
  });

  it('sends no invitation for a test address, and the link it hands over opens the page', async () => {
    const person = { ...newPerson(), address: `run-${randomUUID().slice(0, 8)}@proof.invalid` };
    const links: string[] = [];
    const keep = async (link: string): Promise<void> => void links.push(link);
    expect(await accounts.make(person, keep)).toBe(true);
    const link = new URL(links[0] ?? '');
    const page = await fetch(link);
    expect(page.status).toBe(200);
    const verificationCode = link.searchParams.get('code') ?? '';
    expect(verificationCode).not.toBe('');
    expect(await page.text()).toContain(verificationCode);

    const { id } = await made(person.address);
    await api(`/v2/users/${id}/invite_code/verify`, { verificationCode });
    await until('the confirmed address', async () =>
      (await accounts.find(person.address))?.confirmed === true ? true : undefined
    );
    await sleep(8000);
    expect(mailsTo(person.address)).toBe(0);
  });

  it('is removed while unfinished, which frees its address for a new one', async () => {
    const person = newPerson();
    await accounts.make(person);
    const first = await made(person.address);
    // While it stands, nobody can have a second one with this address.
    expect(await accounts.make(person)).toBe(false);

    const later = new Date(Date.now() + 60_000);
    const unfinished = await accounts.unconfirmedBefore(later);
    expect(unfinished.map(({ id }) => id)).toContain(first.id);
    expect(await accounts.removeUnfinished(first)).toBe(true);
    expect(await accounts.make(person)).toBe(true);
    const second = await until('the new account', async () => {
      const found = await accounts.find(person.address);
      return found?.id === first.id ? undefined : found;
    });
    expect(second.confirmed).toBe(false);
  });

  it('is not removed once its owner has a password, even from an old reading of it', async () => {
    const person = newPerson();
    await accounts.make(person);
    const before = await made(person.address);
    await finish(before.id);
    await until('the confirmed address', async () =>
      (await accounts.find(person.address))?.confirmed === true ? true : undefined
    );
    expect(before.confirmed).toBe(false);
    expect(await accounts.removeUnfinished(before)).toBe(false);
  });

  it('is not removed when someone else made it', async () => {
    const { address, givenName, familyName } = newPerson();
    await api('/v2/users/human', {
      organization: { orgId: outputs.prospectOrgId },
      username: address,
      profile: { givenName, familyName },
      email: { email: address, returnCode: {} },
    });
    expect(await accounts.removeUnfinished(await made(address))).toBe(false);
  });
});

describe('the list of people', () => {
  it('has the oldest first, whatever their ids', async () => {
    // The service sorts by id when it is not told otherwise, so the ids run the other way.
    const run = randomUUID().slice(0, 8);
    const ids = ['c', 'b', 'a'].map((letter) => `${letter}-${run}`);
    for (const userId of ids) {
      const { address, givenName, familyName } = newPerson();
      await api('/v2/users/human', {
        userId,
        organization: { orgId: outputs.prospectOrgId },
        username: address,
        profile: { givenName, familyName },
        email: { email: address, returnCode: {} },
      });
      await made(address);
    }
    const listed = await admin.listHumanUserIds(outputs.prospectOrgId);
    expect(listed.filter((id) => ids.includes(id))).toEqual(ids);
  });
});

describe('the role the program holds', () => {
  const asProgram = (path: string, body: unknown, orgId?: string) =>
    api(path, body, orgId, programToken);

  it('is refused the settings, the applications and the other organisations', async () => {
    const { ownerOrgId, prospectOrgId, projectId } = outputs;
    const user = {
      username: `u-${randomUUID().slice(0, 8)}`,
      profile: { givenName: 'GIVEN', familyName: 'FAMILY' },
      email: { email: 'u@proof.test', returnCode: {} },
    };
    const refused = [
      asProgram('/admin/v1/smtp/_search', {}),
      asProgram('/management/v1/orgs', { name: `org-${randomUUID().slice(0, 8)}` }),
      asProgram(`/management/v1/projects/${projectId}/apps/_search`, {}, ownerOrgId),
      asProgram(`/management/v1/projects/${projectId}/roles`, { roleKey: 'extra' }, ownerOrgId),
      asProgram('/v2/users/human', { ...user, organization: { orgId: ownerOrgId } }),
      asProgram('/management/v1/orgs/me/members', { userId: 'x', roles: [] }, prospectOrgId),
    ];
    for (const answer of await Promise.allSettled(refused)) {
      expect(answer.status).toBe('rejected');
      expect(String((answer as PromiseRejectedResult).reason)).toMatch(/answered 40[134]/);
    }
  });
});
