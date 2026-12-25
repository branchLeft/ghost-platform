import { execFile as execFileCb } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT, FileTenantEntryInputs, runCli, type Env, type RunResult } from '../../src/index.js';
import { FakePool } from '../support/fakePool.js';
import { FAKE_HOST, Workdir } from '../support/workdir.js';

const execFile = promisify(execFileCb);

// Customers in the portal's register. Every row names the one shared media bucket and its own folder,
// as the portal does, so the runs must tell customers apart by folder, sender and sign-in name alone.
const HERALD = {
  tenant_id: '22222222-2222-4222-8222-222222222222',
  tenant_name: 'the-herald',
  publication_name: 'PLACEHOLDER Hérald & Co',
  tagline: 'PLACEHOLDER “tagline”',
  kind: 'REAL',
  host: 'app-t1',
  slot: 7,
  state_folder: 'Qm7rWk2sHn4d',
  media_folder: 'herald-media-opaque',
  media_bucket: 'branchleft-media-herald',
  image_digest: `sha256:${'a'.repeat(64)}`,
  mail_enabled: false,
  backups_enabled: false,
  media_mode: 's3',
  hostnames: ['the-herald.sites.publicpress.co.uk'],
};
const TRIBUNE = {
  ...HERALD,
  tenant_id: '33333333-3333-4333-8333-333333333333',
  tenant_name: 'the-tribune',
  publication_name: null,
  tagline: null,
  slot: 3,
  state_folder: 'Ab1Cd2Ef3Gh4',
  media_folder: 'tribune-media-opaque',
  hostnames: ['the-tribune.sites.publicpress.co.uk'],
};
// A mail-on customer: its mail goes through the host's spool, signed in as its own domain.
const MAILER = {
  ...HERALD,
  tenant_id: '44444444-4444-4444-8444-444444444444',
  tenant_name: 'the-mailer',
  slot: 9,
  state_folder: 'Zy9Xw8Vu7Ts6',
  media_folder: 'mailer-media-opaque',
  mail_enabled: true,
  hostnames: ['the-mailer.sites.publicpress.co.uk'],
};

// A mail-on customer on `gateway` media: its media is written into the shared shard, not a bucket of its own.
const GAZETTE = {
  ...HERALD,
  tenant_id: '66666666-6666-4666-8666-666666666666',
  tenant_name: 'the-gazette',
  slot: 5,
  state_folder: 'Gz5Qr6St7Uv8',
  media_folder: 'gazette-media-opaque',
  media_bucket: 'hel1-shard-01',
  media_mode: 'gateway',
  mail_enabled: true,
  hostnames: ['the-gazette.sites.publicpress.co.uk'],
};

const APPROVALS = [
  { approval_id: '55555555-5555-4555-8555-555555555551', tenant_id: HERALD.tenant_id },
  { approval_id: '55555555-5555-4555-8555-555555555552', tenant_id: TRIBUNE.tenant_id },
  { approval_id: '55555555-5555-4555-8555-555555555553', tenant_id: MAILER.tenant_id },
  { approval_id: '55555555-5555-4555-8555-555555555554', tenant_id: GAZETTE.tenant_id },
];
const ROWS = [HERALD, TRIBUNE, MAILER, GAZETTE];

const DATABASE = {
  host: '127.0.0.1',
  name: 'portal',
  user: 'LOGIN_PLACEHOLDER',
  passwordFile: '/SECRET_DIR_PLACEHOLDER/login',
  tls: 'off',
};

const CUSTOMER = {
  size: 'standard',
  databaseHost: '10.20.1.200',
  databasePort: 3306,
  s3Region: 'hel1',
  s3Endpoint: 'https://hel1.your-objectstorage.com',
  gatewayAddress: 'https://gateway.example.test',
  gatewayRegion: 'gateway-region',
  mediaAddress: 'https://media.example.test',
};

const KEY = '/CONTROLLER_PLACEHOLDER/entry_key';
const KNOWN = '/CONTROLLER_PLACEHOLDER/known_hosts';
/** What `ssh -G` prints for a hop configured as the entry is. */
const PINNED = [
  'stricthostkeychecking true',
  'batchmode yes',
  'identitiesonly yes',
  `userknownhostsfile ${KNOWN}`,
  'globalknownhostsfile /dev/null',
  `identityfile ${KEY}`,
];

let work: Workdir;
let dir: string;
let gateway: { readonly port: number; readonly caFile: string; readonly keyFile: string };
let gatewayServer: HttpsServer;
beforeEach(async () => {
  work = await Workdir.create();
  dir = work.dir;
  await mkdir(join(dir, 'hand-over'), { mode: 0o700 });
  gateway = await fakeGateway();
});
afterEach(async () => {
  await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  await work.remove();
});

/**
 * A stand-in for the storage gateway's admin listener, over HTTPS. The certificate and the controller's
 * signing key are made at run time, so no key is committed. A folder disable answers 200; a mint answers
 * 201 with a fresh key id and secret, as the gateway does.
 */
async function fakeGateway(): Promise<{ port: number; caFile: string; keyFile: string }> {
  const certPath = join(dir, 'gateway-cert.pem');
  const certKeyPath = join(dir, 'gateway-cert-key.pem');
  await execFile('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    certKeyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost',
  ]);
  const keyFile = join(dir, 'controller-ed25519.pem');
  const { privateKey } = generateKeyPairSync('ed25519');
  await writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await chmod(keyFile, 0o600);
  gatewayServer = createHttpsServer(
    { key: await readFile(certKeyPath), cert: await readFile(certPath) },
    (req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'POST' && /^\/folders\/[^/]+\/disable$/.test(req.url ?? '')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        if (req.method === 'POST' && req.url === '/credentials') {
          const keyId = `KEY${randomHex(13)}`;
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ keyId, secret: randomSecret() }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    }
  );
  await new Promise<void>((resolve) => gatewayServer.listen(0, 'localhost', resolve));
  return {
    port: (gatewayServer.address() as AddressInfo).port,
    caFile: certPath,
    keyFile,
  };
}

const randomHex = (n: number): string =>
  Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16).toUpperCase()).join('');
const randomSecret = (): string =>
  Array.from({ length: 43 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[
    Math.floor(Math.random() * 64)
  ]).join('');

/**
 * A stand-in for the ssh client that answers the app host's and the database host's verbs the way
 * the hosts do, keeping per-slot state in files so a later `status` sees what an earlier verb did.
 * Each payload is written beside it, so a test can read exactly what was sent.
 */
async function fakeSsh(): Promise<string> {
  await writeFile(join(dir, 'g.out'), `${PINNED.join('\n')}\n`);
  const program = join(dir, 'ssh');
  await writeFile(
    program,
    `#!/bin/sh
echo "$*" >> ${dir}/ssh-calls.log
if [ "$1" = "-G" ]; then cat ${dir}/g.out; exit 0; fi
for a in "$@"; do verb=$slug; slug=$a; done
flag() { if [ -f ${dir}/$1-$slug ]; then echo "$2=yes"; else echo "$2=no"; fi; }
case "$verb" in
  status)
    printf 'claimed-here=yes\\nuid=30000\\nport_a=40000\\nport_b=40001\\nport_health=40002\\nvolumes=yes\\n'
    flag secrets secrets; flag stack stack; flag enabled enabled; flag slot slot
    exit 0;;
  claim) exit 0;;
  secrets) cat > ${dir}/secrets-$slug.json; touch ${dir}/secrets-$slug; exit 0;;
  stack) cat > ${dir}/stack-$slug.json; touch ${dir}/stack-$slug; exit 0;;
  enable) touch ${dir}/enabled-$slug; exit 0;;
  key) cat > /dev/null; touch ${dir}/slot-$slug; exit 0;;
  owner) cat > ${dir}/owner-$slug.json; exit 0;;
  create-tenant-db)
    db=$(echo "$slug" | tr - _)
    printf 'database=ghost_%s\\nuser=ghost_%s@%%\\npassword=TESTPASSWORD0123456789abcdef\\n' "$db" "$db"
    exit 0;;
esac
exit 0
`
  );
  await chmod(program, 0o755);
  return program;
}

/** The portal's answers: the approvals by id, the register row by tenant id, and nothing else. */
function portal(): FakePool {
  return new FakePool((text, values) => {
    if (text.includes('count(')) return [{ n: APPROVALS.length }];
    if (text.includes('portal.approval')) {
      const found = APPROVALS.find((a) => a.approval_id === values?.[0]);
      return found === undefined
        ? []
        : [
            {
              ...found,
              approved_at: new Date('2026-12-04T10:00:00Z'),
              scopes: ['setup', 'web-address', 'first-deploy'],
            },
          ];
    }
    const row = ROWS.find((r) => r.tenant_id === values?.[0]);
    return row === undefined ? [] : [row];
  });
}

/** The deployment: the database source, the app host and database host over ssh, the rest the fake host. */
async function configFor(ssh: string): Promise<string> {
  await writeFile(
    join(dir, 'secrets.json'),
    JSON.stringify({
      template: 'GHOST_DB_PASSWORD=\nGHOST_OWNER_EMAIL=\n',
      literals: {},
    })
  );
  await writeFile(join(dir, 'stack.json'), '{}');
  await writeFile(
    join(dir, 'owners.json'),
    JSON.stringify({
      owners: [
        { tenantId: HERALD.tenant_id, address: 'owner-herald@example.test' },
        { tenantId: TRIBUNE.tenant_id, address: 'owner-tribune@example.test' },
        { tenantId: MAILER.tenant_id, address: 'owner-mailer@example.test' },
        { tenantId: GAZETTE.tenant_id, address: 'owner-gazette@example.test' },
      ],
    })
  );
  for (const f of ['secrets.json', 'stack.json', 'owners.json']) await chmod(join(dir, f), 0o600);
  const spec = { argv: [process.execPath, FAKE_HOST, dir], timeoutMs: 10_000 };
  return work.json('config.json', {
    stateFile: join(dir, 'state.jsonl'),
    source: 'database',
    database: DATABASE,
    hosts: Object.fromEntries(
      ['controller', 'storage-gateway', 'edge', 'dns', 'app-host'].map((name) => [name, spec])
    ),
    sshEntry: {
      keyFile: KEY,
      knownHostsFile: KNOWN,
      sshConfigFile: '/CONTROLLER_PLACEHOLDER/ssh_config',
      jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
      target: { user: 'tenant-entry', host: 'app1.example.test' },
      inputs: {
        secretsFile: join(dir, 'secrets.json'),
        stackFile: join(dir, 'stack.json'),
        ownersFile: join(dir, 'owners.json'),
      },
      sshProgram: ssh,
    },
    dbEntry: {
      target: { user: 'tenantdb', host: 'db1.example.test' },
      handOverDir: join(dir, 'hand-over'),
    },
    customerStack: CUSTOMER,
    storageGateway: {
      adminUrl: `https://localhost:${gateway.port}`,
      caFile: gateway.caFile,
      keyFile: gateway.keyFile,
      uploadCeilingMib: 128,
    },
    retry:{ maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
  });
}

async function runApproval(config: string, approvalId: string, pool: FakePool) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const env: Env = { PATH: process.env['PATH'] };
  const code = await runCli(['--config', config, '--approval-id', approvalId], {
    stdout: (l) => stdout.push(l),
    stderr: (l) => stderr.push(l),
    env,
    openDatabase: async () => ({ pool, close: async () => undefined }),
    tenantEntryInputs: (files, slotKeys) => new FileTenantEntryInputs(files, slotKeys),
  });
  const result = stdout[0] === undefined ? undefined : (JSON.parse(stdout[0]) as RunResult);
  return { code, stdout, stderr, result };
}

const readJson = async (name: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>;

/** The template of the secrets the host was sent: its names, as the host reads them. */
const sentTemplate = async (name: string): Promise<string> =>
  ((await readJson(name)) as { template: string }).template;

describe('a database customer is built from its own register row', () => {
  it("sends the second customer's stack and owner, with its own database, site address and label", async () => {
    const ssh = await fakeSsh();
    const config = await configFor(ssh);
    const outcome = await runApproval(config, '55555555-5555-4555-8555-555555555551', portal());

    expect(outcome.code).toBe(EXIT.complete);
    expect(outcome.result?.status).toBe('complete');
    expect(outcome.result?.ran).toEqual(
      expect.arrayContaining([
        expect.stringContaining('confirm-register-assignment'),
        expect.stringContaining('render-compose-file'),
        expect.stringContaining('create-owner-account'),
      ])
    );

    const stack = (await readJson('stack-app-t1-7.json')) as {
      size: string;
      mail: boolean;
      environment: Record<string, unknown>;
    };
    expect(stack.size).toBe('standard');
    expect(stack.mail).toBe(false);
    expect(stack.environment['url']).toBe('https://the-herald.sites.publicpress.co.uk');
    expect(stack.environment['database__connection__database']).toBe('ghost_app_t1_7');
    expect(stack.environment['database__connection__user']).toBe('ghost_app_t1_7');
    expect(stack.environment['storage__media__metricsTenant']).toBe('app-t1-7');
    expect(stack.environment['storage__media__wrappedConfig__bucket']).toBe(
      'branchleft-media-herald'
    );

    const owner = await readJson('owner-app-t1-7.json');
    expect(owner).toEqual({
      colour: 'a',
      name: 'the-herald',
      site_url: 'https://the-herald.sites.publicpress.co.uk',
      site_title: 'PLACEHOLDER Hérald & Co',
      tagline: 'PLACEHOLDER “tagline”',
    });
    // The customer's words go to the host and are in no result or event line.
    expect(JSON.stringify(outcome)).not.toContain('PLACEHOLDER');
  });

  it('gives two customers in the register their own database names, and never the other’s row', async () => {
    const ssh = await fakeSsh();
    const config = await configFor(ssh);
    const pool = portal();
    expect((await runApproval(config, '55555555-5555-4555-8555-555555555551', pool)).code).toBe(
      EXIT.complete
    );
    expect((await runApproval(config, '55555555-5555-4555-8555-555555555552', pool)).code).toBe(
      EXIT.complete
    );

    const herald = (await readJson('stack-app-t1-7.json')) as {
      environment: Record<string, unknown>;
    };
    const tribune = (await readJson('stack-app-t1-3.json')) as {
      environment: Record<string, unknown>;
    };
    expect(herald.environment['database__connection__database']).toBe('ghost_app_t1_7');
    expect(tribune.environment['database__connection__database']).toBe('ghost_app_t1_3');
    expect(herald.environment['url']).toBe('https://the-herald.sites.publicpress.co.uk');
    expect(tribune.environment['url']).toBe('https://the-tribune.sites.publicpress.co.uk');
    expect(tribune.environment['storage__media__metricsTenant']).toBe('app-t1-3');
    // A row with no words of its own: titled with the slug, and no tagline key is sent.
    expect(await readJson('owner-app-t1-3.json')).toEqual({
      colour: 'a',
      name: 'the-tribune',
      site_url: 'https://the-tribune.sites.publicpress.co.uk',
      site_title: 'the-tribune',
    });
  });

  it('gives two customers on the one shared bucket their own folder and sender, and sends each its own secrets template', async () => {
    const ssh = await fakeSsh();
    const config = await configFor(ssh);
    const pool = portal();
    expect((await runApproval(config, '55555555-5555-4555-8555-555555555551', pool)).code).toBe(
      EXIT.complete
    );
    expect((await runApproval(config, '55555555-5555-4555-8555-555555555552', pool)).code).toBe(
      EXIT.complete
    );

    const herald = (await readJson('stack-app-t1-7.json')) as {
      environment: Record<string, unknown>;
    };
    const tribune = (await readJson('stack-app-t1-3.json')) as {
      environment: Record<string, unknown>;
    };
    for (const env of [herald.environment, tribune.environment]) {
      expect(env['storage__media__wrappedConfig__bucket']).toBe('branchleft-media-herald');
    }
    expect(herald.environment['storage__media__wrappedConfig__tenantPrefix']).toBe(
      'herald-media-opaque'
    );
    expect(tribune.environment['storage__media__wrappedConfig__tenantPrefix']).toBe(
      'tribune-media-opaque'
    );
    expect(herald.environment['mail__from']).not.toBe(tribune.environment['mail__from']);

    // The template is what the host is sent: the shared-store pair for each of these s3 customers.
    const heraldTemplate = await sentTemplate('secrets-app-t1-7.json');
    const tribuneTemplate = await sentTemplate('secrets-app-t1-3.json');
    expect(heraldTemplate).toMatch(/^GHOST_S3_ACCESS_KEY_ID=$/m);
    expect(heraldTemplate).not.toMatch(/GHOST_STORAGE_GATEWAY_/);
    expect(tribuneTemplate).toMatch(/^GHOST_S3_SECRET_ACCESS_KEY=$/m);
  });

  it('builds a mail-on customer end to end: its mail goes through the host spool, signed in as its own domain, with the bulk key named', async () => {
    const ssh = await fakeSsh();
    const config = await configFor(ssh);
    const outcome = await runApproval(config, '55555555-5555-4555-8555-555555555553', portal());

    expect(outcome.code).toBe(EXIT.complete);
    const stack = (await readJson('stack-app-t1-9.json')) as {
      mail: boolean;
      environment: Record<string, unknown>;
    };
    expect(stack.mail).toBe(true);
    expect(stack.environment['mail__options__host']).toBe('mail-spool');
    expect(stack.environment['mail__options__auth__user']).toBe(
      'the-mailer.sites.publicpress.co.uk'
    );
    expect(stack.environment['mail__from']).toBe('hello@the-mailer.sites.publicpress.co.uk');
    expect(stack.environment['mail__options__auth__pass']).toEqual({
      secret: 'GHOST_BULK_EMAIL_API_KEY',
    });

    expect(await sentTemplate('secrets-app-t1-9.json')).toMatch(/^GHOST_BULK_EMAIL_API_KEY=$/m);
  });
});

describe('two mail-on customers on different media never share their settings', () => {
  it("keeps each customer's mail sender, sign-in and media keys to its own stack", async () => {
    const ssh = await fakeSsh();
    const config = await configFor(ssh);
    const pool = portal();
    expect((await runApproval(config, '55555555-5555-4555-8555-555555555553', pool)).code).toBe(
      EXIT.complete
    );
    expect((await runApproval(config, '55555555-5555-4555-8555-555555555554', pool)).code).toBe(
      EXIT.complete
    );

    const mailer = (await readJson('stack-app-t1-9.json')) as {
      mail: boolean;
      environment: Record<string, unknown>;
    };
    const gazette = (await readJson('stack-app-t1-5.json')) as {
      mail: boolean;
      environment: Record<string, unknown>;
    };
    expect(mailer.mail).toBe(true);
    expect(gazette.mail).toBe(true);

    // Mail: each sender and sign-in is its own site's domain.
    expect(mailer.environment['mail__from']).toBe('hello@the-mailer.sites.publicpress.co.uk');
    expect(gazette.environment['mail__from']).toBe('hello@the-gazette.sites.publicpress.co.uk');
    expect(mailer.environment['mail__options__auth__user']).toBe(
      'the-mailer.sites.publicpress.co.uk'
    );
    expect(gazette.environment['mail__options__auth__user']).toBe(
      'the-gazette.sites.publicpress.co.uk'
    );

    // Media: the s3 customer writes its own bucket through the shared store; the gateway customer writes the shard.
    expect(mailer.environment['storage__media__wrappedConfig__bucket']).toBe(
      'branchleft-media-herald'
    );
    expect(mailer.environment['storage__media__wrappedConfig__endpoint']).toBe(
      CUSTOMER.s3Endpoint
    );
    expect(gazette.environment['storage__media__wrappedConfig__bucket']).toBe('hel1-shard-01');
    expect(gazette.environment['storage__media__wrappedConfig__endpoint']).toBe(
      CUSTOMER.gatewayAddress
    );
    expect(gazette.environment['storage__media__wrappedConfig__cdnUrl']).toBe(
      CUSTOMER.mediaAddress
    );
    expect(mailer.environment['storage__media__wrappedConfig__tenantPrefix']).toBe(
      'mailer-media-opaque'
    );
    expect(gazette.environment['storage__media__wrappedConfig__tenantPrefix']).toBe(
      'gazette-media-opaque'
    );

    // Nothing of one customer appears in the other's stack.
    const mailerText = JSON.stringify(mailer);
    const gazetteText = JSON.stringify(gazette);
    for (const v of ['the-gazette', 'gazette-media-opaque', 'hel1-shard-01', 'gateway.example.test']) {
      expect(mailerText).not.toContain(v);
    }
    for (const v of ['the-mailer', 'mailer-media-opaque', 'branchleft-media-herald', 'hel1.your-objectstorage.com']) {
      expect(gazetteText).not.toContain(v);
    }

    // Keys: each template names only its own media pair, and both name the one bulk-mail key.
    const mailerTemplate = await sentTemplate('secrets-app-t1-9.json');
    const gazetteTemplate = await sentTemplate('secrets-app-t1-5.json');
    expect(mailerTemplate).toMatch(/^GHOST_S3_ACCESS_KEY_ID=$/m);
    expect(mailerTemplate).not.toMatch(/GHOST_STORAGE_GATEWAY_/);
    expect(gazetteTemplate).toMatch(/^GHOST_STORAGE_GATEWAY_KEY_ID=$/m);
    expect(gazetteTemplate).toMatch(/^GHOST_STORAGE_GATEWAY_SECRET=$/m);
    expect(gazetteTemplate).not.toMatch(/GHOST_S3_/);
    for (const t of [mailerTemplate, gazetteTemplate]) {
      expect(t).toMatch(/^GHOST_BULK_EMAIL_API_KEY=$/m);
    }
  });
});
