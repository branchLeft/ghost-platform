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
import { FORM_PATHS, ROUTE_COPY, unfilledInCopy } from '../src/frontdoor/copyRegistry.js';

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
    choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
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
        out.push({ status: response.status, body: await response.text(), path, signedIn });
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

  it('refuses the placeholder pages with a 404, and keeps a signed-out 401', () => {
    const withSlots = shown.filter((page) => unfilledSlots(page.body).length > 0);
    expect(withSlots.length).toBeGreaterThan(0);
    for (const page of withSlots) {
      expect(
        refused.find((r) => r.path === page.path && r.signedIn === page.signedIn)?.status
      ).toBe(page.status === 401 ? 401 : 404);
    }
  });

  it('renders the same pages when the variable is 1', () => {
    expect(shown.filter((page) => unfilledSlots(page.body).length > 0).length).toBeGreaterThan(0);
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
      choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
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

  it.each(FORM_PATHS.filter((path) => path !== '/account'))(
    'POST %s runs no handler action while its copy is unfilled and the switch is off',
    async (path) => {
      const calls: string[] = [];
      // Every port records its name, so any side effect a handler reaches shows up here.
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
        publicOrigin: 'https://front.example.test',
        session: () => Promise.resolve(SIGNED_IN),
        demo: recording,
        acceptsAccount: () => false,
        choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
        logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
        allowPlaceholderCopy: false,
      });
      const server: Server = createServer((request, response) => void handler(request, response));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const response = await fetch(base + path, {
          method: 'POST',
          headers: {
            origin: 'https://front.example.test',
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: 'publicationName=Example&description=' + 'x'.repeat(120) + '&go=send',
        });
        expect(response.status).toBe(404);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      expect(calls, path).toEqual([]);
    }
  );
});
