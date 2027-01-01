// Drives the real, built Ghost image: a fresh tenant Ghost can be claimed by
// whoever reaches its setup route first, the provisioning script closes that
// by creating the real owner from the host, and the owner signs in through
// the emailed link. Mail goes to a local SMTP sink, so the link is the real
// one Ghost generated.
//
// Usage:
//   IMAGE=ghost-platform:ci pnpm --dir adapters/sso run test:image
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  docker,
  pollHttp200,
  reservePort,
  runStep,
  sleep,
} from '../../../../test/test-support/image-harness.mjs';
import { decodeMail, SmtpSink } from '../helpers/smtp-sink.mjs';
import { OwnerProvisionRefusedError, provisionOwner } from '../../scripts/provision-owner.mjs';

const IMAGE = process.env.IMAGE;
if (!IMAGE) {
  throw new Error('IMAGE must name the built Ghost image, e.g. IMAGE=ghost-platform:ci');
}

const SITE_URL = 'https://tenant.example.test';
const OWNER_EMAIL = 'owner@example.test';
const VISITOR_EMAIL = 'visitor@example.test';
const BOOT_TIMEOUT_MS = 90_000;
const LABEL = 'branchleft.agent=provision-owner-image-test';

class GhostContainer {
  static start(smtpPort) {
    return runStep('start Ghost container', () => GhostContainer.#start(smtpPort), {
      deadlineMs: BOOT_TIMEOUT_MS + 60_000,
    });
  }

  static async #start(smtpPort) {
    const port = await reservePort();
    const name = `provision-owner-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const env = {
      url: SITE_URL,
      database__client: 'sqlite3',
      database__connection__filename: '/var/lib/ghost/content/data/ghost.db',
      privacy__useUpdateCheck: 'false',
      mail__transport: 'SMTP',
      mail__from: 'noreply@example.test',
      mail__options__host: 'host.docker.internal',
      mail__options__port: String(smtpPort),
      mail__options__secure: 'false',
      mail__options__ignoreTLS: 'true',
      BRANCHLEFT_ALLOW_LOCAL_STORAGE: 'true',
      storage__images__adapter: 'ScanningStorageAdapter',
      storage__images__wraps: 'LocalImagesStorage',
      storage__images__quarantinePath: '/var/lib/ghost/content/quarantine',
      storage__media__adapter: 'ScanningStorageAdapter',
      storage__media__wraps: 'LocalMediaStorage',
      storage__media__quarantinePath: '/var/lib/ghost/content/quarantine',
      storage__files__adapter: 'ScanningStorageAdapter',
      storage__files__wraps: 'LocalFilesStorage',
      storage__files__quarantinePath: '/var/lib/ghost/content/quarantine',
    };
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    docker(
      'create',
      '--name',
      name,
      '--label',
      LABEL,
      '--add-host',
      'host.docker.internal:host-gateway',
      '-p',
      `127.0.0.1:${port}:2368`,
      ...envArgs,
      IMAGE
    );
    const container = new GhostContainer(name, port);
    docker('start', name);
    const booted = await container.waitForHome();
    assert.ok(booted.ok, `Ghost did not boot (${booted.detail}): ${container.logs()}`);
    return container;
  }

  constructor(name, port) {
    this.name = name;
    this.port = port;
  }

  // Through the tenant's own host name, so it goes by request(), not a bare fetch.
  waitForHome() {
    return pollHttp200(`http://127.0.0.1:${this.port}/`, {
      containerName: this.name,
      deadlineMs: BOOT_TIMEOUT_MS,
      probe: (signal) => this.request('GET', '/', undefined, {}, signal).then((res) => res.status),
    });
  }

  logs() {
    try {
      return docker('logs', '--tail', '40', this.name);
    } catch {
      return '';
    }
  }

  // The request an outsider's browser would make, as the proxy would
  // forward it: the tenant's own host name and https.
  request(method, path, body, extraHeaders = {}, signal) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          method,
          path,
          signal,
          headers: {
            'content-type': 'application/json',
            host: new URL(SITE_URL).host,
            origin: SITE_URL,
            'x-forwarded-proto': 'https',
            ...extraHeaders,
          },
        },
        (res) => {
          let text = '';
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
        }
      );
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  claim(email) {
    return this.request('POST', '/ghost/api/admin/authentication/setup/', {
      setup: [
        {
          name: 'Visitor',
          email,
          password: crypto.randomBytes(24).toString('hex'),
          blogTitle: 'Site',
        },
      ],
    });
  }

  async setupDone() {
    const res = await this.request('GET', '/ghost/api/admin/authentication/setup/');
    assert.equal(res.status, 200);
    return JSON.parse(res.text).setup[0].status;
  }

  signIn(email, password) {
    return this.request('POST', '/ghost/api/admin/session/', { username: email, password });
  }

  remove() {
    try {
      docker('rm', '-f', '-v', this.name);
    } catch {
      // already gone
    }
  }
}

const RESET_LINK = /https:\/\/tenant\.example\.test\/ghost\/reset\/([A-Za-z0-9%_=+-]+)\//;
const resetMails = () =>
  sink.messages.filter((m) => m.to.includes(OWNER_EMAIL) && RESET_LINK.test(decodeMail(m.data)));

const owner = {
  email: OWNER_EMAIL,
  name: 'OWNER_NAME',
  siteUrl: SITE_URL,
  siteTitle: 'SITE_TITLE',
};

/**
 * The URLs in `text` whose host is static.ghost.org, compared by parsed
 * hostname (not by substring). JSON-escaped slashes are unescaped first.
 */
function staticGhostUrls(text) {
  const found = [];
  for (const [url] of text.replaceAll('\\/', '/').matchAll(/https?:\/\/[^\s"'\\<>]+/g)) {
    try {
      if (new URL(url).hostname === 'static.ghost.org') found.push(url);
    } catch {
      // not a parseable URL
    }
  }
  return found;
}

const BLANKED_SETTINGS = ['description', 'twitter', 'facebook'];
/** An accent and an apostrophe: the owner's words are copied as typed. */
const TAGLINE = "Le Journal d'Été: the valley's news";
const PUBLISHER_SETTINGS = {
  description: 'A tagline the publisher wrote',
  twitter: 'https://x.com/publisher-example',
  facebook: 'https://www.facebook.com/publisher-example',
};

let sink;
let ownerCookie;

/** The values of BLANKED_SETTINGS, as the owner sees them through Ghost's Admin API. */
async function readBlankedSettings(container) {
  const res = await container.request('GET', '/ghost/api/admin/settings/', undefined, {
    cookie: ownerCookie,
  });
  assert.equal(res.status, 200, res.text);
  const byKey = Object.fromEntries(JSON.parse(res.text).settings.map((s) => [s.key, s.value]));
  return Object.fromEntries(BLANKED_SETTINGS.map((key) => [key, byKey[key]]));
}

/** Writes settings as the owner, through Ghost's own Admin API. */
async function writeSettings(container, values) {
  const settings = Object.entries(values).map(([key, value]) => ({ key, value }));
  const res = await container.request(
    'PUT',
    '/ghost/api/admin/settings/',
    { settings },
    { cookie: ownerCookie }
  );
  assert.equal(res.status, 200, res.text);
}

describe('a fresh tenant Ghost against a first visitor', { timeout: 600_000 }, () => {
  let unprovisioned;
  let provisioned;

  before(async () => {
    sink = await SmtpSink.start();
    [unprovisioned, provisioned] = await Promise.all([
      GhostContainer.start(sink.port),
      GhostContainer.start(sink.port),
    ]);
  });

  after(async () => {
    unprovisioned?.remove();
    provisioned?.remove();
    await sink?.stop();
  });

  it('CONTROL: with nothing in front of it, the first visitor claims an unprovisioned Ghost', async () => {
    assert.equal(await unprovisioned.setupDone(), false);
    const res = await unprovisioned.claim(VISITOR_EMAIL);
    assert.equal(
      res.status,
      201,
      'the claim must succeed here, or the refusals below prove nothing'
    );
    assert.equal(await unprovisioned.setupDone(), true);
  });

  it('creates the owner and asks Ghost to mail them a sign-in link, not a password', () => {
    const result = provisionOwner({ container: provisioned.name, ...owner, tagline: TAGLINE });
    assert.deepEqual(result, { created: true, alreadySetUp: false, linkRequested: true });
  });

  it('delivers exactly one sign-in link to the owner', async () => {
    const deadline = Date.now() + 30_000;
    while (!resetMails().length && Date.now() < deadline) await sleep(250);
    assert.equal(resetMails().length, 1, 'one reset link for the owner');
  });

  it('refuses a visitor who now tries to claim the same Ghost', async () => {
    assert.equal(await provisioned.setupDone(), true);
    const res = await provisioned.claim(VISITOR_EMAIL);
    assert.ok(res.status >= 400 && res.status < 500, `expected a refusal, got ${res.status}`);
    const visitor = await provisioned.signIn(VISITOR_EMAIL, 'anything-at-all');
    assert.ok(visitor.status >= 400, 'the visitor has no account');
  });

  it('lets the owner sign in through the link, as the owner', async () => {
    const text = decodeMail(resetMails()[0].data);
    const token = decodeURIComponent(RESET_LINK.exec(text)[1]);
    const chosen = crypto.randomBytes(18).toString('hex');
    const reset = await provisioned.request(
      'PUT',
      '/ghost/api/admin/authentication/password_reset/',
      {
        password_reset: [{ token, newPassword: chosen, ne2Password: chosen }],
      }
    );
    assert.equal(reset.status, 200, reset.text);
    const session = await provisioned.signIn(OWNER_EMAIL, chosen);
    assert.equal(session.status, 201, session.text);
    const cookie = session.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
    ownerCookie = cookie;
    const me = await provisioned.request(
      'GET',
      '/ghost/api/admin/users/me/?include=roles',
      undefined,
      {
        cookie,
      }
    );
    assert.equal(me.status, 200);
    const user = JSON.parse(me.text).users[0];
    assert.equal(user.email, OWNER_EMAIL);
    assert.deepEqual(
      user.roles.map((r) => r.name),
      ['Owner']
    );
  });

  it('serves no post, setting or page that names static.ghost.org', async () => {
    const posts = await provisioned.request(
      'GET',
      '/ghost/api/admin/posts/?status=all&limit=all&formats=html',
      undefined,
      { cookie: ownerCookie }
    );
    assert.equal(posts.status, 200, posts.text);
    assert.deepEqual(staticGhostUrls(posts.text), [], 'a post names static.ghost.org');
    const settings = await provisioned.request('GET', '/ghost/api/admin/settings/', undefined, {
      cookie: ownerCookie,
    });
    assert.equal(settings.status, 200, settings.text);
    assert.deepEqual(staticGhostUrls(settings.text), [], 'a setting names static.ghost.org');
    const home = await provisioned.request('GET', '/', undefined, {});
    assert.equal(home.status, 200);
    assert.deepEqual(staticGhostUrls(home.text), [], 'the home page names static.ghost.org');
    const about = await provisioned.request('GET', '/about/', undefined, {});
    assert.equal(about.status, 200, `the About page answered ${about.status}`);
    assert.deepEqual(staticGhostUrls(about.text), [], 'the About page names static.ghost.org');
  });

  it("serves the About link's page on a fresh site, so the default navigation is not a 404", async () => {
    // Ghost's default navigation links to /about/ (default-settings.json).
    const about = await provisioned.request('GET', '/about/', undefined, {});
    assert.equal(about.status, 200, `the About link answered ${about.status}`);
  });

  it("shows the owner's tagline on a fresh site, and blanks Ghost's X and Facebook settings", async () => {
    const settings = await readBlankedSettings(provisioned);
    assert.equal(settings.description, TAGLINE, 'the tagline is not shown as typed');
    assert.equal(settings.twitter, '', "twitter still shows Ghost's default on a fresh site");
    assert.equal(settings.facebook, '', "facebook still shows Ghost's default on a fresh site");
  });

  it('a second run with a different tagline changes no setting', async () => {
    const before = await readBlankedSettings(provisioned);
    const result = provisionOwner({
      container: provisioned.name,
      ...owner,
      tagline: 'A different line, typed later',
    });
    assert.deepEqual(result, { created: false, alreadySetUp: true });
    assert.deepEqual(
      await readBlankedSettings(provisioned),
      before,
      'a re-run with a different tagline changed a setting'
    );
  });

  it("leaves a publisher's own tagline and X and Facebook settings alone on a re-run", async () => {
    await writeSettings(provisioned, PUBLISHER_SETTINGS);
    const written = await readBlankedSettings(provisioned);
    for (const key of BLANKED_SETTINGS) {
      assert.notEqual(written[key], '', `${key} was not written by the publisher`);
    }
    const result = provisionOwner({ container: provisioned.name, ...owner });
    assert.deepEqual(result, { created: false, alreadySetUp: true });
    assert.deepEqual(
      await readBlankedSettings(provisioned),
      written,
      'a re-run changed a publisher setting'
    );
  });

  it('a second run on a set-up site changes no setting', async () => {
    await writeSettings(provisioned, PUBLISHER_SETTINGS);
    const before = await readBlankedSettings(provisioned);
    for (let run = 0; run < 2; run += 1) {
      const result = provisionOwner({ container: provisioned.name, ...owner });
      assert.deepEqual(result, { created: false, alreadySetUp: true });
    }
    assert.deepEqual(
      await readBlankedSettings(provisioned),
      before,
      'a second run changed a setting'
    );
  });

  it('is a no-op the second time: no new owner, no second email', async () => {
    const before = sink.messages.length;
    const result = provisionOwner({ container: provisioned.name, ...owner });
    assert.deepEqual(result, { created: false, alreadySetUp: true });
    await sleep(2000);
    assert.equal(sink.messages.length, before);
  });

  it('refuses, rather than reporting success, a Ghost someone else already claimed', async () => {
    const before = sink.messages.length;
    assert.throws(
      () => provisionOwner({ container: unprovisioned.name, ...owner }),
      (error) =>
        error instanceof OwnerProvisionRefusedError && /different owner/.test(error.message)
    );
    await sleep(2000);
    assert.equal(sink.messages.length, before, 'no link is sent for a claimed Ghost');
  });

  it('accepts the existing owner by email regardless of letter case', () => {
    const result = provisionOwner({
      container: provisioned.name,
      ...owner,
      email: OWNER_EMAIL.toUpperCase(),
    });
    assert.deepEqual(result, { created: false, alreadySetUp: true });
  });
});
