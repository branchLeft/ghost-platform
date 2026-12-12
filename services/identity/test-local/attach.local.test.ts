import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { attachAll, ATTACH_INTENT_KEY, loginNameOf, organisationIdOf } from '../src/attach.js';
import { writeFileAtomic } from '../src/atomicWrite.js';
import type { AttachResult } from '../src/attach.js';
import { runAttach } from '../src/attach-run.js';
import type { AttachClient } from '../src/client.js';
import { validateConfig } from '../src/config.js';
import { desiredState, ROLE_PROSPECT, ROLE_TENANT_ADMIN, tenantOrgName } from '../src/desired.js';
import { managementClient, USER_PAGE_SIZE } from '../src/management.js';
import type { Outputs } from '../src/reconcile.js';
import { reconcile } from '../src/reconcile.js';
import { signupKeyOf } from '../src/signupKey.js';
import { readSmtpPassword } from '../src/smtp.js';
import { createTokenVerifier } from '../src/verifier.js';
import { api, createUser, instanceUrl, projectGrantId, signIn } from './signin.js';

// The attach command against a real Zitadel and its mail sink: the proof the
// unit tests' stand-in cannot give. The throwaway instance is the version
// production pins, started by `local/prove.sh`.

const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const stateDir = process.env['PROOF_STATE_DIR'] ?? '';
const smtpUser = process.env['PROOF_SMTP_USER'] ?? '';
const smtpPassword = process.env['PROOF_SMTP_PASSWORD'] ?? '';
const dbContainer = process.env['PROOF_DB_CONTAINER'] ?? 'identity-proof-db-1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The same addresses the other local proofs register, so every proof reconciles
// one desired state. Sign-in never fetches a redirect address: Zitadel hands the
// callback back to the test, so an https name that does not resolve is enough.
const ORIGINS = {
  console: 'https://console.proof.test',
  portal: 'https://portal.proof.test',
  frontdoor: 'https://front.proof.test',
};
const config = validateConfig({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  tenants: [],
  smtp: { host: 'localhost', port: 2525, tls: false, senderAddress: smtpUser, senderName: 'PROOF' },
});

const client = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

interface SinkEntry {
  event: string;
  to?: string[];
  body?: string;
}
const sinkLog = join(stateDir, 'sink.ndjson');
const mail = (): SinkEntry[] =>
  existsSync(sinkLog)
    ? readFileSync(sinkLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as SinkEntry)
        .filter((e) => e.event === 'message')
    : [];
const mailTo = (address: string): SinkEntry[] => mail().filter((m) => m.to?.includes(address));
async function until<T>(what: string, limitMs: number, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const found = probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
    await sleep(250);
  }
}

let outputs: Outputs;
let prospectGrant: string;
let counter = 0;
const unique = (): string => `${Date.now().toString(36)}${(counter += 1)}`;

/** A visitor of the front door, with a real password and the prospect role. */
async function visitor() {
  const user = await createUser({
    orgId: outputs.prospectOrgId,
    projectId: outputs.projectId,
    roleKey: ROLE_PROSPECT,
    projectGrantId: prospectGrant,
  });
  return user;
}

/** A visitor with a chosen verified flag, made without any mail. */
async function plainVisitor(
  verified: boolean,
  username = `v${unique()}`
): Promise<{ id: string; email: string }> {
  const email = `${username}@visitors.proof.test`;
  const made = await api(
    '/management/v1/users/human/_import',
    {
      userName: username,
      profile: { firstName: 'PLAIN', lastName: 'VISITOR' },
      email: { email, isEmailVerified: verified },
      password: 'Aa1!zzzzzzzzzzzzzz',
      passwordChangeRequired: false,
    },
    outputs.prospectOrgId
  );
  return { id: made['userId'] as string, email };
}

const zitadelContainer = process.env['PROOF_ZITADEL_CONTAINER'] ?? 'identity-proof-zitadel-1';
const humanUsers = async (orgId: string): Promise<unknown[]> =>
  (
    (await api(
      '/management/v1/users/_search',
      { queries: [{ typeQuery: { type: 'TYPE_HUMAN' } }] },
      orgId
    )) as { result?: unknown[] }
  ).result ?? [];

const accountFor = (site: string): string =>
  `00000000-0000-4000-8000-${createHash('sha1').update(site).digest('hex').slice(0, 12)}`;
const item = (site: string, subject: string) => ({
  accountId: accountFor(site),
  siteName: site,
  signupKey: signupKeyOf(subject),
});
const lines = (...values: object[]) => values.map((value, i) => ({ line: i + 1, value }));

/** Wraps the real client so that the process "dies" straight after one write. */
function dyingAfter(op: keyof AttachClient): AttachClient {
  let armed = true;
  return new Proxy(client, {
    get(target, property, receiver) {
      const original = Reflect.get(target, property, receiver) as unknown;
      if (property !== op || typeof original !== 'function') return original;
      return async (...args: unknown[]) => {
        const outcome = await (original as (...a: unknown[]) => Promise<unknown>).apply(
          target,
          args
        );
        if (armed) {
          armed = false;
          throw new Error('process died');
        }
        return outcome;
      };
    },
  });
}

beforeAll(async () => {
  const secrets = mkdtempSync(join(tmpdir(), 'proof-attach-'));
  const passwordPath = join(secrets, 'smtp-password');
  // The mail proof rotates the mail host's password and leaves the new one in this
  // file, so a run that follows it must use that one.
  const rotated = join(stateDir, 'sink-password');
  const current = existsSync(rotated) ? readFileSync(rotated, 'utf8').trim() : smtpPassword;
  writeFileSync(passwordPath, `${current}\n`);
  chmodSync(passwordPath, 0o600);
  writeFileSync(join(stateDir, 'mode'), 'ok');
  outputs = (
    await reconcile(client, desiredState(config), {
      smtpPassword: readSmtpPassword(passwordPath),
    })
  ).outputs;
  prospectGrant = await projectGrantId(
    outputs.ownerOrgId,
    outputs.projectId,
    outputs.prospectOrgId
  );
}, 120000);

describe('the key is the database function’s own', () => {
  it('matches PostgreSQL’s encode(sha256(convert_to(subject, UTF8)), hex) for a real subject', async () => {
    const user = await visitor();
    const signed = await signIn({
      clientId: outputs.clientIds.prospect,
      redirectUri: `${ORIGINS.frontdoor}/auth/callback`,
      projectId: outputs.projectId,
      user,
    });
    expect(signed.refusal).toBeUndefined();
    const subject = signed.claims?.['sub'] as string;
    // The subject the front door would see is the user's id.
    expect(subject).toBe(user.userId);
    for (const probe of [subject, 'é-subject', ' 1']) {
      const database = execFileSync(
        'docker',
        [
          'exec',
          dbContainer,
          'psql',
          '-U',
          'postgres',
          '-tA',
          '-c',
          `SELECT encode(sha256(convert_to('${probe}', 'UTF8')), 'hex')`,
        ],
        { encoding: 'utf8' }
      ).trim();
      expect(signupKeyOf(probe)).toBe(database);
    }
  });
});

describe('attaching a customer on a real Zitadel', () => {
  let person: Awaited<ReturnType<typeof visitor>>;
  let personAddress: string;
  let first: AttachResult;

  beforeAll(async () => {
    // Enough visitors that the one wanted is past the first two pages.
    for (let i = 0; i < 2 * USER_PAGE_SIZE + 5; i += 1) {
      await api('/v2/users/human', {
        organization: { orgId: outputs.prospectOrgId },
        username: `filler-${unique()}`,
        profile: { givenName: 'FILL', familyName: 'ER' },
        email: { email: `filler-${i}-${unique()}@visitors.proof.test`, isVerified: true },
      });
    }
    person = await visitor();
  }, 180000);

  it('finds the person past the first pages, makes the organisation, the login and both grants', async () => {
    const [result] = await attachAll(client, lines(item('bluebell', person.userId)));
    first = result as AttachResult;
    expect(first).toMatchObject({ ok: true, site: 'bluebell' });
    if (!first.ok) return;
    expect(first.made).toEqual([
      'organisation',
      'organisation-grant',
      'user',
      'user-grant',
      'invitation',
    ]);
    expect((await client.findOrg(tenantOrgName('bluebell')))?.id).toBe(first.organisationId);
    const orgGrant = await client.findGrant(
      outputs.ownerOrgId,
      outputs.projectId,
      first.organisationId
    );
    expect(orgGrant?.roleKeys).toEqual([ROLE_TENANT_ADMIN]);
    const made = await client.findUser(first.organisationId, loginNameOf('bluebell'));
    expect(made).toMatchObject({ isHuman: true, state: 'USER_STATE_ACTIVE' });
    personAddress = made?.email ?? '';
    expect(personAddress).toMatch(/@proof\.test$/);
    const grant = await client.findUserGrant(first.organisationId, made!.id, outputs.projectId);
    expect(grant).toMatchObject({ roleKeys: [ROLE_TENANT_ADMIN], projectGrantId: orgGrant?.id });
    // The visitor's own login is left as it was, with the note of what was made for them.
    expect(
      await client.getUserMetadata(outputs.prospectOrgId, person.userId, ATTACH_INTENT_KEY)
    ).toBe(`${accountFor('bluebell')}:bluebell`);
  });

  it('copied a verified address, and the invitation went to it once', async () => {
    const sent = await until('the invitation', 45000, () => mailTo(personAddress)[0]);
    expect(sent.body).toContain('invite');
    expect(mailTo(personAddress)).toHaveLength(1);
    const origin = await client.getPerson(outputs.prospectOrgId, person.userId);
    expect(origin?.email).toBe(personAddress);
  });

  it('lets the customer sign in to the portal as a member of their own organisation, once they have set a password', async () => {
    if (!first.ok) throw new Error('not attached');
    const made = await client.findUser(first.organisationId, loginNameOf('bluebell'));
    const password = `Aa1!${unique()}${unique()}`;
    // What following the invitation does: sets the first password.
    await api(`/v2/users/${made!.id}/password`, {
      newPassword: { password, changePasswordRequired: false },
    });
    const portal = createTokenVerifier({
      issuer: instanceUrl,
      clientId: outputs.clientIds.portal,
      requiredRole: ROLE_TENANT_ADMIN,
      allowedOrgIds: new Set([first.organisationId]),
      leewaySeconds: 30,
    });
    const signed = await signIn({
      clientId: outputs.clientIds.portal,
      redirectUri: `${ORIGINS.portal}/auth/callback`,
      projectId: outputs.projectId,
      user: { userId: made!.id, password },
    });
    expect(signed.refusal).toBeUndefined();
    expect(await portal.verify(signed.token!)).toMatchObject({
      ok: true,
      orgId: first.organisationId,
    });
    // The visitor’s own login is not a way into the portal.
    const asVisitor = await signIn({
      clientId: outputs.clientIds.portal,
      redirectUri: `${ORIGINS.portal}/auth/callback`,
      projectId: outputs.projectId,
      user: person,
    });
    if (asVisitor.token) expect((await portal.verify(asVisitor.token)).ok).toBe(false);
    else expect(asVisitor.refusal).toBeDefined();
  });

  it('changes nothing and sends nothing on a second run', async () => {
    const before = mail().length;
    const [again] = await attachAll(client, lines(item('bluebell', person.userId)));
    expect(again).toMatchObject({ ok: true, made: [] });
    if (again?.ok && first.ok) expect(again.organisationId).toBe(first.organisationId);
    await sleep(3000);
    expect(mail()).toHaveLength(before);
  });

  it('refuses a person nobody holds, an unverified address and a key one digit out, and makes nothing', async () => {
    const unverified = await plainVisitor(false);
    // Zitadel itself mails an unverified address a code; that is not this command's mail.
    await sleep(4000);
    const theirMail = mailTo(unverified.email).length;
    const real = signupKeyOf(person.userId);
    const wrongKey = `${real.slice(0, 63)}${real.endsWith('0') ? '1' : '0'}`;
    const orgsBefore = (await client.findOrg(tenantOrgName('ghost'))) ?? null;
    const results = await attachAll(
      client,
      lines(item('ghost', 'no-such-subject'), item('shy', unverified.id), {
        accountId: accountFor('closeone'),
        siteName: 'closeone',
        signupKey: wrongKey,
      })
    );
    expect(results.map((r) => (r.ok ? 'ok' : r.code))).toEqual([
      'NO_MATCH',
      'ADDRESS_NOT_VERIFIED',
      'NO_MATCH',
    ]);
    expect(orgsBefore).toBeNull();
    for (const site of ['ghost', 'shy', 'closeone']) {
      expect(await client.findOrg(tenantOrgName(site))).toBeNull();
    }
    await sleep(4000);
    expect(mailTo(unverified.email)).toHaveLength(theirMail);
  });

  it('refuses an organisation of that name it did not make, and puts nothing in it', async () => {
    const other = await plainVisitor(true);
    const theirs = await client.createOrg(tenantOrgName('poppy'));
    const [result] = await attachAll(client, lines(item('poppy', other.id)));
    expect(result).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(await client.findUser(theirs.id, loginNameOf('poppy'))).toBeNull();
    expect(await client.findGrant(outputs.ownerOrgId, outputs.projectId, theirs.id)).toBeNull();
    expect(mailTo(other.email)).toHaveLength(0);
  });

  it('says the login name is taken when someone registered it first, and invites nobody', async () => {
    await plainVisitor(true, loginNameOf('daffodil'));
    const other = await plainVisitor(true);
    const [result] = await attachAll(client, lines(item('daffodil', other.id)));
    expect(result).toMatchObject({ ok: false, code: 'USERNAME_TAKEN' });
    expect(mailTo(other.email)).toHaveLength(0);
    // Found before anything was made: no organisation, and no note on the visitor.
    expect(await client.findOrg(tenantOrgName('daffodil'))).toBeNull();
    expect(
      await client.getUserMetadata(outputs.prospectOrgId, other.id, ATTACH_INTENT_KEY)
    ).toBeNull();
  });

  it('makes the organisation with the id its account fixes', async () => {
    if (!first.ok) throw new Error('not attached');
    expect(first.organisationId).toBe(organisationIdOf(accountFor('bluebell')));
  });

  it('gives a second account that names the same site and the same person nothing', async () => {
    const [result] = await attachAll(
      client,
      lines({ ...item('bluebell', person.userId), accountId: accountFor('someone-else') })
    );
    expect(result).toMatchObject({ ok: false, code: 'SIGNUP_ALREADY_ATTACHED' });
    if (!first.ok) throw new Error('not attached');
    expect(await humanUsers(first.organisationId)).toHaveLength(1);
  });

  it('gives a second account that names the same site and another person nothing', async () => {
    const other = await plainVisitor(true);
    const [result] = await attachAll(
      client,
      lines({ ...item('bluebell', other.id), accountId: accountFor('another') })
    );
    expect(result).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    if (!first.ok) throw new Error('not attached');
    expect(await humanUsers(first.organisationId)).toHaveLength(1);
    expect(mailTo(other.email)).toHaveLength(0);
  });

  it('lets exactly one of two runs that race to make the same site win it', async () => {
    const mine = await plainVisitor(true);
    const theirs = await plainVisitor(true);
    const runs = await Promise.all([
      attachAll(client, lines({ ...item('race', mine.id), accountId: accountFor('racer-a') })),
      attachAll(client, lines({ ...item('race', theirs.id), accountId: accountFor('racer-b') })),
    ]);
    const outcomes = runs.map(([r]) => r as AttachResult);
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
    const winner = outcomes.find((r) => r.ok);
    const loser = outcomes.find((r) => !r.ok);
    expect(loser).toMatchObject({ ok: false });
    if (!winner?.ok) throw new Error('nobody won');
    expect([
      'ORG_DRIFT',
      'SIGNUP_ALREADY_ATTACHED',
      'IDENTITY_SERVICE_ERROR',
      'USERNAME_TAKEN',
    ]).toContain(loser && !loser.ok ? loser.code : '');
    const org = await client.findOrg(tenantOrgName('race'));
    expect(org?.id).toBe(winner.organisationId);
    expect(await humanUsers(winner.organisationId)).toHaveLength(1);
    const winnerAddress = winner.accountId === accountFor('racer-a') ? mine.email : theirs.email;
    const loserAddress = winnerAddress === mine.email ? theirs.email : mine.email;
    await until('the invitation', 45000, () => mailTo(winnerAddress)[0]);
    await sleep(2000);
    expect(mailTo(winnerAddress)).toHaveLength(1);
    expect(mailTo(loserAddress)).toHaveLength(0);
  }, 120000);

  it('never takes an organisation someone made in the gap after a crash for the one it was making', async () => {
    const who = await plainVisitor(true);
    const [crashed] = await attachAll(dyingAfter('setUserMetadata'), lines(item('gappy', who.id)));
    expect(crashed).toMatchObject({ ok: false });
    const theirs = await client.createOrg(tenantOrgName('gappy'));
    const [again] = await attachAll(client, lines(item('gappy', who.id)));
    expect(again).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(await client.findUser(theirs.id, loginNameOf('gappy'))).toBeNull();
    expect(await client.findGrant(outputs.ownerOrgId, outputs.projectId, theirs.id)).toBeNull();
    expect(mailTo(who.email)).toHaveLength(0);
  });

  it('leaves Zitadel logging no missing translation, which would carry the code and the address', () => {
    const logs = spawnSync('docker', ['logs', zitadelContainer], { encoding: 'utf8' });
    const lines_ = `${logs.stdout}${logs.stderr}`
      .split('\n')
      .filter((l) => l.includes('missing translation') && l.includes('InviteUser'));
    expect(lines_).toEqual([]);
  });

  for (const op of [
    'createOrg',
    'createGrant',
    'createInvitableUser',
    'createUserGrant',
    'sendInvite',
  ] as const) {
    it(`heals a crash straight after ${op}, with one organisation and one login, and one invitation (two when it died between sending and noting it)`, async () => {
      const site = `crash-${op.toLowerCase()}`;
      const who = await plainVisitor(true);
      const [crashed] = await attachAll(dyingAfter(op), lines(item(site, who.id)));
      expect(crashed).toMatchObject({ ok: false });
      const [healed] = await attachAll(client, lines(item(site, who.id)));
      expect(healed).toMatchObject({ ok: true });
      if (!healed?.ok) return;
      const org = await client.findOrg(tenantOrgName(site));
      expect(org?.id).toBe(healed.organisationId);
      const users = await api(
        '/management/v1/users/_search',
        { queries: [{ typeQuery: { type: 'TYPE_HUMAN' } }] },
        org!.id
      );
      expect(users['result']).toHaveLength(1);
      const user = await client.findUser(org!.id, loginNameOf(site));
      expect(await client.findUserGrant(org!.id, user!.id, outputs.projectId)).toMatchObject({
        roleKeys: [ROLE_TENANT_ADMIN],
      });
      await until('the invitation', 45000, () => mailTo(who.email)[0]);
      await sleep(1500);
      // A crash between sending the invitation and noting it sent mails the customer
      // once more on the healing run, and no more than that.
      expect(mailTo(who.email).length).toBe(op === 'sendInvite' ? 2 : 1);
      const [third] = await attachAll(client, lines(item(site, who.id)));
      expect(third).toMatchObject({ ok: true, made: [] });
    }, 120000);
  }

  it('writes the results file through the command, with no address or credential in it or on screen', async () => {
    const who = await plainVisitor(true);
    const screen: string[] = [];
    const written = new Map<string, string>();
    const outDir = mkdtempSync(join(tmpdir(), 'proof-results-'));
    const credential = readFileSync(tokenFile, 'utf8').trim();
    const code = await runAttach({
      argv: [],
      env: {
        ZITADEL_URL: instanceUrl,
        ZITADEL_TOKEN_FILE: tokenFile,
        IDENTITY_AWAITING_FILE: '/awaiting.json',
        IDENTITY_RESULTS_FILE: '/results.json',
      },
      readText: (path) =>
        path === '/awaiting.json'
          ? JSON.stringify({ version: 1, awaiting: [item('through-cli', who.id)] })
          : readFileSync(path, 'utf8'),
      writeFileAtomic: (path, text) => {
        written.set(path, text);
        writeFileAtomic(join(outDir, 'results.json'), text);
      },
      stderr: (t) => screen.push(t),
      client: (options) => managementClient({ ...options, fetch: (t, i) => fetch(t, i) }),
    });
    expect(code).toBe(0);
    expect(readFileSync(join(outDir, 'results.json'), 'utf8')).toBe(written.get('/results.json'));
    expect(statSync(join(outDir, 'results.json')).mode & 0o777).toBe(0o600);
    const results = JSON.parse(written.get('/results.json') ?? '') as {
      results: { accountId: string; outcome: string; organisationId: string }[];
    };
    expect(results.results).toHaveLength(1);
    expect(results.results[0]).toMatchObject({
      accountId: accountFor('through-cli'),
      outcome: 'attached',
    });
    expect((await client.findOrg(tenantOrgName('through-cli')))?.id).toBe(
      results.results[0]?.organisationId
    );
    const everything = [...screen, ...written.values()].join('\n');
    expect(everything).not.toContain(who.email);
    expect(everything).not.toContain(credential);
    expect(everything).not.toContain(who.id);
    await until('the invitation', 45000, () => mailTo(who.email)[0]);
  }, 120000);
});
