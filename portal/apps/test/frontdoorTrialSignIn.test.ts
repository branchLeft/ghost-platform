/**
 * The portal's half of signing in to a trial site: who gets a link, where it goes, and that the
 * demo gate and the site's own SSO adapter both accept what is signed. Example addresses only.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  parseInvitationPublicKey,
  verifyInvitation,
} from '../../../services/demo-gate/src/invitation.js';
import { createFrontDoor, SIGN_IN_LINKS_PER_WINDOW } from '../src/frontdoor/app.js';
import { parseTrialSignIn } from '../src/frontdoor/config.js';
import { handleTrial } from '../src/frontdoor/trialRoute.js';
import {
  handleTrialOpen,
  TRIAL_OPEN_REFUSED,
  type TrialOpenDeps,
} from '../src/frontdoor/trialSignIn.js';
import type { TrialView } from '../src/frontdoor/trialPage.js';

interface Adapter {
  getIdentityFromCredentials(token: string): Promise<{ identity: string } | null>;
}
const { defineBreakGlassSSO } = createRequire(import.meta.url)(
  '../../../adapters/sso/src/break-glass.js'
) as {
  defineBreakGlassSSO: (
    base: new () => object,
    deps: { now: () => number }
  ) => new (config: Record<string, string>) => Adapter;
};

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const PEM = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const ZONE = 'trials.example.invalid';
const OWNER = 'owner@example.invalid';
const OTHER = 'other@example.invalid';
const TIE = createHash('sha256').update('a-browser').digest('hex');
const NOW = new Date('2027-01-05T00:00:00Z');
const NOW_S = NOW.getTime() / 1000;

const trial = (label: string, state = 'LIVE'): TrialView => ({
  label,
  state,
  startsAt: new Date('2027-01-04T00:00:00Z'),
  endsAt: new Date('2027-01-11T00:00:00Z'),
});
const TRIALS = new Map([
  [OWNER, trial('owners-site')],
  [OTHER, trial('others-site')],
]);
const ports = {
  hasOpenRequest: () => Promise.resolve(false),
  ownTrial: (address: string) => Promise.resolve(TRIALS.get(address)),
  // The waiting view is not under test here: no request is waiting.
  ownRequest: () => Promise.resolve(undefined),
  ownQueue: () => Promise.resolve(undefined),
};
const settings = parseTrialSignIn(
  { FRONTDOOR_TRIAL_ZONE: ZONE, FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE: '/key' },
  () => PEM
)!;

const query = (site: string, slot = '3', tie = TIE): URLSearchParams =>
  new URLSearchParams({ site, slot, tie });

function open(
  address: string | undefined,
  asked = query(`owners-site.${ZONE}`),
  over: Partial<TrialOpenDeps> = {}
) {
  return handleTrialOpen(
    { method: 'GET', verifiedAddress: address, query: asked },
    { ports, settings, limit: () => undefined, now: () => NOW, ...over }
  );
}

const tokenIn = (location: string): string => new URL(location).searchParams.get('t') ?? '';

describe('who gets a sign-in link', () => {
  it('sends the owner back to their own site with a link the gate and the adapter accept', async () => {
    const reply = await open(OWNER.toUpperCase());
    expect(reply.status).toBe(303);
    const location = reply.location ?? '';
    expect(location.startsWith(`https://owners-site.${ZONE}/__gate/enter?t=`)).toBe(true);

    const token = tokenIn(location);
    const gate = verifyInvitation(
      parseInvitationPublicKey(PUBLIC),
      token,
      `owners-site.${ZONE}`,
      NOW_S
    );
    expect(gate).toMatchObject({
      ok: true,
      claims: { sub: OWNER, aud: 'demo-3', tie: TIE, iat: NOW_S, exp: NOW_S + 60 },
    });

    const Sso = defineBreakGlassSSO(Object, { now: () => NOW.getTime() });
    const adapter = new Sso({ publicKey: PUBLIC, tenant: 'demo-3', supportIdentity: OWNER });
    expect(await adapter.getIdentityFromCredentials(token)).toMatchObject({ identity: OWNER });
  });

  it('gives no link into another customer’s trial, and says nothing about it', async () => {
    const reply = await open(OTHER);
    expect(reply).toEqual({ status: 403, body: TRIAL_OPEN_REFUSED });
  });

  it('a wrong slot makes a link the owner’s own site refuses', async () => {
    const reply = await open(OWNER, query(`owners-site.${ZONE}`, '4'));
    const Sso = defineBreakGlassSSO(Object, { now: () => NOW.getTime() });
    const adapter = new Sso({ publicKey: PUBLIC, tenant: 'demo-3', supportIdentity: OWNER });
    expect(await adapter.getIdentityFromCredentials(tokenIn(reply.location ?? ''))).toBeNull();
  });

  it('gives no link with no trial, an ended one, or one not yet running', async () => {
    expect((await open('nobody@example.invalid')).status).toBe(403);
    for (const state of ['PROVISIONING', 'EXPIRING', 'PURGED', 'KILLED', 'FROZEN', 'PROMOTED']) {
      const reply = await open(OWNER, query(`owners-site.${ZONE}`), {
        ports: { ...ports, ownTrial: () => Promise.resolve(trial('owners-site', state)) },
      });
      expect(reply.status).toBe(403);
      expect(reply.location).toBeUndefined();
    }
  });

  it('never sends the browser to an address the request named', async () => {
    for (const site of ['evil.example', `owners-site.${ZONE}.evil.example`, '']) {
      expect((await open(OWNER, query(site))).location).toBeUndefined();
    }
  });

  it('refuses a malformed slot or tie, a signed-out caller, a post and a spent allowance', async () => {
    const host = `owners-site.${ZONE}`;
    expect((await open(OWNER, query(host, 'x'))).status).toBe(403);
    expect((await open(OWNER, query(host, '3', 'nope'))).status).toBe(403);
    expect((await open(undefined)).status).toBe(401);
    const posted = await handleTrialOpen(
      { method: 'POST', verifiedAddress: OWNER, query: query(host) },
      { ports, settings, limit: () => undefined }
    );
    expect(posted.status).toBe(405);
    const limited = await open(OWNER, query(host), { limit: () => 42 });
    expect(limited).toEqual({ status: 429, body: '', retryAfterSeconds: 42 });
  });

  it('logs a line with no address and no token', async () => {
    const lines: string[] = [];
    await open(OWNER, query(`owners-site.${ZONE}`), { log: (line) => lines.push(line) });
    expect(lines).toEqual(['frontdoor.trial_sign_in signed']);
  });
});

describe('the settings', () => {
  it('are off with neither, and refuse one without the other or a key of another kind', () => {
    expect(parseTrialSignIn({}, () => PEM)).toBeUndefined();
    expect(() => parseTrialSignIn({ FRONTDOOR_TRIAL_ZONE: ZONE }, () => PEM)).toThrow(
      'FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE'
    );
    expect(() => parseTrialSignIn({ FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE: '/key' }, () => PEM)).toThrow(
      'FRONTDOOR_TRIAL_ZONE'
    );
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
    for (const bad of [rsa, 'not a key']) {
      expect(() =>
        parseTrialSignIn(
          { FRONTDOOR_TRIAL_ZONE: ZONE, FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE: '/key' },
          () => bad
        )
      ).toThrow('Ed25519');
    }
  });
});

describe('the button on the trial page', () => {
  const page = async (state: string, zone?: string) =>
    (
      await handleTrial(
        { method: 'GET', verifiedAddress: OWNER },
        {
          ports: { ...ports, ownTrial: () => Promise.resolve(trial('owners-site', state)) },
          demoZone: ZONE,
          zone,
        }
      )
    ).body;

  it('is a plain link to the running trial’s start route, with no token', async () => {
    expect(await page('LIVE', ZONE)).toContain(
      `<a href="https://owners-site.${ZONE}/__gate/start">Open your site</a>`
    );
  });

  it('is absent for a trial that is not running, or with sign-in off', async () => {
    expect(await page('EXPIRING', ZONE)).not.toContain('Open your site');
    expect(await page('LIVE')).not.toContain('Open your site');
  });
});

describe('GET /trial/open on the front door', () => {
  let server: Server;
  let signedIn: string | undefined = OWNER;
  let handler: ReturnType<typeof createFrontDoor>;

  const get = (): Promise<{ status: number; headers: IncomingHttpHeaders }> =>
    new Promise((resolve, reject) => {
      const path = `/trial/open?${query(`owners-site.${ZONE}`).toString()}`;
      const { port } = server.address() as AddressInfo;
      request({ host: '127.0.0.1', port, path }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      })
        .on('error', reject)
        .end();
    });

  const frontDoor = (trialSignIn: typeof settings | undefined) =>
    createFrontDoor({
      publicOrigin: 'https://portal.example.invalid',
      session: () =>
        Promise.resolve(
          signedIn === undefined ? undefined : { subject: 'subject', address: signedIn }
        ),
      demo: ports as never,
      demoZone: ZONE,
      acceptsAccount: () => false,
      limits: {} as never,
      choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
      logo: {} as never,
      allowPlaceholderCopy: true,
      trialSignIn,
    });

  beforeAll(async () => {
    server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

  it('redirects to the site with no referrer and no caching, up to the allowance', async () => {
    handler = frontDoor(settings);
    const first = await get();
    expect(first.status).toBe(303);
    expect(first.headers.location).toContain(`https://owners-site.${ZONE}/__gate/enter?t=`);
    expect(first.headers['referrer-policy']).toBe('no-referrer');
    expect(first.headers['cache-control']).toBe('no-store');
    for (let i = 1; i < SIGN_IN_LINKS_PER_WINDOW; i += 1) await get();
    const over = await get();
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
  });

  it('is a 401 signed out and a 404 with sign-in off', async () => {
    handler = frontDoor(settings);
    signedIn = undefined;
    expect((await get()).status).toBe(401);
    signedIn = OWNER;
    handler = frontDoor(undefined);
    expect((await get()).status).toBe(404);
  });
});
