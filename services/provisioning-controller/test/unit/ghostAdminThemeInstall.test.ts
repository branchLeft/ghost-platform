import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BespokeThemeRefusedError } from '../../src/bespokeThemeGuard.js';
import { installBespokeTheme } from '../../src/bespokeThemeInstall.js';
import {
  adminToken,
  GhostAdminThemeInstall,
  ThemeInstallError,
  type SiteAdminEndpoint,
} from '../../src/ghostAdminThemeInstall.js';

const KEY_ID = 'a1b2c3d4e5f60718';
const SECRET_HEX = '00112233445566778899aabbccddeeff';
const ADMIN_KEY = `${KEY_ID}:${SECRET_HEX}`;
const THEME = { themeId: 'example-theme', ownerTenantId: 'tenant-a' };
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7]);
const NOW = 1_800_000_000;

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: Buffer;
}

/** A fake Ghost Admin API on loopback. It records every request and answers from `answer`. */
interface Fake {
  origin: URL;
  seen: Seen[];
  answer: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;
  close: () => Promise<void>;
}

async function startFake(): Promise<Fake> {
  const seen: Seen[] = [];
  const fake: Fake = {
    origin: new URL('http://127.0.0.1:0'),
    seen,
    answer: (_req, res) => {
      res.writeHead(500).end();
    },
    close: async () => undefined,
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        body,
      });
      fake.answer(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  fake.origin = new URL(`http://127.0.0.1:${port}`);
  fake.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return fake;
}

function decodeJwt(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  valid: boolean;
} {
  const [h, p, s] = token.split('.') as [string, string, string];
  const expected = createHmac('sha256', Buffer.from(SECRET_HEX, 'hex'))
    .update(`${h}.${p}`)
    .digest('base64url');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>,
    valid: s === expected,
  };
}

describe('Ghost Admin theme install', () => {
  let fake: Fake;
  let site: SiteAdminEndpoint;
  let adapter: GhostAdminThemeInstall;

  beforeEach(async () => {
    fake = await startFake();
    site = { origin: fake.origin, adminKey: ADMIN_KEY };
    adapter = new GhostAdminThemeInstall({
      resolve: (tenant) => (tenant === 'tenant-a' ? site : undefined),
      nowSeconds: () => NOW,
    });
  });

  afterEach(async () => {
    await fake.close();
  });

  it('uploads the zip then activates the theme by its name, with a signed token', async () => {
    fake.answer = (req, res) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ themes: [{ name: THEME.themeId }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ themes: [{ name: THEME.themeId, active: true }] }));
    };

    await adapter.uploadTheme('tenant-a', THEME.themeId, ZIP);

    expect(fake.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST /ghost/api/admin/themes/upload/',
      `PUT /ghost/api/admin/themes/${THEME.themeId}/activate/`,
    ]);
    const upload = fake.seen[0];
    expect(upload?.body.includes(Buffer.from(ZIP))).toBe(true);
    expect(upload?.body.toString()).toContain(`${THEME.themeId}.zip`);

    const auth = upload?.auth ?? '';
    expect(auth.startsWith('Ghost ')).toBe(true);
    const jwt = decodeJwt(auth.slice('Ghost '.length));
    expect(jwt.valid).toBe(true);
    expect(jwt.header).toEqual({ alg: 'HS256', typ: 'JWT', kid: KEY_ID });
    expect(jwt.payload).toEqual({ iat: NOW, exp: NOW + 300, aud: '/admin/' });
    expect(fake.seen[1]?.auth).toBe(upload?.auth);
  });

  it('refuses a tenant with no site before any request', async () => {
    await expect(adapter.uploadTheme('tenant-b', THEME.themeId, ZIP)).rejects.toMatchObject({
      failure: 'no-site',
    });
    expect(fake.seen).toEqual([]);
  });

  it('does not activate when the upload is refused', async () => {
    fake.answer = (_req, res) => {
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end('{"errors":[{"message":"secret detail"}]}');
    };
    const failure = await adapter
      .uploadTheme('tenant-a', THEME.themeId, ZIP)
      .catch((e: unknown) => e);
    expect(failure).toMatchObject({ failure: 'upload-refused', status: 422 });
    expect(String(failure)).not.toContain('secret detail');
    expect(fake.seen.map((s) => s.method)).toEqual(['POST']);
  });

  it('does not activate when the site names the theme differently', async () => {
    fake.answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ themes: [{ name: 'some-other-theme' }] }));
    };
    await expect(adapter.uploadTheme('tenant-a', THEME.themeId, ZIP)).rejects.toMatchObject({
      failure: 'name-mismatch',
    });
    expect(fake.seen.map((s) => s.method)).toEqual(['POST']);
  });

  it('fails when the upload answer is not the expected shape', async () => {
    fake.answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"nope":true}');
    };
    await expect(adapter.uploadTheme('tenant-a', THEME.themeId, ZIP)).rejects.toMatchObject({
      failure: 'upload-unexpected-answer',
    });
  });

  it('reports a failed activation with the status', async () => {
    fake.answer = (req, res) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ themes: [{ name: THEME.themeId }] }));
        return;
      }
      res.writeHead(403).end();
    };
    await expect(adapter.uploadTheme('tenant-a', THEME.themeId, ZIP)).rejects.toMatchObject({
      failure: 'activate-refused',
      status: 403,
    });
  });

  it('refuses a redirect instead of following it with the credential', async () => {
    fake.answer = (_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' }).end();
    };
    await expect(adapter.uploadTheme('tenant-a', THEME.themeId, ZIP)).rejects.toBeInstanceOf(
      ThemeInstallError
    );
    expect(fake.seen.length).toBe(1);
  });

  it('refuses a non-loopback plain http origin before any request', async () => {
    const insecure = new GhostAdminThemeInstall({
      resolve: () => ({ origin: new URL('http://example.com'), adminKey: ADMIN_KEY }),
      nowSeconds: () => NOW,
    });
    await expect(insecure.uploadTheme('tenant-a', THEME.themeId, ZIP)).rejects.toMatchObject({
      failure: 'bad-origin',
    });
    expect(fake.seen).toEqual([]);
  });

  it('refuses a malformed admin key without echoing it', () => {
    expect(() => adminToken('not-a-key', NOW)).toThrow(ThemeInstallError);
    try {
      adminToken('not-a-key', NOW);
    } catch (err) {
      expect(String(err)).not.toContain('not-a-key');
    }
  });

  it('refuses install to a non-owner site end to end, before any request reaches the site', async () => {
    const port = new GhostAdminThemeInstall({
      resolve: () => site,
      nowSeconds: () => NOW,
    });
    await expect(installBespokeTheme(THEME, 'tenant-b', ZIP, port)).rejects.toBeInstanceOf(
      BespokeThemeRefusedError
    );
    expect(fake.seen).toEqual([]);
  });

  it('installs through the port to the owning site', async () => {
    fake.answer = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ themes: [{ name: THEME.themeId }] }));
      void req;
    };
    await installBespokeTheme(THEME, 'tenant-a', ZIP, adapter);
    expect(fake.seen.map((s) => s.method)).toEqual(['POST', 'PUT']);
  });
});
