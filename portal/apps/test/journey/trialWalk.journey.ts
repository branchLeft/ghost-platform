import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALLBACK_PATH } from 'ghost-platform-identity/dist/index.js';
import { CURATED_OUTLET_TYPES } from 'ghost-platform-portal-data/prospect';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFixture,
  FIXTURE_DATABASE,
  LOGIN_PASSWORD,
  type Fixture,
} from '../../../data/test/helpers.js';
import { CLIENT_PROSPECT, PROJECT_ID } from '../idp.js';
import { SELECT_PATH, startTestIdp, type TestIdp } from '../idpServer.js';
import { generateTestCertificate } from '../selfSignedCert.js';
import { startSmtpHarness, type SmtpHarness } from '../supportSmtpServer.js';
import { freePort, startApp, waitUntilServing, type Running } from './processes.js';
import { targetFromEnv } from './target.js';

/**
 * A trial from the first page to its end, with the settings the alpha runs with: the front door
 * admits listed addresses only, and the lifecycle worker, the stop pass, the reaper and the
 * ended-mail pass are the built programs, each run once as its timer runs it. Real: those
 * programs, the database with its roles, and the mail as an SMTP server receives it. Stood in
 * for: the identity provider, the demo host's broker (it answers as the broker's own client
 * documents) and the gate's half of signing in, which the gate's own tests prove on a real Ghost.
 */

const APPS_DIR = fileURLToPath(new URL('../../', import.meta.url));
const LOOPBACK = '127.0.0.1';
const PROSPECT_ORG_ID = 'org-prospects-walk';
const ZONE = 'trials.example.test';
const LISTED = 'listed@example.test';
const SECOND = 'second@example.test';
const UNLISTED = 'unlisted@example.test';
const SENDER = 'hello@example.test';
const OWNER_INBOX = 'owner@example.test';
const PUBLICATION = 'WALK_PUBLICATION';

const GHOST_IMAGE = `ghost:6.55.0-alpine@sha256:${'a'.repeat(64)}`;
const ESTATE = {
  zones: {
    demoZone: ZONE,
    platformZone: 'platform.example.test',
    ownedDomains: [ZONE, 'platform.example.test'],
    demoMailDomain: 'mail.example.test',
    // Without this the worker refuses to describe a site that carries the sign-in key.
    imagesWithBreakGlassAdapter: [GHOST_IMAGE],
  },
  image: GHOST_IMAGE,
  appHostIp: '10.20.1.50',
  uidBase: 30001,
  appPortBase: 9300,
  healthPortBase: 10100,
  dataRoot: '/data',
  spoolRoot: '/var/spool',
  mail: { ceiling: 20, estateCeiling: 500 },
  limits: { membersCap: 50, staffCap: null },
  caps: { cpus: '1.0', cpuShares: 512, pidsLimit: 256, nofile: 4096 },
};

interface BrokerCall {
  readonly path: string;
  readonly body: Record<string, unknown>;
  /** A reconcile that put a copy on the slot. A key step for a slot that already serves its key is not one. */
  readonly deployed: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** The break-glass public key a reconcile's descriptor carries, when it enables break-glass. */
function keyOf(body: Record<string, unknown>): string | undefined {
  const descriptor = body['descriptor'];
  if (!isRecord(descriptor)) return undefined;
  const breakGlass = descriptor['breakGlass'];
  if (!isRecord(breakGlass) || breakGlass['kind'] !== 'enabled') return undefined;
  const publicKey = breakGlass['publicKey'];
  return typeof publicKey === 'string' ? publicKey : undefined;
}

/**
 * The demo host's broker as its client documents it: it runs what it is sent, and frees a slot.
 * As the real broker does (its `giveSlotItsKey`), a key step for a slot that already serves that
 * key is answered 200 with no deploy, and a deploy of a descriptor with a key leaves the slot
 * serving it. `deployed` says which calls put a copy on a slot; every call is in `calls`.
 */
async function startBroker(): Promise<{ server: Server; url: string; calls: BrokerCall[] }> {
  const calls: BrokerCall[] = [];
  const running = new Set<string>();
  const served = new Map<string, string>();
  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const path = request.url ?? '';
    if (request.method === 'GET') {
      const up = running.has(path.replace('/status/', ''));
      return answer(200, { phase: up ? 'running' : 'free', healthy: up });
    }
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (text += chunk));
    request.on('end', () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      const slot = String(body['slot']);
      const key = keyOf(body);
      const replay =
        path === '/reconcile' &&
        body['keepPassphrase'] === true &&
        running.has(slot) &&
        key !== undefined &&
        served.get(slot) === key;
      calls.push({ path, body, deployed: path === '/reconcile' && !replay });
      if (path === '/reconcile') {
        if (!replay) {
          running.add(slot);
          if (key === undefined) served.delete(slot);
          else served.set(slot, key);
        }
        return answer(200, { phase: 'running', slot, colour: 'a' });
      }
      if (path === '/reset') {
        running.delete(slot);
        served.delete(slot);
        return answer(200, { phase: 'free', slot });
      }
      return answer(409, { reason: 'nothing-to-freeze' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  return {
    server,
    calls,
    url: `http://${LOOPBACK}:${String((server.address() as AddressInfo).port)}`,
  };
}

/** One message's readable text: quoted-printable undone, so words and links can be searched for. */
function readable(raw: string): string {
  const bytes = raw
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** A browser: one cookie jar, and no redirect followed on its own. */
class Visitor {
  readonly #jar = new Map<string, string>();
  constructor(
    readonly origin: string,
    readonly user: string
  ) {}

  async go(path: string, form?: Record<string, string>): Promise<Response> {
    const response = await fetch(new URL(path, this.origin), {
      method: form === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: {
        cookie: [...this.#jar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(form === undefined
          ? {}
          : { origin: this.origin, 'content-type': 'application/x-www-form-urlencoded' }),
      },
      ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
    });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';', 1)[0] ?? '';
      this.#jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
    }
    return response;
  }

  /** Signs in through the front door's own /login; the answer is the callback's. */
  async signIn(): Promise<Response> {
    const authorize = (await this.go('/login')).headers.get('location') ?? '';
    const page = await (await fetch(authorize)).text();
    const request = /name="request" value="([^"]+)"/.exec(page)?.[1] ?? '';
    const chosen = await fetch(`${new URL(authorize).origin}${SELECT_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request, user: this.user }),
    });
    return this.go(chosen.headers.get('location') ?? '');
  }
}

const TRIAL_FORM = {
  go: 'send',
  publicationName: PUBLICATION,
  description: 'D'.repeat(100),
  outletType: CURATED_OUTLET_TYPES[0]?.slug ?? '',
  newToGhost: 'yes',
};

const target = targetFromEnv(process.env);

// The worker's folders are written to, which the image rig's read-only mount does not allow.
describe.skipIf(target.kind !== 'dist')('a trial, from the first page to its end', () => {
  const closers: (() => Promise<void> | void)[] = [];
  const signing = generateKeyPairSync('ed25519');
  const publicKey = signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  let fixture: Fixture;
  let idp: TestIdp;
  let mail: SmtpHarness;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let frontdoor: Running;
  let workerEnv: Record<string, string>;
  let listed: Visitor;
  let second: Visitor;
  let origin: string;
  let site = '';

  /** One run of a worker's program, as its timer starts it. */
  const run = (program: string): Promise<{ code: number | null; log: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [`dist/lifecycle/${program}.js`], {
        cwd: APPS_DIR,
        env: workerEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let log = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => (log += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, log }));
    });
  const mailTo = (address: string): string[] =>
    mail.delivered
      .map((message) => readable(message.raw))
      .filter((text) => new RegExp(`^To: .*${address}`, 'm').test(text));
  const sent = (path: string): BrokerCall[] => broker.calls.filter((call) => call.path === path);
  /** The calls that put a copy on a slot: the worker's key step on a demo that has its key is not one. */
  const deployed = (): BrokerCall[] => broker.calls.filter((call) => call.deployed);

  beforeAll(async () => {
    const adminUrl = process.env['PORTAL_TEST_DATABASE_URL'];
    if (adminUrl === undefined) throw new Error('PORTAL_TEST_DATABASE_URL is not set');
    fixture = await createFixture();
    closers.push(() => fixture.close());
    const dir = mkdtempSync(join(tmpdir(), 'trial-walk-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = (name: string, content: string | Buffer): string => {
      writeFileSync(join(dir, name), content, { mode: 0o600 });
      return join(dir, name);
    };
    const folder = (name: string): string => {
      mkdirSync(join(dir, name));
      return join(dir, name);
    };
    const database = (login: string | undefined): string => {
      const url = new URL(adminUrl);
      url.username = login ?? '';
      url.password = LOGIN_PASSWORD;
      url.pathname = `/${FIXTURE_DATABASE}`;
      return url.href;
    };

    const person = (id: string, email: string) => ({
      id,
      label: id.toUpperCase(),
      subject: `walk-${id}`,
      org: PROSPECT_ORG_ID,
      role: 'prospect',
      email,
      emailVerified: true,
    });
    idp = await startTestIdp({
      users: [person('listed', LISTED), person('second', SECOND), person('unlisted', UNLISTED)],
      clients: [{ clientId: CLIENT_PROSPECT, redirectUris: [] }],
    });
    closers.push(() => idp.close());
    const cert = generateTestCertificate({ dnsNames: ['localhost'], ipAddresses: [LOOPBACK] });
    mail = await startSmtpHarness({
      cert,
      security: 'starttls',
      user: SENDER,
      password: LOGIN_PASSWORD,
    });
    closers.push(() => mail.close());
    broker = await startBroker();
    closers.push(() => void broker.server.close());

    const list = file('listed-addresses', `${LISTED}\n${SECOND}\n`);
    const port = await freePort();
    origin = `http://${LOOPBACK}:${String(port)}`;
    idp.allowRedirect(CLIENT_PROSPECT, `${origin}${CALLBACK_PATH}`);
    const started = startApp(target, {
      app: 'frontdoor',
      port,
      filesDir: dir,
      mountPoint: dir,
      env: {
        FRONTDOOR_PUBLIC_ORIGIN: origin,
        FRONTDOOR_ISSUER_URL: idp.issuer,
        FRONTDOOR_OUTPUTS_FILE: file(
          'outputs.json',
          JSON.stringify({
            ownerOrgId: 'org-owner',
            projectId: PROJECT_ID,
            clientIds: { console: 'c', portal: 'p', prospect: CLIENT_PROSPECT },
            prospectOrgId: PROSPECT_ORG_ID,
            tenantOrgIds: {},
          })
        ),
        FRONTDOOR_DATABASE_URL_FILE: file('front', database(fixture.prospect.options.user)),
        FRONTDOOR_TRUSTED_PROXIES: '192.0.2.250',
        FRONTDOOR_AUDIENCE: 'listed',
        FRONTDOOR_ACCOUNTS: 'listed',
        FRONTDOOR_ACCOUNT_LIST_FILE: list,
        FRONTDOOR_DEMO_ZONE: ZONE,
        FRONTDOOR_TRIAL_ZONE: ZONE,
        FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE: file(
          'sign-in.pem',
          signing.privateKey.export({ format: 'pem', type: 'pkcs8' })
        ),
      },
    });
    frontdoor = started;
    closers.push(() => started.stop());
    await waitUntilServing(origin, started);

    const brokerKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    workerEnv = {
      PATH: process.env['PATH'] ?? '',
      NODE_EXTRA_CA_CERTS: file('smtp-ca.pem', cert.cert),
      LIFECYCLE_DATABASE_URL_FILE: file('worker', database(fixture.provisioner.options.user)),
      LIFECYCLE_BROKER_URL: broker.url,
      LIFECYCLE_BROKER_KEY_FILE: file('broker.key', Buffer.from(brokerKey.d ?? '', 'base64url')),
      LIFECYCLE_ESTATE_FILE: file('estate.json', JSON.stringify(ESTATE)),
      LIFECYCLE_SINK_DIR: folder('sink'),
      LIFECYCLE_STATE_DIR: folder('state'),
      LIFECYCLE_SLOTS: '0,1,2,3,4',
      OWNER_DUE_DILIGENCE_EMAIL: OWNER_INBOX,
      LIFECYCLE_SMTP_HOST: LOOPBACK,
      LIFECYCLE_SMTP_PORT: String(mail.port),
      LIFECYCLE_SMTP_USER: SENDER,
      LIFECYCLE_SMTP_PASSWORD_FILE: file('smtp-password', LOGIN_PASSWORD),
      LIFECYCLE_SMTP_SENDER: SENDER,
      LIFECYCLE_ARRIVAL_ACCOUNTS: 'listed',
      LIFECYCLE_ARRIVAL_ACCOUNT_LIST_FILE: list,
      LIFECYCLE_TRIAL_PAGE_URL: 'https://start.example.test/trial',
      LIFECYCLE_BREAK_GLASS_PUBLIC_KEY_FILE: file('break-glass.pub', publicKey),
    };
    listed = new Visitor(origin, 'listed');
    second = new Visitor(origin, 'second');
  }, 180_000);

  afterAll(async () => {
    for (const close of closers.reverse()) await close();
  });

  it('shows nothing to a visitor who is not logged in or not listed', async () => {
    const stranger = new Visitor(origin, 'unlisted');
    expect((await stranger.go('/')).status).toBe(404);
    await stranger.signIn();
    const page = await stranger.go('/');
    expect(page.status).toBe(404);
    expect(await page.text()).not.toContain('<form');
  });

  it('logs a listed person in, takes their request, and then shows their trial page', async () => {
    const back = await listed.signIn();
    expect(back.status, frontdoor.output()).toBe(302);
    expect(back.headers.get('location')).toBe('/');
    expect(await (await listed.go('/')).text()).toContain('Tell us about your publication.');
    const asked = await listed.go('/request', TRIAL_FORM);
    expect(asked.status, frontdoor.output()).toBe(200);
    expect(await asked.text()).toContain("Thank you. We're on it.");
    const again = await listed.go('/');
    expect(again.status).toBe(302);
    expect(again.headers.get('location')).toBe('/trial');
    expect(await (await listed.go('/trial')).text()).toContain('Not started yet.');
  });

  it('makes the site and mails its address and passphrase to that person', async () => {
    const pass = await run('main');
    expect(pass.code, pass.log).toBe(0);
    const [made, ...more] = deployed();
    expect(made, pass.log).toBeDefined();
    expect(more).toHaveLength(0);
    // The same pass then gives the demo its key: the broker answers it with no deploy, as the
    // descriptor it was made from already carried the key.
    const [, keyStep] = sent('/reconcile');
    expect(keyStep?.body['keepPassphrase'], pass.log).toBe(true);
    expect(keyStep?.deployed).toBe(false);
    const description = JSON.stringify(made?.body);
    expect(description).toContain(LISTED);
    expect(description).toContain(publicKey);

    const [ready = '', ...others] = mailTo(LISTED);
    expect(others).toHaveLength(0);
    expect(ready, pass.log).toContain('Your trial site is ready');
    site = /Address: (https:\/\/[a-z0-9.-]+)/.exec(ready)?.[1] ?? '';
    expect(site).toMatch(new RegExp(`^https://[a-z0-9-]+\\.${ZONE.replaceAll('.', '\\.')}$`));
    expect(ready).toContain(`Start writing: ${site}/ghost`);
    expect(ready).toContain('Manage your trial \u2192 https://start.example.test/trial');
    // The owner is sent the same passphrase, to look at the site. No log line holds it.
    const passphrase = /Passphrase: (\S+)/.exec(ready)?.[1] ?? '';
    expect(passphrase).not.toBe('');
    expect(pass.log).not.toContain(passphrase);
    const copies = mailTo(OWNER_INBOX);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toContain(`Viewing passphrase: ${passphrase}`);
    expect(copies[0]).not.toContain(LISTED);
  });

  it('shows the running trial, and its button signs them in to that site', async () => {
    const page = await (await listed.go('/trial')).text();
    expect(page).toContain(site);
    expect(page).toContain('Running');
    expect(page).toContain(`<a href="${site}/__gate/start">Open your site</a>`);

    // The gate's start route sends the browser here, with its slot and the hash of its own secret.
    const slot = String(sent('/reconcile')[0]?.body['slot']);
    const tie = createHash('sha256').update('this-browser').digest('hex');
    const host = new URL(site).host;
    const opened = await listed.go(`/trial/open?site=${host}&slot=${slot}&tie=${tie}`);
    expect(opened.status).toBe(303);
    const enter = new URL(opened.headers.get('location') ?? '');
    expect(enter.origin + enter.pathname).toBe(`${site}/__gate/enter`);
    // A signed body and its signature: the gate and the site's adapter each check both.
    const [claims = '', signature = ''] = (enter.searchParams.get('t') ?? '').split('.');
    expect(
      verify(null, Buffer.from(claims), signing.publicKey, Buffer.from(signature, 'base64url'))
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))).toMatchObject({
      sub: LISTED,
      aud: `demo-${slot}`,
      host,
      tie,
    });
  });

  it('a second pass deploys nothing and mails nobody again', async () => {
    const copies = deployed().length;
    const asked = sent('/reconcile').length;
    const mails = mail.delivered.length;
    expect((await run('main')).code).toBe(0);
    // The worker asks for the key on every pass; the broker answers it with no deploy.
    const again = sent('/reconcile').slice(asked);
    expect(again).toHaveLength(1);
    expect(again[0]?.body['keepPassphrase']).toBe(true);
    expect(again[0]?.deployed).toBe(false);
    expect(deployed()).toHaveLength(copies);
    expect(mail.delivered).toHaveLength(mails);
  });

  it('ends the trial when its holder asks, and mails them once that it has ended', async () => {
    expect((await listed.go('/end', {})).status).toBe(200);
    for (let pass = 0; pass < 2; pass += 1) {
      const swept = await run('reaperMain');
      expect(swept.code, swept.log).toBe(0);
    }
    expect(sent('/reset')).toHaveLength(1);
    const page = await (await listed.go('/trial')).text();
    expect(page).toContain('Ended');
    expect(page).not.toContain('Open your site');
    for (let pass = 0; pass < 2; pass += 1) {
      const ended = await run('endedMain');
      expect(ended.code, ended.log).toBe(0);
    }
    const mails = mailTo(LISTED).filter((text) => text.includes('Your trial site has ended'));
    expect(mails).toHaveLength(1);
  });

  it("stops another person's trial when the owner says so", async () => {
    await second.signIn();
    expect((await second.go('/request', TRIAL_FORM)).status).toBe(200);
    expect((await run('main')).code).toBe(0);
    expect(mailTo(SECOND)).toHaveLength(1);
    const owner = new OwnerDb(fixture.owner);
    const [running, ...others] = await owner.runningDemos();
    if (running === undefined) throw new Error('no trial is running');
    expect(others).toHaveLength(0);
    await owner.requestDemoStop(running.demoId);
    const stopped = await run('stopMain');
    expect(stopped.code, stopped.log).toBe(0);
    expect(sent('/reset')).toHaveLength(2);
    expect(await (await second.go('/trial')).text()).toContain('Ended');
  });
});
