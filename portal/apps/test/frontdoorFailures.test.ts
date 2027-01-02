import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createFrontDoor, type FrontDoorOptions } from '../src/frontdoor/app.js';
import { refusalPage } from '../src/frontdoor/refusalPage.js';

const SIGNED_IN = { subject: 'subject-prospect', address: 'prospect@example.test' };
/** A marker only, standing for whatever a failure's message might carry. */
const DETAIL = 'FAILURE-DETAIL-NOT-FOR-THE-VISITOR';

class StorageDown extends Error {
  constructor() {
    super(`could not write: ${DETAIL}`);
    this.name = 'StorageDown';
  }
}

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
}

interface Rig {
  readonly lines: string[];
  signup(): Promise<Reply>;
}

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** A front door on a real server whose sign-up write and session read are the ones given. */
async function start(overrides: {
  readonly signUp?: FrontDoorOptions['demo']['signUp'];
  readonly session?: FrontDoorOptions['session'];
  /** `null` builds the front door with no error line at all. */
  readonly onError?: ((line: string) => void) | null;
}): Promise<Rig> {
  const lines: string[] = [];
  let handler: ReturnType<typeof createFrontDoor> | undefined;
  const server = createServer((req, res) => void handler?.(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${String(port)}`;
  const record = (line: string): void => void lines.push(line);
  handler = createFrontDoor({
    publicOrigin: origin,
    demoZone: 'demo.example.test',
    allowPlaceholderCopy: true,
    alphaOwnerSubject: SIGNED_IN.subject,
    session: overrides.session ?? (() => Promise.resolve(SIGNED_IN)),
    demo: {
      submit: () => Promise.resolve({ demoId: 'demo-id' }),
      ownRequest: () => Promise.resolve(undefined),
      ownQueue: () => Promise.resolve(undefined),
      hasOpenRequest: () => Promise.resolve(false),
      ownTrial: () => Promise.resolve(undefined),
      requestEnd: () => Promise.resolve({ demoId: 'demo-id' }),
      signUp: overrides.signUp ?? (() => Promise.resolve('created')),
      requestAccount: () => Promise.resolve(),
    },
    acceptsAccount: () => true,
    choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    limits: { account: () => 'skip', signup: () => ({ giveBack: () => undefined }) },
    ...(overrides.onError === null ? {} : { onError: overrides.onError ?? record }),
  });
  return {
    lines,
    signup: () =>
      new Promise<Reply>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/signup',
            headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => (body += chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body, headers: res.headers })
            );
          }
        );
        req.on('error', reject);
        req.end('name=nice-name');
      }),
  };
}

describe('a sign-up whose write fails for a reason that is not the fault of the visitor', () => {
  it('answers 500 with its fixed page, and logs the step and the error name alone', async () => {
    const rig = await start({ signUp: () => Promise.reject(new StorageDown()) });
    const reply = await rig.signup();
    expect(reply.status).toBe(500);
    expect(reply.body).toBe(refusalPage('FAILED'));
    expect(rig.lines).toEqual(['frontdoor.route StorageDown']);
    expect(rig.lines.join('\n')).not.toContain(DETAIL);
  });

  it('carries the same security headers as every other answer', async () => {
    const rig = await start({ signUp: () => Promise.reject(new StorageDown()) });
    const { headers } = await rig.signup();
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('same-origin');
    expect(headers['content-security-policy']).toContain("default-src 'none'");
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it('logs a thrown value that is not an Error under the name Error, never the value', async () => {
    const rig = await start({ signUp: () => Promise.reject(DETAIL) });
    expect((await rig.signup()).status).toBe(500);
    expect(rig.lines).toEqual(['frontdoor.route Error']);
  });

  it('answers the same when the error line itself throws, and when there is none', async () => {
    const throwing = await start({
      signUp: () => Promise.reject(new StorageDown()),
      onError: () => {
        throw new Error('the log is closed');
      },
    });
    const first = await throwing.signup();
    expect([first.status, first.body]).toEqual([500, refusalPage('FAILED')]);
    await close?.();

    const silent = await start({ signUp: () => Promise.reject(new StorageDown()), onError: null });
    const second = await silent.signup();
    expect([second.status, second.body]).toEqual([500, refusalPage('FAILED')]);
  });
});

describe('a session that cannot be read', () => {
  it('answers 503, logs the step and the error name alone, and never reaches the sign-up write', async () => {
    let writes = 0;
    const rig = await start({
      session: () => Promise.reject(new StorageDown()),
      signUp: () => {
        writes += 1;
        return Promise.resolve('created');
      },
    });
    const reply = await rig.signup();
    expect([reply.status, reply.body]).toEqual([503, refusalPage('UNAVAILABLE')]);
    expect(rig.lines).toEqual(['frontdoor.session StorageDown']);
    expect(writes).toBe(0);
  });

  it('answers 503 all the same when the error line itself throws', async () => {
    const rig = await start({
      session: () => Promise.reject(new StorageDown()),
      onError: () => {
        throw new Error('the log is closed');
      },
    });
    expect((await rig.signup()).status).toBe(503);
  });
});
