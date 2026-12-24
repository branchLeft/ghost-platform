#!/usr/bin/env node
// Creates a fresh tenant Ghost's owner account from the app host, so the
// public setup page is never the way in, and emails the owner a sign-in
// link. See provision-owner.md for the usage, the flow and the guarantees.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** The only address Ghost listens on inside its own container. */
const GHOST_LISTEN = '127.0.0.1:2368';

/** Marks a refusal from the inner script's stderr, which cannot cross the docker exec boundary as a class. */
const REFUSED_MARKER = 'OWNER_PROVISION_REFUSED: ';

/** Printed by the inner script before it writes Ghost's settings, so a later failure still gets the restart. */
const SETTINGS_CHANGING_MARKER = 'OWNER_PROVISION_SETTINGS_CHANGING';

/** Ghost already has an owner, or the setup route did not accept the request. */
export class OwnerProvisionRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OwnerProvisionRefusedError';
  }
}

/** The key the render core writes to `/etc/branchleft/<slug>.env`. */
const OWNER_EMAIL_KEY = 'GHOST_OWNER_EMAIL';

/**
 * Reads the owner's address from the tenant's secrets file text. The address
 * is never an argument: argv is visible in the process list and in shell
 * history. The value is not echoed in any refusal.
 */
export function parseOwnerEmail(secretsText) {
  const line = secretsText.split('\n').find((l) => l.startsWith(`${OWNER_EMAIL_KEY}=`));
  if (line === undefined) throw new Error(`${OWNER_EMAIL_KEY} is not set in the secrets file`);
  const email = line.slice(OWNER_EMAIL_KEY.length + 1).trim();
  // Quote marks are refused, not stripped: an env-file parser may read them as data.
  if (!/^[^\s@"']+@[^\s@"']+$/.test(email)) {
    throw new Error(`${OWNER_EMAIL_KEY} must be an email address`);
  }
  return email;
}

/** Flags that may be absent. An absent tagline and an empty one mean the same: ''. */
const OPTIONAL_KEYS = new Set(['tagline']);

export function parseArgs(argv) {
  const known = {
    '--container': 'container',
    '--secrets-file': 'secretsFile',
    '--name': 'name',
    '--site-url': 'siteUrl',
    '--site-title': 'siteTitle',
    '--tagline': 'tagline',
  };
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = known[argv[i]];
    if (!key) throw new Error(`unrecognised argument: ${argv[i]}`);
    // A flag with no value after it is refused, never read as a blank.
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`);
    args[key] = argv[i + 1];
    i += 1;
  }
  for (const [flag, key] of Object.entries(known)) {
    if (!OPTIONAL_KEYS.has(key) && !args[key]) throw new Error(`${flag} is required`);
  }
  let url;
  try {
    url = new URL(args.siteUrl);
  } catch {
    throw new Error('--site-url must be an absolute URL');
  }
  if (url.protocol !== 'https:') throw new Error('--site-url must be an https URL');
  return args;
}

/**
 * Runs inside the tenant's own container. The owner's password is generated
 * here, handed to Ghost and dropped: it is never printed, logged or passed
 * through argv or env, so nothing outside this process ever holds it. The
 * owner gets a reset link by email and chooses their own.
 */
/**
 * The About page a fresh site starts with: the owner's approved wording. The
 * broker's copy (services/broker/src/ghostAdmin/client.ts) must match; a test
 * in test/unit/provision-owner.test.mjs compares the two.
 */
export const ABOUT_PAGE_TITLE = 'ALL_CAPS_PLACEHOLDER_ABOUT_PAGE_TITLE';
export const ABOUT_PAGE_BODY = 'ALL_CAPS_PLACEHOLDER_ABOUT_PAGE_BODY';

const INNER_SCRIPT = `
const ABOUT_PAGE_TITLE = ${JSON.stringify(ABOUT_PAGE_TITLE)};
const ABOUT_PAGE_BODY = ${JSON.stringify(ABOUT_PAGE_BODY)};
const http = require('node:http');
const crypto = require('node:crypto');
const [host, port] = '${GHOST_LISTEN}'.split(':');
let headers;
function readOwner() {
  return new Promise((resolve, reject) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', () => resolve(JSON.parse(text)));
    process.stdin.on('error', reject);
  });
}
function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
function refuse(reason) {
  console.error('${REFUSED_MARKER}' + reason);
  process.exit(3);
}
async function ownerEmail(knex) {
  const row = await knex('users')
    .join('roles_users', 'roles_users.user_id', 'users.id')
    .join('roles', 'roles.id', 'roles_users.role_id')
    .where('roles.name', 'Owner')
    .first('users.email');
  return row ? row.email : null;
}
// Ghost seeds two fixture posts into every fresh database: "coming-soon", which
// is deleted, and "about", which the default navigation links to (/about/), so
// it stays and is replaced by ABOUT_PAGE_TITLE and ABOUT_PAGE_BODY. Its default
// cover image is hosted on static.ghost.org; a fresh tenant makes no third-party
// request it did not choose.
const DELETED_FIXTURE_SLUGS = ['coming-soon'];
const ABOUT_SLUG = 'about';
const STATIC_GHOST = 'https://static.ghost.org/';
function aboutLexical() {
  const text = (value) => ({ detail: 0, format: 0, mode: 'normal', style: '', text: value, type: 'text', version: 1 });
  const paragraph = (value) => ({ children: [text(value)], direction: 'ltr', format: '', indent: 0, type: 'paragraph', version: 1 });
  return JSON.stringify({ root: { children: [paragraph(ABOUT_PAGE_BODY)], direction: 'ltr', format: '', indent: 0, type: 'root', version: 1 } });
}
async function withKnex(fn) {
  const knex = require('/var/lib/ghost/current/core/server/data/db/connection.js');
  try {
    return await fn(knex);
  } finally {
    await knex.destroy();
  }
}
// removeFixturePosts is true only right after the owner is created: no tenant
// content can exist yet, so the slugs are Ghost's own fixtures. Ghost's own
// setup route is the only path that gets here fresh; re-runs only null links.
async function clearSeededDefaults(knex, removeFixturePosts, tagline) {
  let settingsChanged = false;
  if (removeFixturePosts) {
    // Ghost's default tagline and X and Facebook links name Ghost's own accounts.
    // On a fresh site the tagline is the owner's (empty when none was given), and
    // the X and Facebook links are blank. A row that is missing would mean Ghost's
    // default still shows, so it fails loudly.
    const fresh = { description: tagline, twitter: '', facebook: '' };
    for (const [key, value] of Object.entries(fresh)) {
      const changed = await knex('settings').where('key', key).update({ value });
      if (changed !== 1) throw new Error('Ghost has no settings row for ' + key);
      settingsChanged = true;
    }
    const ids = await knex('posts').whereIn('slug', DELETED_FIXTURE_SLUGS).pluck('id');
    if (ids.length) {
      await knex('posts_authors').whereIn('post_id', ids).del();
      await knex('posts_tags').whereIn('post_id', ids).del();
      await knex('posts').whereIn('id', ids).del();
    }
    // The About page keeps its slug, so the default navigation's link is not a 404.
    await knex('posts').where('slug', ABOUT_SLUG).update({
      title: ABOUT_PAGE_TITLE,
      lexical: aboutLexical(),
      mobiledoc: null,
      html: '<p>' + ABOUT_PAGE_BODY + '</p>',
      feature_image: null,
    });
  }
  await knex('posts').whereRaw('feature_image LIKE ?', [STATIC_GHOST + '%']).update({ feature_image: null });
  const cover = await knex('settings').where('key', 'cover_image').whereRaw('value LIKE ?', [STATIC_GHOST + '%']).update({ value: null });
  return settingsChanged || cover > 0;
}
async function main() {
  const owner = await readOwner();
  const site = new URL(owner.siteUrl);
  headers = {
    'content-type': 'application/json',
    host: site.host,
    origin: site.origin,
    'x-forwarded-proto': 'https',
  };
  const state = await call('GET', '/ghost/api/admin/authentication/setup/');
  if (state.status !== 200) refuse('setup status answered ' + state.status + ' ' + state.text.slice(0, 300));
  if (JSON.parse(state.text).setup[0].status === true) {
    const settingsCleared = await withKnex(async (knex) => {
      const existing = await ownerEmail(knex);
      if (!existing || existing.toLowerCase() !== owner.email.toLowerCase()) {
        refuse('this Ghost is already set up with a different owner: it was claimed by someone else');
      }
      return clearSeededDefaults(knex, false, '');
    });
    console.log(JSON.stringify({ created: false, alreadySetUp: true, settingsCleared }));
    return;
  }
  const created = await call('POST', '/ghost/api/admin/authentication/setup/', {
    setup: [{
      name: owner.name,
      email: owner.email,
      password: crypto.randomBytes(32).toString('base64url'),
      blogTitle: owner.siteTitle,
    }],
  });
  if (created.status !== 201) refuse('setup answered ' + created.status + ' ' + created.text.slice(0, 300));
  console.log('${SETTINGS_CHANGING_MARKER}');
  const settingsCleared = await withKnex((knex) =>
    clearSeededDefaults(knex, true, owner.tagline || '')
  );
  const link = await call('POST', '/ghost/api/admin/authentication/password_reset/', {
    password_reset: [{ email: owner.email }],
  });
  if (link.status !== 200) refuse('the owner exists but the sign-in link request answered ' + link.status + ' ' + link.text.slice(0, 300));
  console.log(JSON.stringify({ created: true, alreadySetUp: false, linkRequested: true, settingsCleared }));
}
main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
`;

/**
 * Creates the owner through Ghost's own setup route from inside `container`
 * and asks Ghost to email them a sign-in link. A Ghost that already has an
 * owner is left untouched and reported as `alreadySetUp`. Throws
 * `OwnerProvisionRefusedError` if Ghost refuses a step. A failure after the
 * settings changed is thrown only once Ghost has been restarted: a second run
 * finds the owner there and does not restart it.
 *
 * The owner's values travel on the container's stdin, never in the docker
 * argv, which the host's process list shows to every local user.
 */
export function provisionOwner(
  { container, email, name, siteUrl, siteTitle, tagline = '' },
  execFile = execFileSync
) {
  const args = ['exec', '-i', container, 'node', '-e', INNER_SCRIPT];
  const owner = JSON.stringify({ email, name, siteUrl, siteTitle, tagline });
  let output;
  try {
    output = execFile('docker', args, { encoding: 'utf8', input: owner });
  } catch (error) {
    const failure = refusalIn(error) ?? error;
    if (String(error.stdout ?? '').includes(SETTINGS_CHANGING_MARKER)) {
      try {
        restartAndWait(container, execFile);
      } catch {
        failure.message += ' (Ghost was not restarted, so it still serves its old settings)';
      }
    }
    throw failure;
  }
  const { settingsCleared, ...result } = JSON.parse(output.trim().split('\n').pop());
  // Ghost reads settings into an in-memory cache at boot, and this step runs in
  // another process, so a cleared cover_image only reaches the site on restart.
  // Provisioning has no admin session to clear it through Ghost's own API.
  if (settingsCleared) restartAndWait(container, execFile);
  return result;
}

/** The refusal the inner script wrote to stderr, or undefined when it failed another way. */
function refusalIn(error) {
  const stderr = typeof error.stderr === 'string' ? error.stderr : '';
  const at = stderr.indexOf(REFUSED_MARKER);
  if (at === -1) return undefined;
  return new OwnerProvisionRefusedError(
    stderr
      .slice(at + REFUSED_MARKER.length)
      .split('\n')[0]
      .trim()
  );
}

/**
 * A `node -e` program that exits 0 and prints `up` only when Ghost answers 200.
 * Ghost answers 503 while it is still starting, and that is not ready.
 */
export function readyProbeScript(listen) {
  return `require('node:http').get('http://${listen}/ghost/api/admin/authentication/setup/', (res) => { res.resume(); if (res.statusCode === 200) { console.log('up'); } else { process.exit(1); } }).on('error', () => process.exit(1));`;
}
const READY_PROBE = readyProbeScript(GHOST_LISTEN);

/** Restarts the tenant container and waits until Ghost answers again. */
function restartAndWait(container, execFile) {
  execFile('docker', ['restart', container], { encoding: 'utf8' });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const out = execFile('docker', ['exec', container, 'node', '-e', READY_PROBE], {
        encoding: 'utf8',
      });
      if (out.trim() === 'up') return;
    } catch {
      // not answering yet
    }
    Atomics.wait(pause, 0, 0, 1000);
  }
  throw new Error('the tenant container did not answer after its restart');
}

function main() {
  const { secretsFile, ...args } = parseArgs(process.argv.slice(2));
  const email = parseOwnerEmail(readFileSync(secretsFile, 'utf8'));
  process.stdout.write(`${JSON.stringify(provisionOwner({ ...args, email }))}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
