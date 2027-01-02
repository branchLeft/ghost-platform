import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { TenantDb } from 'ghost-platform-portal-data/tenant';
import { connect } from '../../data/src/db.js';
import { documentAcceptance } from '../../data/src/schema.js';
import { createFixture, ORG_A, ORG_B, type Fixture } from '../../data/test/helpers.js';
import { createTenantPortal } from '../src/tenant/app.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CLIENT_PORTAL,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  PROJECT_ID,
  type TokenSpec,
} from './idp.js';

const at = (seconds: number): Date => new Date(seconds * 1000);
const DAY = 86_400;

let fixture: Fixture;
let owner: OwnerDb;
let app: Running;
// The database stamps each version's publication time from its own clock, so the
// timeline starts from the real time; the portal's clock is moved from there.
const BASE = Math.floor(Date.now() / 1000);
const START = BASE + 40 * DAY;
let now = START;
const issuer = new FakeIssuer();

const token = (org: string, subject: string): string =>
  mint({ org, client: CLIENT_PORTAL, role: 'tenant-admin', subject, exp: BASE + 200 * DAY });

async function signedIn(org: string, subject: string): Promise<Browser> {
  const browser = new Browser(app.origin);
  expect((await browser.finish(issuer.issue(token(org, subject)))).status).toBe(302);
  return browser;
}

function accept(browser: Browser, fields: string, origin = app.origin) {
  return browser.request('/documents/accept', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: fields,
  });
}

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  await owner.publishDocument({
    kind: 'terms',
    title: 'TERMS_TITLE',
    body: 'TERMS_BODY_V1',
    effectiveAt: at(BASE - 40 * DAY),
  });
  await owner.publishDocument({
    kind: 'subprocessors',
    title: 'SUBPROCESSORS_TITLE',
    body: 'SUBPROCESSORS_BODY',
    entries: [
      { name: 'HETZNER', purpose: 'PURPOSE_PLACEHOLDER' },
      { name: 'OVHCLOUD', purpose: 'PURPOSE_PLACEHOLDER' },
      { name: 'STRIPE', purpose: 'PURPOSE_PLACEHOLDER' },
    ],
    effectiveAt: at(BASE + 31 * DAY),
  });
  app = await serve((origin) =>
    createTenantPortal({
      issuer: ISSUER,
      clientId: CLIENT_PORTAL,
      projectId: PROJECT_ID,
      publicOrigin: origin,
      db: new TenantDb(fixture.tenant),
      secureCookies: false,
      clock: () => now,
      fetch: issuer.fetch,
      fetchKeys: async () => jwks,
      sessionSeconds: 100 * DAY,
    })
  );
});

afterEach(() => {
  now = START;
});

afterAll(async () => {
  await app.close();
  await fixture.close();
});

describe('the documents page', () => {
  it('needs a sign-in', async () => {
    const lone = new Browser(app.origin);
    const page = await lone.request('/documents');
    expect(page.status).toBe(302);
    expect(page.location).toBe('/login');
  });

  it('shows each document in force with its version, date, marking and entries', async () => {
    const page = await (await signedIn(ORG_A, 'user-a')).request('/documents');
    expect(page.status).toBe(200);
    expect(page.body).toContain('TERMS_TITLE');
    expect(page.body).toContain('BEST_EFFORT_NOT_PROFESSIONALLY_REVIEWED');
    expect(page.body.match(/BEST_EFFORT_NOT_PROFESSIONALLY_REVIEWED/g)).toHaveLength(2);
    expect(page.body).toContain(
      at(BASE - 40 * DAY)
        .toISOString()
        .slice(0, 10)
    );
    for (const name of ['HETZNER', 'OVHCLOUD', 'STRIPE']) expect(page.body).toContain(name);
    expect(page.body).toContain('ACCEPT_THIS_VERSION');
    expect(page.body).toContain('NOTHING_ACCEPTED_YET');
  });

  it('points the landing page at documents awaiting acceptance', async () => {
    const page = await (await signedIn(ORG_A, 'user-a')).request('/');
    expect(page.body).toContain('There are documents for you to read and accept');
  });
});

describe('accepting a document', () => {
  it('refuses a post from another origin, from none, or with no sign-in', async () => {
    const a = await signedIn(ORG_A, 'user-a');
    expect((await accept(a, 'kind=terms&version=1', 'https://evil.example')).status).toBe(403);
    const noOrigin = await a.request('/documents/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'kind=terms&version=1',
    });
    expect(noOrigin.status).toBe(403);
    const lone = new Browser(app.origin);
    expect((await accept(lone, 'kind=terms&version=1')).location).toBe('/login');
    expect((await a.request('/documents')).body).toContain('NOTHING_ACCEPTED_YET');
  });

  it('sends back to the page, with nothing recorded, a version not in force or a kind not accepted', async () => {
    const a = await signedIn(ORG_A, 'user-a');
    for (const fields of [
      'kind=terms&version=99',
      'kind=subprocessors&version=1',
      'kind=terms',
      'version=1',
    ]) {
      const reply = await accept(a, fields);
      expect(reply.status).toBe(303);
      expect(reply.location).toBe('/documents');
    }
    expect((await accept(a, `kind=terms&version=1&pad=${'x'.repeat(5000)}`)).status).toBe(413);
    expect((await a.request('/documents')).body).toContain('NOTHING_ACCEPTED_YET');
  });

  it('records the acceptance for the signed-in tenant alone, whatever the form names', async () => {
    const a = await signedIn(ORG_A, 'user-a');
    const reply = await accept(
      a,
      `kind=terms&version=1&tenant_id=${ORG_B}&organisation_id=${ORG_B}`
    );
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/documents');
    const pageA = await a.request('/documents');
    expect(pageA.body).toContain('TERMS VERSION 1 ACCEPTED_BY');
    expect(pageA.body).toContain('user-a');
    // The acceptance held no name and no address, so the page says so in placeholder words.
    expect(pageA.body).toContain('ACCEPTED_BY_NAME_NOT_RECORDED');
    expect(pageA.body).toContain('ACCEPTED_BY_ADDRESS_NOT_RECORDED');
    expect(pageA.body).not.toContain('ACCEPT_THIS_VERSION');
    expect((await a.request('/')).body).not.toContain(
      'There are documents for you to read and accept'
    );

    const pageB = await (await signedIn(ORG_B, 'user-b')).request('/documents');
    expect(pageB.body).toContain('ACCEPT_THIS_VERSION');
    expect(pageB.body).toContain('NOTHING_ACCEPTED_YET');
    expect(pageB.body).not.toContain('user-a');
  });
});

describe('a new version', () => {
  it('asks the tenant again once it is in force, and shows the earlier acceptance unchanged', async () => {
    const a = await signedIn(ORG_A, 'user-a');
    await owner.publishDocument({
      kind: 'terms',
      title: 'TERMS_TITLE_V2',
      body: 'TERMS_BODY_V2',
      effectiveAt: at(START + 10 * DAY),
    });
    // Published, not in force: A is not asked yet.
    expect((await a.request('/')).body).not.toContain(
      'There are documents for you to read and accept'
    );
    expect((await a.request('/documents')).body).not.toContain('TERMS_TITLE_V2');

    now = START + 11 * DAY;
    const landing = await a.request('/');
    expect(landing.body).toContain('There are documents for you to read and accept');
    const page = await a.request('/documents');
    expect(page.body).toContain('TERMS_TITLE_V2');
    expect(page.body).toContain('ACCEPT_THIS_VERSION');
    expect(page.body).toContain('TERMS VERSION 1 ACCEPTED_BY');

    // The version in force has moved on: the stale post goes back to the page, with no words and nothing recorded.
    const stale = await accept(a, 'kind=terms&version=1');
    expect(stale.status).toBe(303);
    expect(stale.location).toBe('/documents');
    expect(stale.body).not.toContain('REFUSED');
    expect((await accept(a, 'kind=terms&version=2')).status).toBe(303);
    const after = await a.request('/documents');
    expect(after.body).not.toContain('ACCEPT_THIS_VERSION');
    expect(after.body).toContain('TERMS VERSION 1 ACCEPTED_BY');
    expect(after.body).toContain('TERMS VERSION 2 ACCEPTED_BY');
  });

  it('shows a new sub-processor entry as upcoming during its notice, and live only after', async () => {
    const a = await signedIn(ORG_A, 'user-a');
    await owner.publishDocument({
      kind: 'subprocessors',
      title: 'SUBPROCESSORS_TITLE',
      body: 'SUBPROCESSORS_BODY',
      entries: [
        { name: 'HETZNER', purpose: 'PURPOSE_PLACEHOLDER' },
        { name: 'NEWLY_ADDED_PLACEHOLDER', purpose: 'PURPOSE_PLACEHOLDER' },
      ],
      effectiveAt: at(START + 30 * DAY),
    });
    const during = (await a.request('/documents')).body;
    const [live = '', upcoming = ''] = during.split('UPCOMING_HEADING');
    // Announced, with its date and how to object, and apart from the live list.
    expect(upcoming).toContain('UPCOMING_NOT_YET_LIVE');
    expect(upcoming).toContain('NEWLY_ADDED_PLACEHOLDER');
    expect(upcoming).toContain(
      at(START + 30 * DAY)
        .toISOString()
        .slice(0, 10)
    );
    expect(upcoming).toContain('HOW_TO_OBJECT_PLACEHOLDER');
    expect(upcoming).not.toContain('ACCEPT_THIS_VERSION');
    // Not live: the live list has the old entries and not the new one.
    expect(live).not.toContain('NEWLY_ADDED_PLACEHOLDER');
    expect(live).toContain('STRIPE');
    expect((await a.request('/')).body).not.toContain('NEWLY_ADDED_PLACEHOLDER');

    now = START + 31 * DAY;
    const later = (await a.request('/documents')).body;
    expect(later).not.toContain('UPCOMING_HEADING');
    expect(later).toContain('NEWLY_ADDED_PLACEHOLDER');
    expect(later).not.toContain('STRIPE');
  });
});

describe('the name and address held with an acceptance', () => {
  // The token, and what the sign-in service answers about the person when asked with it.
  const tokenWith = (org: string, subject: string, extra: Partial<TokenSpec>): string =>
    mint({
      org,
      client: CLIENT_PORTAL,
      role: 'tenant-admin',
      subject,
      exp: BASE + 200 * DAY,
      ...extra,
    });

  async function signedInWith(org: string, subject: string, extra: Partial<TokenSpec>) {
    const browser = new Browser(app.origin);
    const code = issuer.issue(tokenWith(org, subject, extra));
    expect((await browser.finish(code)).status).toBe(302);
    return browser;
  }

  async function heldFor(subject: string, kind: string) {
    const row = (await fixture.adminDb.select().from(documentAcceptance)).find(
      (r) => r.acceptedBy === subject && r.kind === kind
    );
    return row === undefined
      ? undefined
      : {
          accepted_by: row.acceptedBy,
          accepted_name: row.acceptedName,
          accepted_address: row.acceptedAddress,
        };
  }

  // The error codes down a failure's chain: the driver's own code sits under the ORM's wrapper.
  function codesOf(failure: unknown): string[] {
    const codes: string[] = [];
    for (let node: unknown = failure; node !== undefined && node !== null;) {
      const record = node as { code?: unknown; cause?: unknown };
      if (typeof record.code === 'string') codes.push(record.code);
      node = record.cause;
    }
    return codes;
  }

  it('holds the verified name and address, ignores what the form posts, and shows both escaped', async () => {
    const b = await signedInWith(ORG_B, 'user-b', {
      name: 'Ada <i>Lovelace</i>',
      email: 'ada@example.test',
      emailVerified: true,
    });
    const reply = await accept(
      b,
      'kind=terms&version=1&name=Mallory&accepted_name=Mallory&address=mallory@example.test'
    );
    expect(reply.status).toBe(303);
    expect(await heldFor('user-b', 'terms')).toEqual({
      accepted_by: 'user-b',
      accepted_name: 'Ada <i>Lovelace</i>',
      accepted_address: 'ada@example.test',
    });
    const page = (await b.request('/documents')).body;
    expect(page).toContain('Ada &lt;i&gt;Lovelace&lt;/i&gt;');
    expect(page).toContain('ada@example.test');
    expect(page).not.toContain('Mallory');
    expect(page).not.toContain('mallory@example.test');
    expect(page).not.toContain('<i>Lovelace');
  });

  it('keeps a name the sign-in gives when the address is not confirmed, and holds null for the address', async () => {
    await owner.publishDocument({
      kind: 'usage',
      title: 'USAGE_TITLE',
      body: 'USAGE_BODY',
      effectiveAt: at(START - DAY),
    });
    const b = await signedInWith(ORG_B, 'user-b-usage', {
      name: 'Grace Hopper',
      email: 'grace@example.test',
      emailVerified: false,
    });
    expect((await accept(b, 'kind=usage&version=1')).status).toBe(303);
    expect(await heldFor('user-b-usage', 'usage')).toEqual({
      accepted_by: 'user-b-usage',
      accepted_name: 'Grace Hopper',
      accepted_address: null,
    });
    const page = (await b.request('/documents')).body;
    expect(page).toContain('Grace Hopper');
    expect(page).toContain('ACCEPTED_BY_ADDRESS_NOT_RECORDED');
    expect(page).not.toContain('grace@example.test');
  });

  it('accepts with neither claim, holds null in both, and says so in placeholder words', async () => {
    const a = await signedIn(ORG_A, 'user-a');
    expect(await heldFor('user-a', 'terms')).toEqual({
      accepted_by: 'user-a',
      accepted_name: null,
      accepted_address: null,
    });
    const page = (await a.request('/documents')).body;
    expect(page).toContain('ACCEPTED_BY_NAME_NOT_RECORDED');
    expect(page).toContain('ACCEPTED_BY_ADDRESS_NOT_RECORDED');
  });

  it('refuses the tenant account any change to the name or the address of an acceptance', async () => {
    const tenantDb = connect(fixture.tenant);
    const refusedName = await tenantDb
      .update(documentAcceptance)
      .set({ acceptedName: 'Changed' })
      .then(
        () => null,
        (failure: unknown) => failure
      );
    expect(codesOf(refusedName)).toContain('42501');
    const refusedAddress = await tenantDb
      .update(documentAcceptance)
      .set({ acceptedAddress: 'changed@example.test' })
      .then(
        () => null,
        (failure: unknown) => failure
      );
    expect(codesOf(refusedAddress)).toContain('42501');
    expect(await heldFor('user-b', 'terms')).toEqual({
      accepted_by: 'user-b',
      accepted_name: 'Ada <i>Lovelace</i>',
      accepted_address: 'ada@example.test',
    });
  });
});

describe('the tenant portal without an injected clock', () => {
  it('starts and answers, reading the real time only when it needs a date', async () => {
    const real = await serve((origin) =>
      createTenantPortal({
        issuer: ISSUER,
        clientId: CLIENT_PORTAL,
        projectId: PROJECT_ID,
        publicOrigin: origin,
        db: new TenantDb(fixture.tenant),
        secureCookies: false,
        fetch: issuer.fetch,
        fetchKeys: async () => jwks,
      })
    );
    try {
      expect((await new Browser(real.origin).request('/healthz')).body).toBe('ok');
    } finally {
      await real.close();
    }
  });
});
