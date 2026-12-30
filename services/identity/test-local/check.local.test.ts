import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { readSmtpPassword } from '../src/smtp.js';
import { api, instanceUrl } from './signin.js';
import { readBrandingAssets } from '../src/brandingAssets.js';

// The check-only run against a real Zitadel, through the command line as an
// operator runs it: it says what a run would do and changes nothing. "Nothing"
// is proved by comparing the instance before and after: its newest event (every
// write to Zitadel is an event) and what the reconciler's own reads return.

const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const smtpUser = process.env['PROOF_SMTP_USER'] ?? '';
const smtpPassword = process.env['PROOF_SMTP_PASSWORD'] ?? '';
const stateDir = process.env['PROOF_STATE_DIR'] ?? '';
const packageDir = join(import.meta.dirname, '..');

const configuration = (tenants: object[]) => ({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  tenants,
  smtp: { host: 'localhost', port: 2525, tls: false, senderAddress: smtpUser, senderName: 'PROOF' },
});

const client = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

let work: string;
let passwordFile: string;

function configFile(name: string, tenants: object[]): string {
  const path = join(work, name);
  writeFileSync(path, JSON.stringify(configuration(tenants)));
  return path;
}

/** The newest event of the whole instance: any write moves it. */
async function newestEvent(): Promise<string> {
  return JSON.stringify(await api('/admin/v1/events/_search', { limit: 1, asc: false }));
}

/** What the reconciler would read, id values included (this is the test's own view). */
async function view(slugs: string[]): Promise<string> {
  const names = ['branchleft-owner', 'branchleft-prospects', ...slugs.map((s) => `tenant-${s}`)];
  const orgs = await Promise.all(names.map(async (n) => [n, await client.findOrg(n)] as const));
  const owner = orgs[0]?.[1];
  const project = owner ? await client.findProject(owner.id, 'portal') : null;
  const smtp = await client.listSmtp();
  const text = await client.getMessageText('invite_user');
  return JSON.stringify({ orgs, project, smtp, text });
}

function check(configPath: string, extra: string[] = []) {
  return spawnSync('node', ['dist/cli.js', '--check', configPath, ...extra], {
    cwd: packageDir,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      ZITADEL_URL: instanceUrl,
      ZITADEL_TOKEN_FILE: tokenFile,
      ZITADEL_SMTP_PASSWORD_FILE: passwordFile,
    },
  });
}

const objectLines = (text: string): string[] =>
  text.split('\n').filter((l) => l !== '' && !l.startsWith('summary'));

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'proof-check-'));
  passwordFile = join(work, 'smtp-password');
  const rotated = join(stateDir, 'sink-password');
  const current = existsSync(rotated) ? readFileSync(rotated, 'utf8').trim() : smtpPassword;
  writeFileSync(passwordFile, `${current}\n`);
  chmodSync(passwordFile, 0o600);
  // The compiler directly, so the build cannot touch the lockfile.
  execFileSync(
    process.execPath,
    [join(packageDir, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'],
    { cwd: packageDir, stdio: 'ignore' }
  );
}, 120000);

describe('a check-only run on a real Zitadel', () => {
  it('says the objects would be created except the four that differ, in this order, on an instance nobody has set up, and creates nothing', async (context) => {
    if (await client.findOrg('branchleft-owner')) {
      // CI always starts blank and runs this file first (test-local/sequencer.ts),
      // so a set-up instance there means the order broke: fail, do not skip.
      if (process.env['CI']) {
        throw new Error(
          'the instance is already set up, so this check cannot prove a blank run; ' +
            'it must run before the other files on a fresh instance'
        );
      }
      context.skip();
    }
    const before = { event: await newestEvent(), view: await view(['checkone']) };
    const run = check(configFile('blank.json', [{ slug: 'checkone', displayName: 'CHECKONE' }]));
    expect(run.status).toBe(3);
    expect(run.stdout).toBe(
      [
        'differs policy default-login',
        'differs policy password-complexity',
        'differs restriction public-org-registration',
        'would-create organisation branchleft-owner',
        'would-create project portal',
        'would-create role owner',
        'would-create role tenant-admin',
        'would-create role prospect',
        'would-create application owner-console',
        'would-create application tenant-portal',
        'would-create application prospect-front-door',
        'would-create organisation tenant-checkone',
        'would-create grant tenant-checkone',
        'would-create organisation branchleft-prospects',
        'would-create grant branchleft-prospects',
        'would-create smtp provider',
        'would-create text invite_user',
        'would-create text passwordreset',
        'would-create text verifyemail',
        'would-create text password_change',
        'would-create text login',
        'differs branding login',
        'summary 0 as-wanted, 18 would-create, 4 differs',
      ].join('\n') + '\n'
    );
    expect(await newestEvent()).toBe(before.event);
    expect(await view(['checkone'])).toBe(before.view);
    expect(await client.findOrg('tenant-checkone')).toBeNull();
    expect(await client.findOrg('branchleft-owner')).toBeNull();
  });

  it('finds everything as wanted after a real run, exits 0, and changes nothing', async () => {
    const tenants = [{ slug: 'checkone', displayName: 'CHECKONE' }];
    const config = validateConfig(configuration(tenants));
    await reconcile(
      client,
      desiredState(config),
      {
        smtpPassword: readSmtpPassword(passwordFile),
      },
      readBrandingAssets()
    );
    const before = { event: await newestEvent(), view: await view(['checkone']) };
    const run = check(configFile('settled.json', tenants));
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(objectLines(run.stdout).every((l) => l.startsWith('as-wanted '))).toBe(true);
    expect(await newestEvent()).toBe(before.event);
    expect(await view(['checkone'])).toBe(before.view);
  });

  it('names only what is missing, exits 3, and makes none of it', async () => {
    const before = { event: await newestEvent(), view: await view(['checkone', 'checktwo']) };
    const run = check(
      configFile('more.json', [
        { slug: 'checkone', displayName: 'CHECKONE' },
        { slug: 'checktwo', displayName: 'CHECKTWO' },
      ])
    );
    expect(run.status).toBe(3);
    expect(objectLines(run.stdout).filter((l) => !l.startsWith('as-wanted '))).toEqual([
      'would-create organisation tenant-checktwo',
      'would-create grant tenant-checktwo',
    ]);
    expect(await newestEvent()).toBe(before.event);
    expect(await view(['checkone', 'checktwo'])).toBe(before.view);
    expect(await client.findOrg('tenant-checktwo')).toBeNull();
  });

  it('prints no token, address or identifier', async () => {
    const run = check(
      configFile('quiet.json', [
        { slug: 'checkone', displayName: 'CHECKONE' },
        { slug: 'checktwo', displayName: 'CHECKTWO' },
      ])
    );
    const output = `${run.stdout}${run.stderr}`;
    const owner = await client.findOrg('branchleft-owner');
    for (const secret of [
      readFileSync(tokenFile, 'utf8').trim(),
      readFileSync(passwordFile, 'utf8').trim(),
      smtpUser,
      owner!.id,
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('as-wanted smtp provider');
  });

  it('exits 4 when the instance cannot be read, and says so without a path or a token', () => {
    const run = spawnSync('node', ['dist/cli.js', '--check', configFile('down.json', [])], {
      cwd: packageDir,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        ZITADEL_URL: 'http://127.0.0.1:9',
        ZITADEL_TOKEN_FILE: tokenFile,
        ZITADEL_SMTP_PASSWORD_FILE: passwordFile,
      },
    });
    expect(run.status).toBe(4);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('could not read the identity service');
    expect(run.stderr).not.toContain(readFileSync(tokenFile, 'utf8').trim());
  });

  it.each([
    ['a configuration file that is not there', () => join(work, 'nowhere.json')],
    [
      'a configuration that is not JSON',
      () => {
        const path = join(work, 'broken.json');
        writeFileSync(path, '{ not json');
        return path;
      },
    ],
    [
      'a configuration that fails validation',
      () => {
        const path = join(work, 'invalid.json');
        writeFileSync(path, JSON.stringify({ hostnames: {}, tenants: [] }));
        return path;
      },
    ],
  ])('exits 2, never 1, for %s, and names no path', (_what, make) => {
    const run = check(make());
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).not.toContain(work);
  });

  it('exits 2 when the mail password file it names is not there', () => {
    const run = spawnSync('node', ['dist/cli.js', '--check', configFile('nopass.json', [])], {
      cwd: packageDir,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        ZITADEL_URL: instanceUrl,
        ZITADEL_TOKEN_FILE: tokenFile,
        ZITADEL_SMTP_PASSWORD_FILE: join(work, 'no-such-password'),
      },
    });
    // The message names the file the operator gave it, as every configuration
    // problem does; it holds no value from inside any file.
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('invalid identity configuration');
  });

  it('refuses an outputs path, and writes no file', () => {
    const out = join(work, 'outputs.json');
    const run = check(configFile('refuse.json', []), [out]);
    expect(run.status).toBe(2);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(work).filter((n) => n === 'outputs.json')).toEqual([]);
  });
});
