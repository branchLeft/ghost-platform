import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CURATED_OUTLET_TYPES } from 'ghost-platform-portal-data/prospect';
import { demoRequest } from '../../../data/src/schema.js';
import { SELECT_PATH } from '../idpServer.js';
import { PROSPECT_ADDRESS, PROSPECT_UNVERIFIED_ADDRESS, startRig, type Rig } from './rig.js';
import { targetFromEnv } from './target.js';

/**
 * The front door, end to end over HTTP: a prospect signs in through the test
 * identity provider with a verified address, submits the demo request form, and
 * a demo request record exists for that address. A prospect whose address the
 * provider did not verify is refused at the callback and can submit nothing.
 *
 * Sign-up itself (Zitadel's registration and its verification mail) is not run
 * here: the provider holds the prospect already verified, as the sign-in service
 * would once the prospect had verified the address.
 */

const SESSION = /^(?:__Host-)?frontdoor_session$/;

/** Pulls `name=value` pairs from a response's Set-Cookie headers. */
function cookiesFrom(response: Response): Map<string, string> {
  const found = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';', 1)[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0) found.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return found;
}

/**
 * Signs a test-provider user in through the front door's own /login and
 * callback. Returns the front door's session cookie, or undefined when the
 * callback refused the sign-in.
 */
async function signIn(origin: string, user: string): Promise<{ cookie?: string; status: number }> {
  const start = await fetch(`${origin}/login`, { redirect: 'manual' });
  const pending = cookiesFrom(start);
  const authorize = start.headers.get('location');
  if (authorize === null) throw new Error('the front door did not start sign-in');
  const page = await fetch(authorize, { redirect: 'manual' });
  const html = await page.text();
  const requestId = /name="request" value="([^"]+)"/.exec(html)?.[1];
  if (requestId === undefined) throw new Error('the test provider offered no sign-in');
  const idpOrigin = new URL(authorize).origin;
  const select = await fetch(`${idpOrigin}${SELECT_PATH}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request: requestId, user }),
  });
  const callback = select.headers.get('location');
  if (callback === null) throw new Error('the test provider did not redirect');
  const back = await fetch(callback, {
    redirect: 'manual',
    headers: { cookie: [...pending].map(([n, v]) => `${n}=${v}`).join('; ') },
  });
  const session = [...cookiesFrom(back)].find(([name]) => SESSION.test(name));
  return { status: back.status, ...(session === undefined ? {} : { cookie: session[1] }) };
}

describe('journey: a prospect with a verified address submits the demo request', () => {
  let rig: Rig;
  let origin: string;

  beforeAll(async () => {
    rig = await startRig(targetFromEnv(process.env));
    origin = rig.frontdoorOrigin;
  }, 180_000);

  afterAll(async () => {
    await rig?.close();
  });

  it('signs in with the verified address and records the demo request', async () => {
    const signed = await signIn(origin, 'prospect');
    expect(signed.status, rig.logs()).toBe(302);
    expect(signed.cookie, rig.logs()).toBeDefined();

    const form = await fetch(`${origin}/request`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        origin,
        cookie: `frontdoor_session=${signed.cookie ?? ''}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        go: 'send',
        publicationName: 'JOURNEY_PROSPECT_PUBLICATION',
        description: 'D'.repeat(100),
        outletType: CURATED_OUTLET_TYPES[0]?.slug ?? '',
        newToGhost: 'yes',
      }),
    });
    expect(form.status, rig.logs()).toBeLessThan(400);

    const rows = await rig.adminDb.select().from(demoRequest);
    const recorded = rows.filter((row) => row.verifiedAddress === PROSPECT_ADDRESS);
    expect(recorded, rig.logs()).toHaveLength(1);
    expect(recorded[0]?.publicationName).toBe('JOURNEY_PROSPECT_PUBLICATION');
  });

  it('refuses an address the provider did not verify, and records nothing for it', async () => {
    const signed = await signIn(origin, 'prospect-unverified');
    expect(signed.status, rig.logs()).toBe(403);
    expect(signed.cookie).toBeUndefined();

    const rows = await rig.adminDb.select().from(demoRequest);
    expect(rows.filter((row) => row.verifiedAddress === PROSPECT_UNVERIFIED_ADDRESS)).toHaveLength(
      0
    );
  });
});
