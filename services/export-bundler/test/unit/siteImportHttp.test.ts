import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminToken, ghostSiteHttp } from '../../src/siteImportHttp.js';

const KEY_ID = 'key-id-example';
const SECRET = 'ab'.repeat(16);
const SITE = 'https://tenant.example.test';

/** A stand-in for Ghost's admin API: it checks each token against its own clock. */
interface Stand {
  server: Server;
  port: number;
  clock: { now: number };
  answers: { path: string; status: number }[];
  /** The status to answer every import with. */
  answer: number;
}

function verifies(authorization: string | undefined, now: number): { ok: boolean; reason: string } {
  if (!authorization?.startsWith('Ghost ')) return { ok: false, reason: 'no token' };
  const parts = authorization.slice('Ghost '.length).split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [h, p, s] = parts as [string, string, string];
  const expect = crypto
    .createHmac('sha256', Buffer.from(SECRET, 'hex'))
    .update(`${h}.${p}`)
    .digest('base64url');
  if (expect !== s) return { ok: false, reason: 'bad signature' };
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as {
    exp: number;
    aud: string;
  };
  if (now >= claims.exp) return { ok: false, reason: 'expired' };
  return { ok: true, reason: 'fine' };
}

async function startStand(): Promise<Stand> {
  const stand: Stand = {
    server: createServer(),
    port: 0,
    clock: { now: 1_800_000_000 },
    answers: [],
    answer: 202,
  };
  stand.server.on('request', (req, res) => {
    const verdict = verifies(req.headers.authorization, stand.clock.now);
    req.resume();
    req.on('end', () => {
      const status = verdict.ok ? stand.answer : 401;
      stand.answers.push({ path: req.url ?? '', status });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => stand.server.listen(0, '127.0.0.1', () => resolve()));
  stand.port = (stand.server.address() as AddressInfo).port;
  return stand;
}

describe('ghostSiteHttp', () => {
  let stand: Stand;

  beforeEach(async () => {
    stand = await startStand();
  });

  afterEach(() => {
    stand.server.close();
  });

  it('signs a fresh token for every request, so a run longer than five minutes is not refused', async () => {
    let signed = 0;
    const http = ghostSiteHttp({
      siteUrl: SITE,
      port: stand.port,
      sign: () => {
        signed += 1;
        return adminToken(KEY_ID, SECRET, stand.clock.now);
      },
    });
    await http.importContent(Buffer.from('{}'));
    // The clock moves past the five-minute life of the first token before the second request.
    stand.clock.now += 310;
    await http.importMembersCsv(Buffer.from('email\na@example.test\n'));
    expect(signed).toBe(2);
    expect(stand.answers.map((a) => a.status)).toEqual([202, 202]);
  });

  it('is refused once a token outlives its life, which is why every request is signed', async () => {
    const once = adminToken(KEY_ID, SECRET, stand.clock.now);
    const http = ghostSiteHttp({ siteUrl: SITE, port: stand.port, sign: () => once });
    await http.importContent(Buffer.from('{}'));
    stand.clock.now += 310;
    await expect(http.importMembersCsv(Buffer.from('email\n'))).rejects.toThrow(
      'ghost answered 401'
    );
  });

  it('accepts 202 for an import Ghost runs in the background, for members as for content', async () => {
    stand.answer = 202;
    const http = ghostSiteHttp({
      siteUrl: SITE,
      port: stand.port,
      sign: () => adminToken(KEY_ID, SECRET, stand.clock.now),
    });
    await expect(http.importContent(Buffer.from('{}'))).resolves.toBeUndefined();
    await expect(http.importMembersCsv(Buffer.from('email\n'))).resolves.toBeUndefined();
  });

  it('still refuses an answer that is not an acceptance, naming the status only', async () => {
    stand.answer = 500;
    const http = ghostSiteHttp({
      siteUrl: SITE,
      port: stand.port,
      sign: () => adminToken(KEY_ID, SECRET, stand.clock.now),
    });
    await expect(http.importMembersCsv(Buffer.from('email\n'))).rejects.toThrow(
      'ghost answered 500'
    );
  });
});

describe('adminToken', () => {
  it('lives five minutes unless told otherwise', () => {
    const token = adminToken(KEY_ID, SECRET, 1000);
    const claims = JSON.parse(
      Buffer.from(token.slice('Ghost '.length).split('.')[1]!, 'base64url').toString('utf8')
    ) as { iat: number; exp: number };
    expect(claims).toEqual({ iat: 1000, exp: 1300, aud: '/admin/' });
  });

  it('takes a shorter life when asked', () => {
    const token = adminToken(KEY_ID, SECRET, 1000, 10);
    const claims = JSON.parse(
      Buffer.from(token.slice('Ghost '.length).split('.')[1]!, 'base64url').toString('utf8')
    ) as { exp: number };
    expect(claims.exp).toBe(1010);
    expect(verifies(token, 1010).ok).toBe(false);
    expect(verifies(token, 1009).ok).toBe(true);
  });
});
