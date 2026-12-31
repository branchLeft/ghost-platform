import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFrontDoor,
  type FrontDoorOptions,
  type FrontDoorSession,
} from '../src/frontdoor/app.js';
import { parseAllowPlaceholderCopy } from '../src/frontdoor/config.js';
import words from './fixtures/approvedPageWords.json' with { type: 'json' };
import { unfilledSlots } from '../src/frontdoor/placeholderGuard.js';
import {
  FORM_PATHS,
  LOGO_COPY,
  ROUTE_COPY,
  unfilledInCopy,
  type FormPath,
} from '../src/frontdoor/copyRegistry.js';
import { handleSignup } from '../src/frontdoor/signupRoute.js';
import { createRequestLimits } from '../src/frontdoor/requestLimit.js';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';
import {
  InvalidSignupError,
  InvalidSiteWordsError,
  InvalidTenantNameError,
  SignupAlreadyOpenError,
  SignupCapacityError,
  SignupErasureOwedError,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
} from 'ghost-platform-portal-data/prospect';

// Every front-door page a visitor can reach, walked signed in and signed out.
const PAGES = ['/', '/request', '/provision', '/end', '/signup', '/account'];
const SIGNED_IN: FrontDoorSession = {
  subject: 'subject-prospect',
  address: 'prospect@example.test',
};
// The edge the limits trust, as the app's own tests name it.
const EDGE = '127.0.0.1';
const limits = (): ReturnType<typeof createRequestLimits> =>
  createRequestLimits({ trustedProxies: parseTrustedProxies(EDGE) });
// Any port answers nothing, so each route renders its first page.
const demo = new Proxy(
  {},
  { get: () => () => Promise.resolve(undefined) }
) as unknown as FrontDoorOptions['demo'];

interface Walk {
  readonly status: number;
  readonly body: string;
  readonly path: string;
  readonly signedIn: boolean;
}

async function walk(allow: boolean, lines: string[], logos = false): Promise<Walk[]> {
  let signed: FrontDoorSession | undefined;
  const handler = createFrontDoor({
    publicOrigin: 'https://front.example.test',
    alphaOwnerSubject: SIGNED_IN.subject,
    demoZone: 'demo.example.test',
    session: () => Promise.resolve(signed),
    demo,
    acceptsAccount: () => false,
    limits: limits(),
    choices: {
      themes: [],
      fonts: [],
      outletTypes: [],
      platforms: [],
      logos,
    },
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    allowPlaceholderCopy: allow,
    onError: (line) => lines.push(line),
  });
  const server: Server = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const out: Walk[] = [];
  try {
    for (const signedIn of [true, false]) {
      signed = signedIn ? SIGNED_IN : undefined;
      for (const path of PAGES) {
        const response = await fetch(base + path, { redirect: 'manual' });
        out.push({
          status: response.status,
          body: await response.text(),
          path,
          signedIn,
        });
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return out;
}

describe('unfilled placeholders in front-door copy', () => {
  it('names a slot by its underscored capitals and leaves finished words alone', () => {
    expect(unfilledSlots('<h1>ACCOUNT_HEADING</h1><p>ACCOUNT_BODY</p>')).toEqual([
      'ACCOUNT_BODY',
      'ACCOUNT_HEADING',
    ]);
    expect(unfilledSlots('<p>Social Spider CIC, Newsmast Foundation</p>')).toEqual([]);
  });

  it('reads the variable exactly as the tenant portal does', () => {
    expect(parseAllowPlaceholderCopy(undefined)).toBe(false);
    expect(parseAllowPlaceholderCopy('0')).toBe(false);
    expect(parseAllowPlaceholderCopy('1')).toBe(true);
    expect(() => parseAllowPlaceholderCopy('yes')).toThrow(
      'PORTAL_ALLOW_PLACEHOLDER_COPY must be 1 or 0'
    );
  });
});

/** The walk of one page, signed in or out. */
function find(pages: readonly Walk[], path: string, signedIn: boolean): Walk {
  const hit = pages.find((page) => page.path === path && page.signedIn === signedIn);
  if (hit === undefined) throw new Error(`no walk of ${path}`);
  return hit;
}

describe('the placeholder gate', () => {
  const lines: string[] = [];
  let refused: Walk[];
  let shown: Walk[];

  beforeAll(async () => {
    refused = await walk(false, lines);
    shown = await walk(true, []);
  });

  afterAll(() => undefined);

  it('answers every page with no unfilled slot in its body, and never a 5xx', () => {
    // The gate's own refusal words are capitals joined by "_", so they read as slots; they are
    // the answer, not page copy, and are matched exactly.
    const refusals = ['NOT_FOUND', 'UNAUTHORIZED'];
    for (const page of refused) {
      const copy = refusals.includes(page.body) ? [] : unfilledSlots(page.body);
      expect(copy, page.path).toEqual([]);
      expect(page.status, page.path).toBeLessThan(500);
    }
  });

  it('serves / and /request now that the trial request page is approved', () => {
    // Both show the page after a request, whose words are approved, so neither is closed.
    for (const path of ['/', '/request']) {
      expect(find(refused, path, true).status, path).toBe(200);
      expect(find(shown, path, true).status, path).toBe(200);
    }
  });

  it('serves /end, /signup and /account, and refuses /provision, as their copy is', () => {
    // /provision is closed by its own unfilled panel and status words; the others have none.
    expect(find(refused, '/provision', true).status).toBe(404);
    for (const path of ['/end', '/signup', '/account']) {
      for (const signedIn of [true, false]) {
        expect(find(refused, path, signedIn).status, path).toBe(find(shown, path, signedIn).status);
      }
    }
    expect(find(refused, '/signup', true).status).toBe(200);
  });

  it('serves the same pages when the variable is 1', () => {
    for (const page of refused.filter((r) => r.status === 200)) {
      expect(find(shown, page.path, page.signedIn).status, page.path).toBe(200);
    }
    expect(shown.every((page) => page.status < 500)).toBe(true);
  });

  it('logs the unfilled slot names once, and no page text', () => {
    const withheld = lines.filter((line) => line.includes('frontdoor.copy_withheld'));
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).not.toMatch(/<|>/);
  });

  it('keeps /healthz answering 200 while placeholders are unfilled', async () => {
    const handler = createFrontDoor({
      publicOrigin: 'https://front.example.test',
      demoZone: 'demo.example.test',
      session: () => Promise.resolve(undefined),
      demo,
      acceptsAccount: () => false,
      limits: limits(),
      choices: {
        themes: [],
        fonts: [],
        outletTypes: [],
        platforms: [],
        logos: false,
      },
      logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    });
    const server = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(response.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('the placeholder gate with logos on', () => {
  it('refuses the request form as well, and leaves /signup served', async () => {
    const pages = await walk(false, [], true);
    expect(find(pages, '/', true).status).toBe(404);
    expect(find(pages, '/request', true).status).toBe(404);
    expect(find(pages, '/signup', true).status).toBe(200);
    expect(find(pages, '/signup', false).status).not.toBe(404);
  });
});

describe('the copy registry closes forms before any body is read', () => {
  it('names the slots /provision is closed by, and leaves the other routes with none', () => {
    expect(unfilledInCopy(LOGO_COPY)).toEqual(['LOGO_CHOSEN', 'LOGO_REFUSED']);
    expect(unfilledInCopy(ROUTE_COPY['/'])).toEqual([]);
    expect(unfilledInCopy(ROUTE_COPY['/request'])).toEqual([]);
    expect(unfilledInCopy(ROUTE_COPY['/provision']).length).toBeGreaterThan(0);
    expect(unfilledInCopy(ROUTE_COPY['/signup'])).toEqual([]);
    expect(unfilledInCopy(ROUTE_COPY['/end'])).toEqual([]);
    expect(unfilledInCopy(ROUTE_COPY['/account'])).toEqual([]);
  });

  it('has one copy entry per form path, and no entry without a path', () => {
    expect(Object.keys(ROUTE_COPY).sort()).toEqual([...FORM_PATHS].sort());
    for (const path of FORM_PATHS) expect(ROUTE_COPY[path].length, path).toBeGreaterThan(0);
  });

  it('finds an unfilled slot in any exported string of a registered module', () => {
    expect(unfilledInCopy([{ heading: 'ACCOUNT_HEADING', nested: ['Finished words'] }])).toEqual([
      'ACCOUNT_HEADING',
    ]);
    expect(unfilledInCopy([{ name: 'Social Spider CIC' }])).toEqual([]);
  });
});

const ORIGIN = 'https://front.example.test';
// A choice the demo form accepts, so a valid demo request passes every step.
const CHOICES = {
  themes: [],
  fonts: [],
  outletTypes: [{ slug: 'local', label: 'Local' }],
  platforms: [],
  logos: false,
};
const SITE_NAME = 'example-site';
const DEMO_VALID =
  'publicationName=Example&description=' +
  'x'.repeat(120) +
  '&outletType=local&newToGhost=no&go=send';
const DEMO_INVALID = 'publicationName=&description=short&outletType=local&newToGhost=no&go=send';
const SIGNUP_VALID = `name=${SITE_NAME}&publicationName=Example`;

interface Probe {
  readonly path: FormPath;
  readonly method: 'GET' | 'POST';
  readonly signedIn: boolean;
  readonly body?: string;
}

interface Served {
  readonly probe: Probe;
  readonly status: number;
  readonly body: string;
  /** The names of the ports the request reached, in order. */
  readonly calls: readonly string[];
}

/** Serves each probe in turn with the switch set as given, recording every port it reaches. */
async function serve(probes: readonly Probe[], allow: boolean): Promise<Served[]> {
  const calls: string[] = [];
  let signed: FrontDoorSession | undefined;
  const recording = new Proxy(
    {},
    {
      get: (_target, port: string) => () => {
        calls.push(port);
        return Promise.resolve(undefined);
      },
    }
  ) as unknown as FrontDoorOptions['demo'];
  const handler = createFrontDoor({
    publicOrigin: ORIGIN,
    alphaOwnerSubject: SIGNED_IN.subject,
    demoZone: 'demo.example.test',
    session: () => Promise.resolve(signed),
    demo: recording,
    acceptsAccount: () => false,
    limits: limits(),
    choices: CHOICES,
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    allowPlaceholderCopy: allow,
    wait: () => Promise.resolve(undefined),
  });
  const server: Server = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const out: Served[] = [];
  try {
    for (const probe of probes) {
      signed = probe.signedIn ? SIGNED_IN : undefined;
      calls.length = 0;
      const isPost = probe.method === 'POST';
      const response = await fetch(base + probe.path, {
        method: probe.method,
        redirect: 'manual',
        headers: isPost
          ? {
              origin: ORIGIN,
              'content-type': 'application/x-www-form-urlencoded',
            }
          : {},
        body: isPost ? (probe.body ?? '') : undefined,
      });
      out.push({
        probe,
        status: response.status,
        body: await response.text(),
        calls: [...calls],
      });
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return out;
}

async function serveOne(probe: Probe, allow: boolean): Promise<Served> {
  const [served] = await serve([probe], allow);
  if (served === undefined) throw new Error('no response served');
  return served;
}

const COVERAGE: Probe[] = [
  ...FORM_PATHS.flatMap((path): Probe[] => [
    { path, method: 'GET', signedIn: true },
    { path, method: 'GET', signedIn: false },
  ]),
  { path: '/', method: 'POST', signedIn: true, body: DEMO_INVALID },
  { path: '/', method: 'POST', signedIn: true, body: DEMO_VALID },
  { path: '/request', method: 'POST', signedIn: true, body: DEMO_INVALID },
  { path: '/signup', method: 'POST', signedIn: true, body: '' },
  { path: '/signup', method: 'POST', signedIn: true, body: SIGNUP_VALID },
  { path: '/end', method: 'POST', signedIn: true, body: '' },
  {
    path: '/account',
    method: 'POST',
    signedIn: false,
    body: 'address=not-an-address&given_name=&family_name=',
  },
  { path: '/provision', method: 'POST', signedIn: true, body: '' },
];

describe('every slot a form route renders is in the copy the gate scans', () => {
  it('lists, for each route and state, every slot the page shows', async () => {
    const served = await serve(COVERAGE, true);
    // No probe renders an unfilled slot now that the request forms are approved; the registry test
    // already shows /provision holds unfilled copy, so the per-page check below still covers it.
    for (const page of served) {
      const listed = unfilledInCopy(ROUTE_COPY[page.probe.path]);
      for (const slot of unfilledSlots(page.body)) {
        expect(listed, `${page.probe.method} ${page.probe.path}: ${slot}`).toContain(slot);
      }
    }
  });
});

type ErrorClass = new (...args: never[]) => Error;

/** A rejection of the given class. The data layer's constructors are not needed to make one. */
function failWith(cls: ErrorClass, extra: Record<string, unknown> = {}): Promise<never> {
  return Promise.reject(Object.assign(Object.create(cls.prototype) as Error, extra));
}

describe('handleSignup answers each state with its own copy', () => {
  const request = {
    method: 'POST',
    verifiedSubject: SIGNED_IN.subject,
    verifiedAddress: SIGNED_IN.address,
    fields: { name: SITE_NAME, publicationName: 'Example' },
  };
  const never = (): Promise<never> => Promise.resolve(undefined as never);
  const LIMIT = (): { giveBack: () => void } => ({ giveBack: () => undefined });

  const cases: ReadonlyArray<
    readonly [string, ErrorClass, Record<string, string>, number, string]
  > = [
    // Each marker is the approved words the answer shows, as the page carries them.
    ['InvalidTenantNameError', InvalidTenantNameError, {}, 422, "That name won't work."],
    [
      'InvalidSiteWordsError (tagline)',
      InvalidSiteWordsError,
      { field: 'tagline' },
      422,
      'That line is too long.',
    ],
    [
      'InvalidSiteWordsError (publication)',
      InvalidSiteWordsError,
      { field: 'publicationName' },
      422,
      'Your publication needs a name of',
    ],
    ['TenantNameTakenError', TenantNameTakenError, {}, 409, 'That name is not available.'],
    ['TenantNameReservedError', TenantNameReservedError, {}, 409, 'That name is not available.'],
    ['TenantNameLookalikeError', TenantNameLookalikeError, {}, 409, 'That name is not available.'],
    ['SignupAlreadyOpenError', SignupAlreadyOpenError, {}, 409, 'You have already signed up.'],
    ['SignupErasureOwedError', SignupErasureOwedError, {}, 409, 'You asked us to erase your data.'],
    ['SignupCapacityError', SignupCapacityError, {}, 503, "We can't take new sign-ups right now."],
    ['InvalidSignupError', InvalidSignupError, {}, 401, 'Log in first.'],
  ];

  it.each(cases)('%s', async (_name, cls, extra, status, marker) => {
    // Each marker is an approved word, so the answer's copy is checked against the fixture.
    expect(Object.values(words).some((approved) => approved.includes(marker))).toBe(true);
    const result = await handleSignup(request, {
      ports: { signUp: () => failWith(cls, extra) },
      limit: LIMIT,
      alphaOwnerSubject: SIGNED_IN.subject,
    });
    expect(result.status).toBe(status);
    expect(result.body).toContain(marker);
  });

  it('shows the form on GET, and the received page on success', async () => {
    const form = await handleSignup(
      { ...request, method: 'GET' },
      { ports: { signUp: never }, limit: LIMIT, alphaOwnerSubject: SIGNED_IN.subject }
    );
    expect(form.status).toBe(200);
    expect(form.body).toContain('Name your site.');
    const received = await handleSignup(request, {
      ports: { signUp: never },
      limit: LIMIT,
      alphaOwnerSubject: SIGNED_IN.subject,
    });
    expect(received.status).toBe(200);
    expect(received.body).toContain('Thank you. Your name is reserved.');
  });

  it('answers a missing name, a signed-out caller and another method without a sign-up', async () => {
    let calls = 0;
    const ports = {
      signUp: (): Promise<never> => {
        calls += 1;
        return never();
      },
    };
    const missing = await handleSignup(
      { ...request, fields: {} },
      { ports, limit: LIMIT, alphaOwnerSubject: SIGNED_IN.subject }
    );
    expect(missing.status).toBe(422);
    expect(missing.body).toContain("That name won't work.");
    const out = await handleSignup(
      { ...request, verifiedSubject: undefined },
      { ports, limit: LIMIT, alphaOwnerSubject: SIGNED_IN.subject }
    );
    expect(out.status).toBe(401);
    expect(out.body).toContain('Log in first.');
    const put = await handleSignup(
      { ...request, method: 'PUT' },
      { ports, limit: LIMIT, alphaOwnerSubject: SIGNED_IN.subject }
    );
    expect(put.status).toBe(405);
    expect(calls).toBe(0);
  });
});

describe('the gate on every form path, signed in', () => {
  // The gate's own answer is the bare word NOT_FOUND (or UNAUTHORIZED when signed out).
  const gated = (served: Served): boolean => served.body === 'NOT_FOUND';

  it('refuses a GET and a POST of a path alike, so no form is served whose submit is refused', async () => {
    const probes = FORM_PATHS.flatMap((path): Probe[] => [
      { path, method: 'GET', signedIn: true },
      { path, method: 'POST', signedIn: true, body: '' },
    ]);
    const served = await serve(probes, false);
    for (const path of FORM_PATHS) {
      const get = served.find((x) => x.probe.path === path && x.probe.method === 'GET');
      const post = served.find((x) => x.probe.path === path && x.probe.method === 'POST');
      expect(get && post, path).toBeTruthy();
      expect(gated(post!), path).toBe(gated(get!));
    }
  });

  it('serves GET and POST /signup, and the gate never refuses them', async () => {
    const served = await serve(
      [
        { path: '/signup', method: 'GET', signedIn: true },
        { path: '/signup', method: 'POST', signedIn: true, body: SIGNUP_VALID },
      ],
      false
    );
    for (const page of served) {
      expect(gated(page), page.probe.method).toBe(false);
      expect(page.status, page.probe.method).toBe(200);
    }
    expect(served[1]?.calls).toEqual(['signUp']);
  });

  it('serves / and /request on GET and POST, and the sent page carries the approved sentence', async () => {
    const served = await serve(
      [
        { path: '/', method: 'GET', signedIn: true },
        { path: '/', method: 'POST', signedIn: true, body: DEMO_VALID },
        { path: '/request', method: 'GET', signedIn: true },
        { path: '/request', method: 'POST', signedIn: true, body: DEMO_VALID },
      ],
      false
    );
    for (const page of served) {
      expect(gated(page), `${page.probe.method} ${page.probe.path}`).toBe(false);
      expect(page.status, `${page.probe.method} ${page.probe.path}`).toBe(200);
    }
    for (const page of served.filter((x) => x.probe.method === 'POST')) {
      // Held back until their facts are true: the sent page says only that the request is in.
      expect(page.body, page.probe.path).toContain("Thank you. We're on it.");
      expect(page.body, page.probe.path).not.toContain('We will email you the link.');
    }
  });

  it('still refuses /provision, which has unfilled copy, on GET and POST', async () => {
    const served = await serve(
      [
        { path: '/provision', method: 'GET', signedIn: true },
        { path: '/provision', method: 'POST', signedIn: true, body: '' },
      ],
      false
    );
    for (const page of served) expect(gated(page), page.probe.method).toBe(true);
  });
});

describe('a valid POST reaches its side-effect port only when the copy is shown', () => {
  // `closed`: the route refuses this POST while its copy has an unfilled slot. The request form's
  // received page is approved, so a sent request is served.
  const EFFECTS: ReadonlyArray<readonly [FormPath, string, string, boolean]> = [
    ['/', 'submit', DEMO_VALID, false],
    ['/request', 'submit', DEMO_VALID, false],
    ['/signup', 'signUp', SIGNUP_VALID, false],
    ['/end', 'requestEnd', '', false],
  ];

  it.each(EFFECTS)(
    'POST %s calls %s only when allowPlaceholderCopy is true or the route is open',
    async (path, port, body, closed) => {
      const probe: Probe = { path, method: 'POST', signedIn: true, body };
      const shown = await serveOne(probe, true);
      expect(shown.status, path).toBe(200);
      expect(shown.calls, path).toEqual([port]);
      const withheld = await serveOne(probe, false);
      expect(withheld.status, path).toBe(closed ? 404 : 200);
      expect(withheld.calls, path).toEqual(closed ? [] : [port]);
    }
  );

  it('answers POST /provision 405 with no side effect', async () => {
    const served = await serveOne({ path: '/provision', method: 'POST', signedIn: true }, true);
    expect(served.status).toBe(405);
    expect(served.calls).toEqual([]);
  });
});
