import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ABOUT_PAGE_BODY,
  ABOUT_PAGE_TITLE,
  OwnerProvisionRefusedError,
  parseArgs,
  parseOwnerEmail,
  provisionOwner,
  readyProbeScript,
} from '../../scripts/provision-owner.mjs';

const execFileAsync = promisify(execFileCallback);

const SCRIPT = fileURLToPath(new URL('../../scripts/provision-owner.mjs', import.meta.url));
const OWNER_EMAIL = 'owner@example.invalid';

const GOOD = [
  '--container',
  'c1',
  '--secrets-file',
  '/etc/branchleft/tenant.env',
  '--name',
  'OWNER_NAME',
  '--site-url',
  'https://tenant.example.com',
  '--site-title',
  'SITE_TITLE',
];

describe('parseArgs', () => {
  it('parses every flag', () => {
    expect(parseArgs(GOOD)).toEqual({
      container: 'c1',
      secretsFile: '/etc/branchleft/tenant.env',
      name: 'OWNER_NAME',
      siteUrl: 'https://tenant.example.com',
      siteTitle: 'SITE_TITLE',
    });
  });

  it.each(['--container', '--secrets-file', '--name', '--site-url', '--site-title'])(
    'refuses a missing %s',
    (flag) => {
      const at = GOOD.indexOf(flag);
      const without = [...GOOD.slice(0, at), ...GOOD.slice(at + 2)];
      expect(() => parseArgs(without)).toThrow(flag);
    }
  );

  it('takes --tagline as optional: absent leaves it undefined', () => {
    expect(parseArgs(GOOD).tagline).toBeUndefined();
  });

  it('takes the --tagline value as typed', () => {
    expect(parseArgs([...GOOD, '--tagline', "Café's tagline"]).tagline).toBe("Café's tagline");
  });

  it('refuses a --tagline with no value after it: never a silent blank', () => {
    expect(() => parseArgs([...GOOD, '--tagline'])).toThrow(/--tagline needs a value/);
  });

  it('refuses a flag with no value after it, whatever the flag', () => {
    expect(() => parseArgs([...GOOD, '--name'])).toThrow(/--name needs a value/);
  });

  it('refuses an unrecognised flag -- never silently ignored', () => {
    expect(() => parseArgs([...GOOD, '--password', 'x'])).toThrow(/unrecognised argument/);
  });

  it('refuses --email: the address is never accepted on the command line', () => {
    expect(() => parseArgs([...GOOD, '--email', OWNER_EMAIL])).toThrow(
      'unrecognised argument: --email'
    );
  });

  it('has no way to supply a password', () => {
    expect(() => parseArgs([...GOOD, '--password', 'hunter2'])).toThrow(/unrecognised/);
  });

  it('refuses a site URL that is not absolute', () => {
    expect(() =>
      parseArgs(GOOD.map((v) => (v.startsWith('https://') ? 'tenant.example.com' : v)))
    ).toThrow(/absolute URL/);
  });

  it('refuses a plain-http site URL: a tenant is served over https only', () => {
    expect(() =>
      parseArgs(GOOD.map((v) => (v.startsWith('https://') ? 'http://tenant.example.com' : v)))
    ).toThrow(/https/);
  });
});

describe('parseOwnerEmail', () => {
  it('reads GHOST_OWNER_EMAIL from the secrets file beside other keys', () => {
    const text = `GHOST_DB_PASSWORD=unused\nGHOST_OWNER_EMAIL=${OWNER_EMAIL}\nOTHER=1\n`;
    expect(parseOwnerEmail(text)).toBe(OWNER_EMAIL);
  });

  it('tolerates CRLF line endings', () => {
    expect(parseOwnerEmail(`GHOST_OWNER_EMAIL=${OWNER_EMAIL}\r\n`)).toBe(OWNER_EMAIL);
  });

  it('does not match a key that merely ends in GHOST_OWNER_EMAIL', () => {
    expect(() => parseOwnerEmail(`XGHOST_OWNER_EMAIL=${OWNER_EMAIL}\n`)).toThrow(
      /GHOST_OWNER_EMAIL is not set/
    );
  });

  it('refuses a secrets file without the key', () => {
    expect(() => parseOwnerEmail('GHOST_DB_PASSWORD=unused\n')).toThrow(
      /GHOST_OWNER_EMAIL is not set/
    );
  });

  it('refuses an empty value', () => {
    expect(() => parseOwnerEmail('GHOST_OWNER_EMAIL=\n')).toThrow(/must be an email address/);
  });

  it('refuses a value that is not an address, without echoing it', () => {
    let message = '';
    try {
      parseOwnerEmail('GHOST_OWNER_EMAIL=not-an-address\n');
    } catch (error) {
      message = error.message;
    }
    expect(message).toMatch(/must be an email address/);
    expect(message).not.toContain('not-an-address');
  });

  it('refuses a quoted value: the quote marks would reach Ghost as part of the address', () => {
    expect(() => parseOwnerEmail(`GHOST_OWNER_EMAIL="${OWNER_EMAIL}"\n`)).toThrow(
      /must be an email address/
    );
  });
});

describe('provisionOwner', () => {
  const input = {
    container: 'my-container',
    email: OWNER_EMAIL,
    name: 'OWNER_NAME',
    siteUrl: 'https://tenant.example.com',
    siteTitle: 'SITE_TITLE',
  };

  it('runs one docker exec in the named container and parses the last output line', () => {
    const execFile = vi.fn(
      () => 'ghost log noise\n{"created":true,"alreadySetUp":false,"linkRequested":true}\n'
    );
    expect(provisionOwner(input, execFile)).toEqual({
      created: true,
      alreadySetUp: false,
      linkRequested: true,
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    const [command, args] = execFile.mock.calls[0];
    expect(command).toBe('docker');
    expect(args[0]).toBe('exec');
    expect(args).toContain('my-container');
  });

  it('passes the owner on stdin, never in argv or in the script text', () => {
    const execFile = vi.fn(() => '{"created":false,"alreadySetUp":true}');
    provisionOwner({ ...input, email: "o'wner@example.invalid" }, execFile);
    const [, args, options] = execFile.mock.calls[0];
    expect(args.join('\n')).not.toContain('example.invalid');
    expect(args.join('\n')).not.toContain('OWNER_NAME');
    expect(args.join('\n')).not.toContain('SITE_TITLE');
    expect(JSON.parse(options.input)).toEqual({
      email: "o'wner@example.invalid",
      name: 'OWNER_NAME',
      siteUrl: 'https://tenant.example.com',
      siteTitle: 'SITE_TITLE',
      tagline: '',
    });
    const script = args.at(-1);
    expect(script).not.toContain('example.invalid');
    expect(script).not.toContain('OWNER_NAME');
  });

  it("blanks Ghost's default tagline and X and Facebook settings on a fresh build, as empty values", () => {
    const execFile = vi.fn(() => '{"created":true,"alreadySetUp":false,"linkRequested":true}');
    provisionOwner(input, execFile);
    const script = execFile.mock.calls[0][1].at(-1);
    expect(script).toMatch(/description: tagline/);
    expect(script).toMatch(/twitter: '', facebook: ''/);
    expect(script).toMatch(/update\(\{ value \}\)/);
    expect(script).toMatch(/if \(removeFixturePosts\)/);
    expect(script).not.toMatch(/value: '(?!')[^']+'/);
  });

  it('keeps the paid path fresh-only: the re-run passes false, and the blanking and About write sit inside the fresh branch', () => {
    const execFile = vi.fn(() => '{"created":true,"alreadySetUp":false,"linkRequested":true}');
    provisionOwner(input, execFile);
    const script = execFile.mock.calls[0][1].at(-1);
    expect(script).toMatch(/return clearSeededDefaults\(knex, false, ''\)/);
    expect(script).toMatch(/if \(removeFixturePosts\) \{/);
    // The fresh branch is the block that opens at its brace and closes at the matching one.
    const open = script.indexOf('if (removeFixturePosts) {') + 'if (removeFixturePosts) '.length;
    let depth = 0;
    let close = -1;
    for (let i = open; i < script.length && close === -1; i += 1) {
      if (script[i] === '{') depth += 1;
      if (script[i] === '}') {
        depth -= 1;
        if (depth === 0) close = i;
      }
    }
    expect(close).toBeGreaterThan(open);
    const freshBranch = script.slice(open, close + 1);
    expect(freshBranch).toMatch(/knex\('settings'\)\.where\('key', key\)/);
    expect(freshBranch).toMatch(/where\('slug', ABOUT_SLUG\)\.update/);
    expect(script.indexOf("where('slug', ABOUT_SLUG).update")).toBeLessThan(close);
  });

  it('the About page words are the owner-approved ones, and the broker holds the same two strings', () => {
    expect(ABOUT_PAGE_TITLE).toBe('ALL_CAPS_PLACEHOLDER_ABOUT_PAGE_TITLE');
    expect(ABOUT_PAGE_BODY).toBe('ALL_CAPS_PLACEHOLDER_ABOUT_PAGE_BODY');
    const broker = readFileSync(
      fileURLToPath(
        new URL('../../../../services/broker/src/ghostAdmin/client.ts', import.meta.url)
      ),
      'utf8'
    );
    const constant = (name) => broker.match(new RegExp(`export const ${name} = '([^']*)';`))?.[1];
    expect(constant('ABOUT_PAGE_TITLE')).toBe(ABOUT_PAGE_TITLE);
    expect(constant('ABOUT_PAGE_BODY')).toBe(ABOUT_PAGE_BODY);
  });

  it('a tagline the owner gave wins over the empty start on a fresh site', () => {
    const execFile = vi.fn(() => '{"created":true,"alreadySetUp":false,"linkRequested":true}');
    provisionOwner({ ...input, tagline: "Café news: the valley's first paper" }, execFile);
    const script = execFile.mock.calls[0][1].at(-1);
    expect(script).toMatch(/clearSeededDefaults\(knex, true, owner\.tagline \|\| ''\)/);
    expect(script).toMatch(/const fresh = \{ description: tagline, twitter: '', facebook: '' \}/);
  });

  it('sends the tagline on stdin, never in argv, and copies it as typed', () => {
    const execFile = vi.fn(() => '{"created":true,"alreadySetUp":false,"linkRequested":true}');
    const tagline = "Café news: the valley's first paper";
    provisionOwner({ ...input, tagline }, execFile);
    const [, args, options] = execFile.mock.calls[0];
    expect(args.join('\n')).not.toContain('valley');
    expect(JSON.parse(options.input).tagline).toBe(tagline);
  });

  it('sends an empty tagline when none is given', () => {
    const execFile = vi.fn(() => '{"created":true,"alreadySetUp":false,"linkRequested":true}');
    provisionOwner({ ...input, tagline: '' }, execFile);
    expect(JSON.parse(execFile.mock.calls[0][2].input).tagline).toBe('');
    provisionOwner(input, execFile);
    expect(JSON.parse(execFile.mock.calls[1][2].input).tagline).toBe('');
  });

  it('never passes a password: the container generates one and drops it', () => {
    const execFile = vi.fn(() => '{"created":true,"alreadySetUp":false,"linkRequested":true}');
    provisionOwner(input, execFile);
    const args = execFile.mock.calls[0][1];
    expect(args.slice(0, -1).filter((a) => /password/i.test(a))).toEqual([]);
    const script = args.at(-1);
    expect(script).toContain('crypto.randomBytes(32)');
    expect(script).not.toMatch(/console\.(log|error)\([^)]*password/);
  });

  it('requests the link only after the owner is created, and only on a fresh Ghost', () => {
    const execFile = vi.fn(() => '{}');
    provisionOwner(input, execFile);
    const script = execFile.mock.calls[0][1].at(-1);
    const status = script.indexOf("'GET', '/ghost/api/admin/authentication/setup/'");
    const create = script.indexOf("'POST', '/ghost/api/admin/authentication/setup/'");
    const link = script.indexOf("'POST', '/ghost/api/admin/authentication/password_reset/'");
    const early = script.indexOf('alreadySetUp: true');
    expect(status).toBeGreaterThanOrEqual(0);
    expect(early).toBeGreaterThan(status);
    expect(create).toBeGreaterThan(early);
    expect(link).toBeGreaterThan(create);
  });

  it('compares an existing owner to the email before reporting a Ghost as set up', () => {
    const execFile = vi.fn(() => '{}');
    provisionOwner(input, execFile);
    const script = execFile.mock.calls[0][1].at(-1);
    const read = script.indexOf('await ownerEmail(');
    const refuse = script.indexOf('different owner', read);
    const report = script.indexOf('alreadySetUp: true', read);
    expect(read).toBeGreaterThanOrEqual(0);
    expect(refuse).toBeGreaterThan(read);
    expect(report).toBeGreaterThan(refuse);
    expect(script).toContain('.toLowerCase()');
  });

  it('turns a refusal from inside the container into OwnerProvisionRefusedError', () => {
    const execFile = vi.fn(() => {
      const error = new Error('exit 3');
      error.stderr = 'noise\nOWNER_PROVISION_REFUSED: setup answered 403\n';
      throw error;
    });
    expect(() => provisionOwner(input, execFile)).toThrow(OwnerProvisionRefusedError);
    expect(() => provisionOwner(input, execFile)).toThrow('setup answered 403');
  });

  it('rethrows any other failure unchanged', () => {
    const boom = new Error('docker not found');
    const execFile = vi.fn(() => {
      throw boom;
    });
    expect(() => provisionOwner(input, execFile)).toThrow(boom);
  });
});

describe('a fresh build that fails after its settings changed', () => {
  const input = {
    container: 'my-container',
    email: OWNER_EMAIL,
    name: 'OWNER_NAME',
    siteUrl: 'https://tenant.example.com',
    siteTitle: 'SITE_TITLE',
  };
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'provision-owner-restart-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Runs the script's own inner program in a real node, with Ghost's HTTP answers and its database
  // connection stood in for. Every other docker command is recorded and answered here.
  function hostWith({ createStatus = 201, linkStatus = 200, missingRow = '', restart = () => '' }) {
    const stub = join(dir, 'ghost.cjs');
    writeFileSync(
      stub,
      `
const Module = require('node:module');
const load = Module._load;
const answers = {
  'GET /ghost/api/admin/authentication/setup/': [200, '{"setup":[{"status":false}]}'],
  'POST /ghost/api/admin/authentication/setup/': [${createStatus}, '{}'],
  'POST /ghost/api/admin/authentication/password_reset/': [${linkStatus}, 'mail is down'],
};
const http = {
  request(options, answer) {
    const [statusCode, text] = answers[options.method + ' ' + options.path];
    const on = (event, fn) => {
      if (event === 'data') fn(text);
      if (event === 'end') setImmediate(fn);
    };
    return { on() {}, end() { answer({ statusCode, on }); } };
  },
};
function knex() {
  let key;
  const query = {
    where(column, value) { key = value; return query; },
    whereIn() { return query; },
    whereRaw() { return query; },
    pluck: async () => [],
    update: async () => (key === '${missingRow}' ? 0 : 1),
  };
  return query;
}
knex.destroy = async () => {};
Module._load = function (request, ...rest) {
  if (request === 'node:http') return http;
  if (request.endsWith('/server/data/db/connection.js')) return knex;
  return load.call(this, request, ...rest);
};
`
    );
    const commands = [];
    const execFile = (command, args, options) => {
      if (args[0] === 'restart') {
        commands.push('restart');
        return restart();
      }
      if (args[1] !== '-i') {
        commands.push('ready probe');
        return 'up\n';
      }
      commands.push('build');
      return execFileSync(process.execPath, ['--require', stub, '-e', args.at(-1)], {
        ...options,
        stdio: 'pipe',
      });
    };
    return { commands, execFile };
  }

  it('restarts Ghost, then reports the refused sign-in link', () => {
    const { commands, execFile } = hostWith({ linkStatus: 500 });
    let thrown;
    try {
      provisionOwner(input, execFile);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OwnerProvisionRefusedError);
    expect(thrown.message).toContain('the sign-in link request answered 500');
    expect(commands).toEqual(['build', 'restart', 'ready probe']);
  });

  it('restarts Ghost when only some of the settings were written', () => {
    const { commands, execFile } = hostWith({ missingRow: 'twitter' });
    expect(() => provisionOwner(input, execFile)).toThrow('Ghost has no settings row for twitter');
    expect(commands).toEqual(['build', 'restart', 'ready probe']);
  });

  it('keeps the first failure, and adds that the restart failed too', () => {
    const { execFile } = hostWith({
      linkStatus: 500,
      restart: () => {
        throw new Error('docker is not answering');
      },
    });
    expect(() => provisionOwner(input, execFile)).toThrow(
      /sign-in link request answered 500.*Ghost was not restarted/
    );
  });

  it('does not restart a Ghost whose setup was refused before any setting changed', () => {
    const { commands, execFile } = hostWith({ createStatus: 403 });
    expect(() => provisionOwner(input, execFile)).toThrow('setup answered 403');
    expect(commands).toEqual(['build']);
  });

  it('restarts once when nothing fails', () => {
    const { commands, execFile } = hostWith({});
    expect(provisionOwner(input, execFile)).toEqual({
      created: true,
      alreadySetUp: false,
      linkRequested: true,
    });
    expect(commands).toEqual(['build', 'restart', 'ready probe']);
  });
});

describe('the command line', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'provision-owner-cli-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the address from the secrets file and keeps it out of every docker argv', () => {
    const secrets = join(dir, 'tenant.env');
    writeFileSync(secrets, `GHOST_DB_PASSWORD=unused\nGHOST_OWNER_EMAIL=${OWNER_EMAIL}\n`);
    const argvLog = join(dir, 'argv.txt');
    const stdinLog = join(dir, 'stdin.txt');
    const fakeDocker = join(dir, 'docker');
    writeFileSync(
      fakeDocker,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvLog}'\ncat > '${stdinLog}'\necho '{"created":false,"alreadySetUp":true}'\n`
    );
    chmodSync(fakeDocker, 0o755);

    const out = execFileSync(
      process.execPath,
      [
        SCRIPT,
        '--container',
        'c1',
        '--secrets-file',
        secrets,
        '--name',
        'OWNER_NAME',
        '--site-url',
        'https://tenant.example.com',
        '--site-title',
        'SITE_TITLE',
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }
    );

    expect(JSON.parse(out)).toEqual({ created: false, alreadySetUp: true });
    expect(readFileSync(argvLog, 'utf8')).not.toContain(OWNER_EMAIL);
    expect(JSON.parse(readFileSync(stdinLog, 'utf8')).email).toBe(OWNER_EMAIL);
  });
});

describe('readyProbeScript', () => {
  // Runs the probe the way the host does, against a local stand-in for Ghost
  // that answers with `status`. Returns what the probe printed, or its exit code.
  async function probe(status) {
    const server = http.createServer((req, res) => {
      res.statusCode = status;
      res.end('x');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const { stdout } = await execFileAsync(process.execPath, [
        '-e',
        readyProbeScript(`127.0.0.1:${port}`),
      ]);
      return stdout.trim();
    } catch (error) {
      return `exit ${error.code}`;
    } finally {
      server.close();
    }
  }

  it('reports up when Ghost answers 200', async () => {
    expect(await probe(200)).toBe('up');
  });

  it('does not report up while Ghost answers 503 (still starting or in maintenance)', async () => {
    expect(await probe(503)).toBe('exit 1');
  });
});
