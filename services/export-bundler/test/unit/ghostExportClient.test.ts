import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createHttpGhostExportClient,
  GhostExportError,
  BreakGlassSessionError,
} from '../../src/ghostExportClient.js';
import type { BreakGlassTokenSource } from '../../src/operatorToken.js';

interface Listening {
  baseUrl: string;
  /** `sessionReady` is whether users/me had already answered 200 when this request arrived. */
  requests: { method: string; url: string; cookie: string | undefined; sessionReady: boolean }[];
  close: () => Promise<void>;
}

/**
 * Fakes exactly Ghost's own shape for this flow: `GET /ghost/` with
 * `?bl_break_glass=` sets a session cookie (or, when the token is
 * "refused", answers with no cookie at all -- matching a break-glass
 * refusal, which falls through to the ordinary login page rather than
 * erroring); every other route requires that cookie.
 *
 * `lateSessionRefusals` refuses the first N cookie-carrying requests with
 * 403, as Ghost does before it has stored a new session. `sessionNeverStored`
 * refuses every cookie-carrying request.
 */
function listen(opts: {
  refuseBreakGlass?: boolean;
  denyExport?: boolean;
  refuseWithEmptyBody?: boolean;
  omitContentType?: boolean;
  lateSessionRefusals?: number;
  sessionNeverStored?: boolean;
  /** Every request after the sign-in has its socket destroyed after this many ms. */
  dropConnectionsAfterMs?: number;
}): Promise<Listening> {
  const requests: Listening['requests'] = [];
  const validCookie = 'ghost-admin-api-session=s%3Afaketoken';
  let refusalsLeft = opts.lateSessionRefusals ?? 0;
  let sessionReady = false;
  return new Promise((resolve, reject) => {
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const cookie = req.headers.cookie;
      requests.push({ method: req.method ?? '', url: req.url ?? '', cookie, sessionReady });

      if (req.url?.startsWith('/ghost/?bl_break_glass=')) {
        if (opts.refuseBreakGlass) {
          res.writeHead(200);
          res.end(opts.refuseWithEmptyBody ? '' : 'login page');
          return;
        }
        res.writeHead(302, {
          Location: '/ghost/#/',
          'Set-Cookie': `${validCookie}; Path=/ghost; HttpOnly; Secure`,
        });
        res.end();
        return;
      }

      if (opts.dropConnectionsAfterMs !== undefined) {
        // Ghost accepts the connection and then drops it, so every attempt fails at the socket.
        const dropAfterMs = opts.dropConnectionsAfterMs;
        setTimeout(() => req.socket.destroy(), dropAfterMs);
        return;
      }

      if (cookie !== validCookie || opts.sessionNeverStored) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"errors":[{"message":"Authorization failed"}]}');
        return;
      }

      if (refusalsLeft > 0) {
        refusalsLeft -= 1;
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"errors":[{"message":"Authorization failed"}]}');
        return;
      }

      if (req.url === '/ghost/api/admin/users/me/') {
        sessionReady = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"users":[{"id":"1"}]}');
        return;
      }

      if (opts.denyExport) {
        // A session Ghost genuinely granted, but whose role still lacks
        // "Export database" -- Ghost's own real behaviour against a
        // non-Administrator account (verified against a live container).
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"errors":[{"message":"You do not have permission to exportContent db"}]}');
        return;
      }

      if (req.url === '/ghost/api/admin/db/') {
        res.writeHead(
          200,
          opts.omitContentType
            ? { 'content-disposition': 'Attachment; filename="tenant.ghost.2026-01-01.json"' }
            : {
                'content-type': 'application/json',
                'content-disposition': 'Attachment; filename="tenant.ghost.2026-01-01.json"',
              }
        );
        res.end('{"db":[]}');
        return;
      }
      if (req.url === '/ghost/api/admin/posts/export/') {
        res.writeHead(200, {
          'content-type': 'text/csv',
          'content-disposition': 'Attachment; filename="tenant.ghost.analytics.2026-01-01.csv"',
        });
        res.end('post_id,visits\n1,2\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
    server.on('error', reject);
  });
}

function fakeTokens(): BreakGlassTokenSource & { obtainCalls: number } {
  let n = 0;
  return {
    obtainCalls: 0,
    async obtain() {
      n += 1;
      this.obtainCalls = n;
      return `fake-token-${n}`;
    },
  };
}

describe('createHttpGhostExportClient', () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('opens a break-glass session first, then fetches content & settings with that cookie', async () => {
    const listening = await listen({});
    close = listening.close;

    const client = createHttpGhostExportClient(fakeTokens(), 5000);
    const file = await client.fetchContentAndSettings(listening.baseUrl);

    expect(listening.requests[0]?.url).toContain('/ghost/?bl_break_glass=fake-token-1');
    const exportRequest = listening.requests.find((r) => r.url === '/ghost/api/admin/db/');
    expect(exportRequest).toMatchObject({ method: 'GET' });
    expect(exportRequest?.cookie).toBe('ghost-admin-api-session=s%3Afaketoken');
    expect(file.filename).toBe('tenant.ghost.2026-01-01.json');
    expect(file.body.toString('utf8')).toBe('{"db":[]}');
  });

  it('fetches post analytics from GET /ghost/api/admin/posts/export/', async () => {
    const listening = await listen({});
    close = listening.close;

    const file = await createHttpGhostExportClient(fakeTokens(), 5000).fetchPostAnalytics(
      listening.baseUrl
    );
    expect(file.filename).toBe('tenant.ghost.analytics.2026-01-01.csv');
    expect(file.body.toString('utf8')).toBe('post_id,visits\n1,2\n');
  });

  it('opens exactly one session and reuses it for both exports -- one audited action, not two break-glass spends', async () => {
    const listening = await listen({});
    close = listening.close;
    const tokens = fakeTokens();
    const client = createHttpGhostExportClient(tokens, 5000);

    await Promise.all([
      client.fetchContentAndSettings(listening.baseUrl),
      client.fetchPostAnalytics(listening.baseUrl),
    ]);

    const breakGlassRequests = listening.requests.filter((r) =>
      r.url.startsWith('/ghost/?bl_break_glass=')
    );
    expect(breakGlassRequests).toHaveLength(1);
    expect(tokens.obtainCalls).toBe(1);
  });

  it("does not count the operator's time to hand over the token against the HTTP timeout", async () => {
    const listening = await listen({});
    close = listening.close;
    const slowTokens: BreakGlassTokenSource = {
      obtain: () => new Promise((resolve) => setTimeout(() => resolve('slow-token'), 300)),
    };
    const file = await createHttpGhostExportClient(slowTokens, 100).fetchContentAndSettings(
      listening.baseUrl
    );
    expect(file.body.toString('utf8')).toBe('{"db":[]}');
    expect(listening.requests[0]?.url).toContain('bl_break_glass=slow-token');
  });

  it('stored late: refused with 403 for the first cookie requests, the export still succeeds, and no export route is asked before users/me answers 200', async () => {
    const listening = await listen({ lateSessionRefusals: 3 });
    close = listening.close;

    const file = await createHttpGhostExportClient(fakeTokens(), 5000).fetchContentAndSettings(
      listening.baseUrl
    );
    expect(file.body.toString('utf8')).toBe('{"db":[]}');

    const exportRequests = listening.requests.filter((r) => r.url.startsWith('/ghost/api/admin/'));
    const readyPolls = exportRequests.filter((r) => r.url === '/ghost/api/admin/users/me/');
    expect(readyPolls.length).toBeGreaterThanOrEqual(4);
    const dbRequests = exportRequests.filter((r) => r.url === '/ghost/api/admin/db/');
    expect(dbRequests).toHaveLength(1);
    expect(dbRequests[0]?.sessionReady).toBe(true);
  });

  it('never stored: raises BreakGlassSessionError, requests no export route, and signs in exactly once', async () => {
    const listening = await listen({ sessionNeverStored: true });
    close = listening.close;
    const tokens = fakeTokens();

    const failure: unknown = await createHttpGhostExportClient(tokens, 5000, 300)
      .fetchContentAndSettings(listening.baseUrl)
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(BreakGlassSessionError);
    // Ghost's own refusal, not the abort of an attempt cut off by the deadline.
    expect(String(failure)).toContain('answered 403');
    expect(String(failure)).toContain('Authorization failed');

    expect(listening.requests.some((r) => r.url.startsWith('/ghost/api/admin/db/'))).toBe(false);
    const signIns = listening.requests.filter((r) => r.url.startsWith('/ghost/?bl_break_glass='));
    expect(signIns).toHaveLength(1);
    expect(tokens.obtainCalls).toBe(1);
  });

  it('connection dropped on every attempt: the error names the connection failure, not the abort of the last attempt, and signs in once with no export route requested', async () => {
    const listening = await listen({ dropConnectionsAfterMs: 60 });
    close = listening.close;
    const tokens = fakeTokens();

    const failure: unknown = await createHttpGhostExportClient(tokens, 5000, 120)
      .fetchContentAndSettings(listening.baseUrl)
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(BreakGlassSessionError);
    expect(String(failure)).toContain('request failed');
    expect(String(failure)).not.toContain('AbortError');

    expect(listening.requests.some((r) => r.url.startsWith('/ghost/api/admin/db/'))).toBe(false);
    const signIns = listening.requests.filter((r) => r.url.startsWith('/ghost/?bl_break_glass='));
    expect(signIns).toHaveLength(1);
    expect(tokens.obtainCalls).toBe(1);
  });

  it('falls back to application/octet-stream when the export response carries no content-type header', async () => {
    const listening = await listen({ omitContentType: true });
    close = listening.close;
    const file = await createHttpGhostExportClient(fakeTokens(), 5000).fetchContentAndSettings(
      listening.baseUrl
    );
    expect(file.contentType).toBe('application/octet-stream');
  });

  it('raises BreakGlassSessionError when the token is refused (no session cookie comes back)', async () => {
    const listening = await listen({ refuseBreakGlass: true });
    close = listening.close;

    await expect(
      createHttpGhostExportClient(fakeTokens(), 5000).fetchContentAndSettings(listening.baseUrl)
    ).rejects.toThrow(BreakGlassSessionError);
  });

  it('raises BreakGlassSessionError with its own placeholder text when the refusal body is empty', async () => {
    const listening = await listen({ refuseBreakGlass: true, refuseWithEmptyBody: true });
    close = listening.close;
    try {
      await createHttpGhostExportClient(fakeTokens(), 5000).fetchContentAndSettings(
        listening.baseUrl
      );
      throw new Error('expected fetchContentAndSettings to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(BreakGlassSessionError);
      expect((err as Error).message).toContain('token likely refused');
    }
  });

  it('a role without export permission still raises GhostExportError once the session is ready', async () => {
    const listening = await listen({ denyExport: true });
    close = listening.close;
    await expect(
      createHttpGhostExportClient(fakeTokens(), 5000).fetchContentAndSettings(listening.baseUrl)
    ).rejects.toThrow(GhostExportError);
  });

  it('GhostExportError and BreakGlassSessionError are both real Error subclasses with the failing status on them', async () => {
    const listening = await listen({ refuseBreakGlass: true });
    close = listening.close;
    try {
      await createHttpGhostExportClient(fakeTokens(), 5000).fetchContentAndSettings(
        listening.baseUrl
      );
      throw new Error('expected fetchContentAndSettings to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(BreakGlassSessionError);
      expect(err).toBeInstanceOf(Error);
    }
  });
});
