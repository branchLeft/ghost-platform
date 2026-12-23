/**
 * A reader's emailed log-in link, against a real Ghost from the built image,
 * on a site behind the passphrase gate. The link must log the reader in
 * whether or not the browser has already passed the passphrase page, and the
 * passphrase page must leave the link unused.
 *
 * The harness allows three log-ins a minute from one source, and this file makes
 * exactly three: one more would be refused with 429.
 *
 * What is real: Ghost, its members API and session cookie, its mail transport
 * (to an SMTP sink), and the gate's own request handler. What stands in for
 * Caddy is `startEdge` (see support.ts). The mail collector is not in the path.
 *
 *   IMAGE=ghost-platform:ci pnpm run test:image
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HOST,
  PASSPHRASE,
  startArrivalHarness,
  type ArrivalHarness,
} from '../helpers/arrivalHarness.js';
import { Browser, findMemberLink, Ghost, SmtpSink, sleep, startEdge } from './support.js';

const OWNER = 'owner@example.test';
const READER = 'reader@example.test';
const ORIGIN = `https://${HOST}`;
const BOOT_MS = 90_000;
const GATE_COOKIE = '__Host-bl_demo_gate';
const MEMBER_COOKIE = 'ghost-members-ssr';

let ghost: Ghost;
let sink: SmtpSink;
let gate: ArrivalHarness;
let edge: { port: number; close(): Promise<void> };
let scratch: string;

/** The path and query of a link, exactly as the reader's browser would request it. */
const pathOf = (link: string): string => {
  const url = new URL(link);
  return `${url.pathname}${url.search}`;
};

/** The return address the passphrase page carries in its hidden field, unescaped as a browser reads it. */
const returnPathIn = (html: string): string =>
  (/name="r" value="([^"]*)"/.exec(html)?.[1] ?? '<no return field>').replace(/&amp;/g, '&');

/** Ghost's own answer to who is signed in, or null for nobody. Only for a browser past the gate. */
async function memberOf(browser: Browser): Promise<string | null> {
  const reply = await browser.request('GET', '/members/api/member/');
  const member = JSON.parse(reply.text || 'null') as { email?: string } | null;
  return member?.email ?? null;
}

/** Asks Ghost to mail a link, and returns the link from the message the sink received. */
async function sendLink(emailType: 'signup' | 'signin'): Promise<string> {
  const before = sink.messages.length;
  // Ghost sends no link without a token it gave out itself, as its own sign-in form asks for one.
  const token = await ghost.direct('GET', '/members/api/integrity-token');
  expect(token.status).toBe(200);
  const sent = await ghost.direct('POST', '/members/api/send-magic-link/', {
    email: READER,
    emailType,
    name: 'Reader',
    integrityToken: token.text,
  });
  expect(sent.status).toBeLessThan(300);
  for (let waited = 0; waited < 10_000; waited += 250) {
    for (const message of sink.messages.slice(before)) {
      if (!message.to.includes(READER)) continue;
      const link = findMemberLink(message.data, ORIGIN);
      if (link !== null) return link;
    }
    await sleep(250);
  }
  throw new Error('no member link reached the mail sink');
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'reader-link-'));
  sink = await SmtpSink.start();
  ghost = await Ghost.start(
    {
      url: ORIGIN,
      database__client: 'sqlite3',
      database__connection__filename: '/var/lib/ghost/content/data/ghost.db',
      privacy__useUpdateCheck: 'false',
      mail__transport: 'SMTP',
      mail__from: 'noreply@example.test',
      mail__options__host: 'host.docker.internal',
      mail__options__port: String(sink.port),
      mail__options__secure: 'false',
      mail__options__ignoreTLS: 'true',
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
    },
    HOST,
    BOOT_MS
  );
  const setup = await ghost.direct('POST', '/ghost/api/admin/authentication/setup/', {
    setup: [
      {
        name: 'OWNER_NAME',
        email: OWNER,
        password: `${Math.random().toString(36).slice(2)}-${Date.now()}-unkept`,
        blogTitle: 'SITE_TITLE',
      },
    ],
  });
  expect(setup.status).toBe(201);

  gate = await startArrivalHarness({}, false, Date.now());
  edge = await startEdge({
    gatePort: gate.port,
    ghostPort: ghost.port,
    logPath: join(scratch, 'edge-access.log'),
  });
}, BOOT_MS + 180_000);

afterAll(async () => {
  await Promise.allSettled([edge?.close(), gate?.stop()]);
  await sink?.stop();
  ghost?.remove();
  rmSync(scratch, { recursive: true, force: true });
});

describe('a reader arrives from the emailed log-in link on a passphrase site', () => {
  it('logs the reader in when the gate cookie is already there', async () => {
    const link = await sendLink('signup');
    const reader = new Browser(edge.port, HOST);
    const passed = await reader.request('POST', '/__gate/login', {
      passphrase: PASSPHRASE,
      r: '/',
    });
    expect(passed.status).toBe(303);
    expect(reader.cookieNames).toContain(GATE_COOKIE);

    const followed = await reader.request('GET', pathOf(link));
    expect(followed.status).toBeLessThan(400);
    expect(reader.cookieNames).toContain(MEMBER_COOKIE);
    expect(await memberOf(reader)).toBe(READER);
  });

  it('meets the passphrase page with the whole link, and after the right passphrase the same link logs the reader in', async () => {
    const link = await sendLink('signin');
    const path = pathOf(link);
    // A mail scanner opens the link first, with no cookie: it must not use the link up.
    const scanned = await new Browser(edge.port, HOST).request('GET', path);
    expect(scanned.status).toBe(401);
    const reader = new Browser(edge.port, HOST);

    const page = await reader.request('GET', path);
    expect(page.status).toBe(401);
    expect(page.text).toContain('name="passphrase"');
    expect(returnPathIn(page.text)).toBe(path);
    expect(reader.cookieNames).toEqual([]);

    const wrong = await reader.request('POST', '/__gate/login', {
      passphrase: 'not-the-passphrase',
      r: path,
    });
    expect(wrong.status).toBe(401);
    expect(reader.cookieNames).toEqual([]);
    expect(returnPathIn(wrong.text)).toBe(path);
    // The gate is still shut, so Ghost is not even asked who is logged in.
    const shut = await reader.request('GET', '/members/api/member/');
    expect(shut.status).toBe(401);
    expect(shut.text).toContain('name="passphrase"');

    const right = await reader.request('POST', '/__gate/login', {
      passphrase: PASSPHRASE,
      r: returnPathIn(wrong.text),
    });
    expect(right.status).toBe(303);
    expect(right.headers.location).toBe(path);
    expect(reader.cookieNames).toContain(GATE_COOKIE);

    const followed = await reader.request('GET', right.headers.location ?? '/');
    expect(followed.status).toBeLessThan(400);
    expect(reader.cookieNames).toContain(MEMBER_COOKIE);
    expect(await memberOf(reader)).toBe(READER);
  });
});
