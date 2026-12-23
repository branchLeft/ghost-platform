// Whose Mailgun account a real Ghost sends with. A Ghost booted with the bulk
// mail keys sends its newsletters to those keys, whatever is typed into its
// Mailgun settings. A Ghost booted without them sends to the typed account.
// A reader's log-in email goes by SMTP, to neither Mailgun. Made-up values,
// three stand-in listeners on the host, one Ghost at a time. Each case prints
// its observed facts as an `own-mailgun:` line before it asserts, so the CI log
// answers the question even when an assertion fails.
//
// Usage (Node 22.18 or later runs TypeScript directly):
//   IMAGE=ghost-platform:ci node --test scripts/mail-spool-proof/own-mailgun.image.test.ts
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { GhostAdmin } from '../../test-support/ghost-admin.mjs';
import {
  docker,
  pollHttp200,
  removeContainerProven,
  reservePort,
  runStep,
} from '../../test-support/image-harness.mjs';

const IMAGE: string = process.env.IMAGE ?? '';
if (IMAGE === '') {
  throw new Error('IMAGE must name the built Ghost image, e.g. IMAGE=ghost-platform:ci');
}

const SITE_URL = 'https://tenant.example.test';
const GOLDEN = new URL('../../render-core/test/golden/entry-tenant.compose.yml', import.meta.url);
const PASSWORD = 'Xk9-own-mailgun-image-test-1234';
const BOOT_TIMEOUT_MS = 120_000;
const BOOT_TEST_TIMEOUT_MS = 300_000;
const SEND_WAIT_MS = 20_000;
// How long a case watches for a stray message after the expected one arrived.
const SETTLE_MS = 2_000;
const MESSAGES_PATH = /^\/v3\/[^/]+\/messages$/;
const EVENTS_PATH = /^\/v3\/[^/]+\/events$/;
const TEST_RECIPIENT = 'editor@example.test';

// Made-up values. Nothing here is a real account or a real key.
const OURS = { domain: 'ours.example.test', key: 'key-ours-made-up-0000' };
const CUSTOMERS = { domain: 'customer.example.test', key: 'key-customer-made-up-0000' };

// The Ghost settings every case types in, and the environment every case boots with.
// The `mail__options__port` is added per run, once the SMTP sink has its port.
const BASE_ENV: Readonly<Record<string, string>> = {
  url: SITE_URL,
  database__client: 'sqlite3',
  database__connection__filename: '/var/lib/ghost/content/data/ghost.db',
  privacy__useUpdateCheck: 'false',
  BRANCHLEFT_ALLOW_LOCAL_STORAGE: 'true',
  storage__images__adapter: 'ScanningStorageAdapter',
  storage__images__wraps: 'LocalImagesStorage',
  storage__images__quarantinePath: '/var/lib/ghost/content/quarantine',
  storage__media__adapter: 'ScanningStorageAdapter',
  storage__media__wraps: 'LocalMediaStorage',
  storage__media__quarantinePath: '/var/lib/ghost/content/quarantine',
  storage__files__adapter: 'ScanningStorageAdapter',
  storage__files__wraps: 'LocalFilesStorage',
  storage__files__quarantinePath: '/var/lib/ghost/content/quarantine',
  mail__transport: 'SMTP',
  mail__from: 'noreply@example.test',
  mail__options__host: 'host.docker.internal',
  mail__options__secure: 'false',
};

interface HttpReply {
  readonly status: number;
  readonly text: string;
  readonly headers: http.IncomingHttpHeaders;
}

interface MailgunHit {
  readonly method: string;
  readonly path: string;
  readonly user: string;
  // Whether the call carried the key the customer typed. The key itself is not kept.
  readonly typedKey: boolean;
}

interface MailgunStandIn {
  readonly label: string;
  readonly port: number;
  readonly hits: MailgunHit[];
  close(): void;
}

interface SmtpSink {
  readonly port: number;
  // The domain of each recipient the sink accepted, one entry per RCPT TO.
  readonly recipientDomains: string[];
  close(): void;
}

// The slice of GhostAdmin (test-support/ghost-admin.mjs) that this test calls.
interface AdminSession {
  setupOwner(owner: { email: string; password: string; siteTitle: string }): Promise<void>;
  setSettings(entries: Record<string, string>): Promise<void>;
  settingsMap(): Promise<Record<string, unknown>>;
  createPost(post: Record<string, string>): Promise<void>;
  json(path: string): Promise<unknown>;
  call(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<HttpReply>;
}

// The request an outsider's browser makes, as the proxy forwards it. Mirrors
// test-support/ghost-container.mjs, plus the host gateway these listeners need.
class MailGhost {
  readonly name: string;
  readonly port: number;

  constructor(name: string, port: number) {
    this.name = name;
    this.port = port;
  }

  request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal
  ): Promise<HttpReply> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          method,
          path,
          signal,
          headers: {
            ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
            host: new URL(SITE_URL).host,
            origin: SITE_URL,
            'x-forwarded-proto': 'https',
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers,
            })
          );
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  remove(): void {
    removeContainerProven(this.name);
  }
}

// Every Ghost this run boots, so `after` removes whatever a failed case left.
const bootedGhosts: MailGhost[] = [];

async function startGhost(smtpPort: number, extraEnv: Record<string, string>): Promise<MailGhost> {
  return runStep(
    'start Ghost container',
    async () => {
      const port = await reservePort();
      const name = `own-mailgun-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      const ghost = new MailGhost(name, port);
      bootedGhosts.push(ghost);
      const env = { ...BASE_ENV, mail__options__port: String(smtpPort), ...extraEnv };
      const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      docker(
        'create',
        '--name',
        name,
        '--add-host',
        'host.docker.internal:host-gateway',
        '-p',
        `127.0.0.1:${port}:2368`,
        ...envArgs,
        IMAGE
      );
      docker('start', name);
      const booted = await pollHttp200(`http://127.0.0.1:${port}/`, {
        containerName: name,
        deadlineMs: BOOT_TIMEOUT_MS,
        probe: (signal) => ghost.request('GET', '/', undefined, {}, signal).then((r) => r.status),
      });
      assert.ok(booted.ok, `Ghost did not boot (${booted.detail})`);
      return ghost;
    },
    { deadlineMs: BOOT_TIMEOUT_MS + 60_000 }
  );
}

// The three bulk keys the tenant golden renders (render-core environment.ts,
// bulkMailEnvironment). Pointed at a stand-in listener, with made-up values.
function renderedBulkEnv(listener: MailgunStandIn): Record<string, string> {
  return {
    bulkEmail__mailgun__baseUrl: `http://host.docker.internal:${listener.port}`,
    bulkEmail__mailgun__domain: OURS.domain,
    bulkEmail__mailgun__apiKey: OURS.key,
  };
}

function renderedBulkKeysInGolden(): string[] {
  const text = fs.readFileSync(GOLDEN, 'utf8');
  return [...text.matchAll(/^\s+(bulkEmail__mailgun__\w+):/gm)].map((m) => m[1] ?? '');
}

// Owner set up through the admin API, then the customer's three Mailgun values
// typed into Ghost's settings, read back so we know they were stored.
async function ownerWithTypedMailgun(
  ghost: MailGhost,
  email: string,
  customerBase: string
): Promise<AdminSession> {
  const admin = new GhostAdmin(ghost) as unknown as AdminSession;
  await admin.setupOwner({ email, password: PASSWORD, siteTitle: 'SITE_TITLE' });
  await admin.setSettings({
    mailgun_base_url: customerBase,
    mailgun_domain: CUSTOMERS.domain,
    mailgun_api_key: CUSTOMERS.key,
  });
  const stored = await admin.settingsMap();
  assert.equal(stored.mailgun_base_url, customerBase, 'mailgun_base_url reads back as typed');
  assert.equal(stored.mailgun_domain, CUSTOMERS.domain, 'mailgun_domain reads back as typed');
  // Ghost hides a stored key when it is read back. Case 2 checks the key itself,
  // where the message arrives.
  assert.match(
    String(stored.mailgun_api_key),
    /^\u2022+$/,
    'mailgun_api_key is stored, and hidden when read back'
  );
  return admin;
}

// A draft post, then Ghost's own test-email route for it (email_previews, admin API).
async function sendTestNewsletter(admin: AdminSession, slug: string): Promise<HttpReply> {
  await admin.createPost({
    slug,
    title: 'OWN_MAILGUN_DRAFT',
    html: '<p>OWN_MAILGUN_BODY</p>',
    status: 'draft',
  });
  const found = (await admin.json(`/posts/?filter=slug:${slug}&fields=id,status`)) as {
    posts: { id: string; status: string }[];
  };
  const post = found.posts[0];
  assert.ok(post && post.status === 'draft', `the draft post ${slug} exists as a draft`);
  const res = await admin.call('POST', `/email_previews/posts/${post.id}/`, {
    emails: [TEST_RECIPIENT],
  });
  assert.equal(res.status, 204, `test newsletter answered ${res.status}: ${res.text}`);
  return res;
}

function basicAuth(header: string | undefined): { user: string; typedKey: boolean } {
  const encoded = /^Basic (.+)$/.exec(header ?? '')?.[1];
  if (encoded === undefined) return { user: '(no basic auth)', typedKey: false };
  const [user = '', key] = Buffer.from(encoded, 'base64').toString('utf8').split(':');
  return { user, typedKey: key === CUSTOMERS.key };
}

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// Stands in for one Mailgun: records each call (method, path, basic-auth user),
// answers a message POST as Mailgun does and an events GET with no events.
function startMailgunStandIn(label: string): Promise<MailgunStandIn> {
  const hits: MailgunHit[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      hits.push({ method: req.method ?? '', path, ...basicAuth(req.headers.authorization) });
      if (req.method === 'POST' && MESSAGES_PATH.test(path)) {
        reply(res, 200, { id: '<x@example.test>', message: 'Queued. Thank you.' });
      } else if (req.method === 'GET' && EVENTS_PATH.test(path)) {
        reply(res, 200, { items: [] });
      } else {
        reply(res, 404, { message: 'not a route of this stand-in' });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        label,
        port,
        hits,
        close: () => {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

// A minimal SMTP sink: accepts every message, keeps only each recipient's domain.
function startSmtpSink(): Promise<SmtpSink> {
  const recipientDomains: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    let inData = false;
    socket.write('220 sink.example.test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write('250 OK queued\r\n');
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol < 0) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') {
          socket.write('250 sink.example.test\r\n');
        } else if (verb === 'RCPT') {
          const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
          recipientDomains.push(address.split('@')[1] ?? '(no domain)');
          socket.write('250 OK\r\n');
        } else if (verb === 'DATA') {
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          inData = true;
        } else if (verb === 'QUIT') {
          socket.end('221 Bye\r\n');
          return;
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        recipientDomains,
        close: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
}

const MESSAGES_TO = (listener: MailgunStandIn): MailgunHit[] =>
  listener.hits.filter((h) => h.method === 'POST' && MESSAGES_PATH.test(h.path));

function describeHits(hits: MailgunHit[]): string {
  if (hits.length === 0) return 'none';
  return hits.map((h) => `${h.method} ${h.path} (user ${h.user})`).join(', ');
}

async function waitUntil(check: () => boolean, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

// The one line per case the CI log is read for.
function observed(label: string, facts: string[]): void {
  console.log(`own-mailgun: ${label}: ${facts.join('; ')}`);
}

describe('Whose Mailgun account a real Ghost sends with', () => {
  let ours: MailgunStandIn | undefined;
  let customers: MailgunStandIn | undefined;
  let smtp: SmtpSink | undefined;

  before(async () => {
    ours = await startMailgunStandIn('ours');
    customers = await startMailgunStandIn("the customer's");
    smtp = await startSmtpSink();
  });

  after(() => {
    const failures: string[] = [];
    for (const ghost of bootedGhosts) {
      try {
        ghost.remove();
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    ours?.close();
    customers?.close();
    smtp?.close();
    if (failures.length > 0) throw new Error(`teardown failed:\n  ${failures.join('\n  ')}`);
  });

  it('the tenant golden renders the three bulk keys this test sets', () => {
    const keys = renderedBulkKeysInGolden();
    for (const key of [
      'bulkEmail__mailgun__baseUrl',
      'bulkEmail__mailgun__domain',
      'bulkEmail__mailgun__apiKey',
    ]) {
      assert.ok(keys.includes(key), `the golden renders ${key}`);
    }
  });

  it(
    'case 1: rendered keys send to ours; the typed account gets nothing',
    { timeout: BOOT_TEST_TIMEOUT_MS },
    async () => {
      const oursL = ours;
      const customersL = customers;
      const smtpL = smtp;
      assert.ok(oursL && customersL && smtpL, 'the stand-ins are up');
      const ghost = await startGhost(smtpL.port, renderedBulkEnv(oursL));
      try {
        const customerBase = `http://host.docker.internal:${customersL.port}`;
        const admin = await ownerWithTypedMailgun(ghost, 'owner-case1@example.test', customerBase);
        await sendTestNewsletter(admin, 'own-mailgun-case-1');
        const arrived = await waitUntil(() => MESSAGES_TO(oursL).length > 0, SEND_WAIT_MS);
        await sleep(SETTLE_MS);
        observed('case 1 (rendered keys point at ours, customer values typed)', [
          `test newsletter answered 204`,
          `ours got ${describeHits(oursL.hits)}`,
          `the customer's got ${describeHits(customersL.hits)}`,
          `smtp sink got ${smtpL.recipientDomains.length} message(s)`,
        ]);
        assert.ok(arrived, `ours never received the newsletter: ${describeHits(oursL.hits)}`);
        assert.equal(MESSAGES_TO(oursL).length, 1, 'ours received exactly one message');
        assert.equal(
          MESSAGES_TO(oursL)[0]?.path,
          `/v3/${OURS.domain}/messages`,
          'the message went to the rendered domain'
        );
        assert.equal(
          MESSAGES_TO(customersL).length,
          0,
          "the customer's Mailgun received no message"
        );
      } finally {
        ghost.remove();
      }
    }
  );

  // Case 2 and case 3 share one Ghost: case 3 asks it for a log-in email.
  let caseTwo: { ghost: MailGhost; admin: AdminSession } | undefined;

  it(
    'case 2: with no bulk keys, the newsletter goes to the typed account',
    { timeout: BOOT_TEST_TIMEOUT_MS },
    async () => {
      const oursL = ours;
      const customersL = customers;
      const smtpL = smtp;
      assert.ok(oursL && customersL && smtpL, 'the stand-ins are up');
      // The stand-ins are shared by the cases, so ours still holds what case 1 sent it.
      const oursBefore = MESSAGES_TO(oursL).length;
      // Nothing bulk-related is passed: the golden's bulkEmail keys are not in this boot.
      const ghost = await startGhost(smtpL.port, {});
      const customerBase = `http://host.docker.internal:${customersL.port}`;
      const admin = await ownerWithTypedMailgun(ghost, 'owner-case2@example.test', customerBase);
      caseTwo = { ghost, admin };
      await sendTestNewsletter(admin, 'own-mailgun-case-2');
      const arrived = await waitUntil(() => MESSAGES_TO(customersL).length > 0, SEND_WAIT_MS);
      await sleep(SETTLE_MS);
      observed('case 2 (no bulk keys, customer values typed)', [
        `test newsletter answered 204`,
        `ours got ${describeHits(oursL.hits)}`,
        `the customer's got ${describeHits(customersL.hits)}`,
        `smtp sink got ${smtpL.recipientDomains.length} message(s)`,
      ]);
      assert.ok(arrived, `the customer's Mailgun never received the newsletter`);
      assert.equal(MESSAGES_TO(customersL).length, 1, "the customer's Mailgun got one message");
      assert.equal(
        MESSAGES_TO(customersL)[0]?.path,
        `/v3/${CUSTOMERS.domain}/messages`,
        'the message went to the typed domain'
      );
      assert.ok(MESSAGES_TO(customersL)[0]?.typedKey, 'the message carried the typed key');
      assert.equal(MESSAGES_TO(oursL).length, oursBefore, 'ours received nothing new');
    }
  );

  it(
    'case 3: in the case 2 Ghost, a log-in email goes by SMTP to neither Mailgun',
    { timeout: BOOT_TEST_TIMEOUT_MS },
    async () => {
      const oursL = ours;
      const customersL = customers;
      const smtpL = smtp;
      assert.ok(oursL && customersL && smtpL, 'the stand-ins are up');
      assert.ok(caseTwo, 'case 2 booted its Ghost');
      const ghost = caseTwo.ghost;
      try {
        const token = await ghost.request('GET', '/members/api/integrity-token/');
        assert.equal(token.status, 200, `integrity token answered ${token.status}: ${token.text}`);
        const smtpBefore = smtpL.recipientDomains.length;
        const oursBefore = MESSAGES_TO(oursL).length;
        const customersBefore = MESSAGES_TO(customersL).length;
        const reader = `reader-${crypto.randomBytes(3).toString('hex')}@example.test`;
        const sent = await ghost.request('POST', '/members/api/send-magic-link/', {
          email: reader,
          emailType: 'signup',
          integrityToken: token.text,
          redirect: `${SITE_URL}/`,
        });
        const arrived = await waitUntil(
          () => smtpL.recipientDomains.length > smtpBefore,
          SEND_WAIT_MS
        );
        await sleep(SETTLE_MS);
        observed('case 3 (same Ghost as case 2, reader sign-up link requested)', [
          `send-magic-link answered ${sent.status}`,
          `smtp sink got ${smtpL.recipientDomains.length - smtpBefore} new message(s), recipient domain(s) ${
            smtpL.recipientDomains.slice(smtpBefore).join(', ') || 'none'
          }`,
          `ours got ${MESSAGES_TO(oursL).length - oursBefore} new message(s)`,
          `the customer's got ${MESSAGES_TO(customersL).length - customersBefore} new message(s)`,
        ]);
        assert.ok(
          arrived,
          `the SMTP sink never received the sign-up link: ${sent.status} ${sent.text}`
        );
        assert.equal(
          smtpL.recipientDomains.slice(smtpBefore).at(-1),
          'example.test',
          'the SMTP sink received the link for the reader'
        );
        assert.equal(MESSAGES_TO(oursL).length, oursBefore, 'ours received no log-in email');
        assert.equal(
          MESSAGES_TO(customersL).length,
          customersBefore,
          "the customer's Mailgun received no log-in email"
        );
      } finally {
        ghost.remove();
      }
    }
  );
});
