import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFrontDoor,
  type FrontDoorOptions,
  type FrontDoorSession,
} from '../src/frontdoor/app.js';
import { parseAllowPlaceholderCopy } from '../src/frontdoor/config.js';
import { unfilledSlots } from '../src/frontdoor/placeholderGuard.js';
import {
  FORM_PATHS,
  ROUTE_COPY,
  unfilledInCopy,
  type FormPath,
} from '../src/frontdoor/copyRegistry.js';
import { createRequestLimits } from '../src/frontdoor/requestLimit.js';
import { handleSignup } from '../src/frontdoor/signupRoute.js';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';
import words from './fixtures/approvedPageWords.json' with { type: 'json' };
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
// Any port answers nothing, so each route renders its first page.
const demo = new Proxy(
  {},
  { get: () => () => Promise.resolve(undefined) }
) as unknown as FrontDoorOptions['demo'];

const limits = () => createRequestLimits({ trustedProxies: parseTrustedProxies('192.0.2.250') });

interface Walk {
  readonly status: number;
  readonly body: string;
  readonly path: string;
  readonly signedIn: boolean;
}

async function walk(allow: boolean, lines: string[]): Promise<Walk[]> {
  let signed: FrontDoorSession | undefined;
  const handler = createFrontDoor({
    publicOrigin: 'https://front.example.test',
    session: () => Promise.resolve(signed),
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

  it('refuses the placeholder pages with a 404, and keeps a signed-out 401', async () => {
    const withSlots = (await serve(COVERAGE, true)).filter(
      (page) => unfilledSlots(page.body).length > 0
    );
    expect(withSlots.length).toBeGreaterThan(0);
    for (const page of withSlots) {
      const withheld = await serveOne(page.probe, false);
      expect(withheld.status, page.probe.path).toBe(page.status === 401 ? 401 : 404);
      expect(unfilledSlots(withheld.body.replace(/NOT_FOUND|UNAUTHORIZED/, ''))).toEqual([]);
    }
  });

  it('shows the pages whose words are filled, switch or no switch', () => {
    for (const path of ['/provision', '/end', '/signup', '/account']) {
      const at = (walked: Walk[]) => walked.find((page) => page.path === path && page.signedIn);
      expect(at(refused), path).toEqual(at(shown));
    }
  });

  it('withholds a page from an open form when what it renders carries a slot', async () => {
    const handler = createFrontDoor({
      publicOrigin: ORIGIN,
      session: () => Promise.resolve(SIGNED_IN),
      demo: {
        ownRequest: () =>
          Promise.resolve({ publicationName: 'SOME_SLOT', submittedAt: new Date(0) }),
      } as unknown as FrontDoorOptions['demo'],
      acceptsAccount: () => false,
      limits: limits(),
      choices: CHOICES,
      logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    });
    const server = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/provision`);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('NOT_FOUND');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('logs the unfilled slot names once, and no page text', () => {
    const withheld = lines.filter((line) => line.includes('frontdoor.copy_withheld'));
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).not.toMatch(/<|>/);
  });

  it('keeps /healthz answering 200 while placeholders are unfilled', async () => {
    const handler = createFrontDoor({
      publicOrigin: 'https://front.example.test',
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

describe('the copy registry closes forms before any body is read', () => {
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
    expect(served.some((page) => unfilledSlots(page.body).length > 0)).toBe(true);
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
  const limit = () => ({ giveBack: () => undefined });

  const cases: ReadonlyArray<
    readonly [string, ErrorClass, Record<string, string>, number, string]
  > = [
    ['InvalidTenantNameError', InvalidTenantNameError, {}, 422, words['paid-name.1']],
    [
      'InvalidSiteWordsError (tagline)',
      InvalidSiteWordsError,
      { field: 'tagline' },
      422,
      words['paid-tagline.bad'],
    ],
    [
      'InvalidSiteWordsError (publication)',
      InvalidSiteWordsError,
      { field: 'publicationName' },
      422,
      words['paid-publication.bad'],
    ],
    ['TenantNameTakenError', TenantNameTakenError, {}, 409, words['paid-name.2']],
    ['TenantNameReservedError', TenantNameReservedError, {}, 409, words['paid-name.2']],
    ['TenantNameLookalikeError', TenantNameLookalikeError, {}, 409, words['paid-name.2']],
    ['SignupAlreadyOpenError', SignupAlreadyOpenError, {}, 409, words['paid-open.1']],
    ['SignupErasureOwedError', SignupErasureOwedError, {}, 409, words['paid-owed.1']],
    ['SignupCapacityError', SignupCapacityError, {}, 503, words['paid-busy.1']],
    ['InvalidSignupError', InvalidSignupError, {}, 401, words['login-first.1']],
  ];

  it.each(cases)('%s gives status %i with %s', async (_name, cls, extra, status, marker) => {
    const result = await handleSignup(request, {
      ports: { signUp: () => failWith(cls, extra) },
      limit,
    });
    expect(result.status).toBe(status);
    expect(result.body.replaceAll('&#39;', "'")).toContain(marker);
  });

  it('shows the form on GET, and the received page on success', async () => {
    const form = await handleSignup(
      { ...request, method: 'GET' },
      { ports: { signUp: never }, limit }
    );
    expect(form.status).toBe(200);
    expect(form.body).toContain(words['paid-form.1']);
    const received = await handleSignup(request, { ports: { signUp: never }, limit });
    expect(received.status).toBe(200);
    expect(received.body).toContain(words['paid-thanks.1']);
  });

  it('answers a missing name, a signed-out caller and another method without a sign-up', async () => {
    let calls = 0;
    const ports = {
      signUp: (): Promise<never> => {
        calls += 1;
        return never();
      },
    };
    const missing = await handleSignup({ ...request, fields: {} }, { ports, limit });
    expect(missing.status).toBe(422);
    expect(missing.body.replaceAll('&#39;', "'")).toContain(words['paid-name.1']);
    const out = await handleSignup({ ...request, verifiedSubject: undefined }, { ports, limit });
    expect(out.status).toBe(401);
    expect(out.body).toContain(words['login-first.1']);
    const put = await handleSignup({ ...request, method: 'PUT' }, { ports, limit });
    expect(put.status).toBe(405);
    expect(calls).toBe(0);
  });
});

describe('a valid POST reaches its side-effect port only when the copy is shown', () => {
  const CLOSED: ReadonlyArray<readonly [FormPath, string, string]> = [
    ['/', 'submit', DEMO_VALID],
    ['/request', 'submit', DEMO_VALID],
  ];
  const FILLED: ReadonlyArray<readonly [FormPath, string, string]> = [
    ['/signup', 'signUp', SIGNUP_VALID],
    ['/end', 'requestEnd', ''],
  ];

  it.each(CLOSED)(
    'POST %s calls %s only when allowPlaceholderCopy is true',
    async (path, port, body) => {
      const probe: Probe = { path, method: 'POST', signedIn: true, body };
      const shown = await serveOne(probe, true);
      expect(shown.status, path).toBe(200);
      expect(shown.calls, path).toEqual([port]);
      const withheld = await serveOne(probe, false);
      expect(withheld.status, path).toBe(404);
      expect(withheld.calls, path).toEqual([]);
    }
  );

  it.each(FILLED)('POST %s, whose words are filled, calls %s', async (path, port, body) => {
    const served = await serveOne({ path, method: 'POST', signedIn: true, body }, false);
    expect(served.status, path).toBe(200);
    expect(served.calls, path).toEqual([port]);
  });

  it('answers POST /provision 405 with no side effect', async () => {
    const served = await serveOne({ path: '/provision', method: 'POST', signedIn: true }, true);
    expect(served.status).toBe(405);
    expect(served.calls).toEqual([]);
  });
});
