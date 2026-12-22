import { execFile as execFileCb } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { promisify } from 'node:util';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  composeHostPorts,
  executeOnboarding,
  parseRunConfig,
  planOnboarding,
  type RegisterEntry,
  type SlotKeys,
} from '../../src/index.js';

const execFile = promisify(execFileCb);
import { FileGatewayHandOver, tenantOf, type GatewayHandOver } from '../../src/gatewayHandOver.js';
import { GeneratedTenantEntryInputs, PLACEHOLDER_PREFIX } from '../../src/generatedSecrets.js';
import type { DatabaseHandOver } from '../../src/dbHandOver.js';
import { PermanentStepError } from '../../src/errors.js';
import type { StepRequest } from '../../src/executePorts.js';
import {
  StorageGatewayAdmin,
  type AdminWire,
  type AdminWireRequest,
} from '../../src/storageGatewayAdmin.js';
import { MINT_STEP, StorageGatewayHost } from '../../src/storageGatewayHost.js';
import { httpsWire, MAX_ANSWER_BYTES } from '../../src/storageGatewayAdmin.js';
import { PermanentStepError as Permanent } from '../../src/errors.js';
import { buildSteps } from '../../src/plan.js';
import {
  StatusClaims,
  type SlugStatus,
  type TenantEntryInputs,
} from '../../src/tenantEntryHost.js';
import { APPROVAL, ENTRY, MemoryStore, World } from '../support/doubles.js';
// The real gateway admin code, imported from its own source: its listener, its signature check
// and its routing. Only its credential store is a double (see the test's `MemoryCredentialStore`),
// because the SQLite store needs packages this package does not install.
import { createAdminHandler } from '../../../storage-gateway/src/admin-listener.js';
import { createAdminInterface } from '../../../storage-gateway/src/credentials/admin.js';
import {
  createInMemoryNonceStore,
  publicKeyFromRaw,
} from '../../../storage-gateway/src/credentials/adminAuth.js';
import { deriveTenantSecret } from '../../../storage-gateway/src/credentials/derive.js';
import { MasterSecret } from '../../../storage-gateway/src/credentials/masterSecret.js';

const BUCKET = 'shard-one';
const TENANT = `tenant-${randomBytes(6).toString('hex')}`;
const FOLDER = `folder-${randomBytes(12).toString('hex')}`;
const DB_PASSWORD = randomBytes(18).toString('base64url');

/** Every credential the test's gateway has issued, as the store holds it. */
interface Row {
  keyId: string;
  folder: string;
  bucket: string;
  state: 'active' | 'disabled';
  createdAt: string;
  uploadCeilingMib?: number;
  disabledAt: string | null;
}

/** The store interface the gateway's admin code needs (`Pick` of its SQLite store), in memory. */
class MemoryCredentialStore {
  readonly rows = new Map<string, Row>();
  insert(c: {
    keyId: string;
    folder: string;
    bucket: string;
    createdAt: string;
    uploadCeilingMib?: number;
  }): { ok: true; credential: Row } | { ok: false; reason: string } {
    if (this.rows.has(c.keyId)) return { ok: false, reason: 'key-id-taken' };
    if (this.listByFolder(c.folder).some((r) => r.state === 'active')) {
      return { ok: false, reason: 'folder-has-active-credential' };
    }
    const row: Row = { ...c, state: 'active', disabledAt: null };
    this.rows.set(c.keyId, row);
    return { ok: true, credential: row };
  }
  get(keyId: string): Row | undefined {
    return this.rows.get(keyId);
  }
  disable(keyId: string, at: string): 'disabled' | 'not-active' | 'unknown' {
    const row = this.rows.get(keyId);
    if (row === undefined) return 'unknown';
    if (row.state !== 'active') return 'not-active';
    row.state = 'disabled';
    row.disabledAt = at;
    return 'disabled';
  }
  disableFolder(folder: string, at: string): number {
    let changed = 0;
    for (const row of this.listByFolder(folder)) {
      if (this.disable(row.keyId, at) === 'disabled') changed += 1;
    }
    return changed;
  }
  listByFolder(folder: string): Row[] {
    return [...this.rows.values()].filter((r) => r.folder === folder);
  }
  activeFor(folder: string): Row[] {
    return this.listByFolder(folder).filter((r) => r.state === 'active');
  }
}

/** A gateway customer's row: a real bucket and folder, as the gateway accepts them. */
const gatewayEntry = (): RegisterEntry => ({ ...ENTRY, mediaBucket: BUCKET, mediaFolder: FOLDER });

/** The controller's own Ed25519 key, made here and written to a private file the host reads by path. */
const controller = generateKeyPairSync('ed25519');
const erasure = generateKeyPairSync('ed25519');
const MASTER = MasterSecret.fromBytes(randomBytes(32));

let dir: string;
let keyFile: string;
let store: MemoryCredentialStore;
let server: Server;
let port: number;
const wireLog: string[] = [];

/** A wire that sends each request to the gateway's real admin listener, over loopback HTTP. */
const loopbackWire: AdminWire = {
  send: (req: AdminWireRequest) =>
    new Promise((resolve, reject) => {
      wireLog.push(`${req.method} ${req.path}`);
      const out = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: req.method,
          path: req.path,
          headers: { ...req.headers, 'content-length': String(req.body.length) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
          );
        }
      );
      out.on('error', reject);
      out.end(req.body);
    }),
};

/** The gateway's real admin handler, over the test's credential store and controller key. */
function gatewayHandler() {
  return createAdminHandler(
    createAdminInterface({
      auth: {
        callerKeys: {
          'provisioning-controller': publicKeyFromRaw(
            Buffer.from(controller.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
          ),
          'erasure-job': publicKeyFromRaw(
            Buffer.from(erasure.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
          ),
        },
        replayWindowSeconds: 300,
        nonces: createInMemoryNonceStore(),
        processStartSeconds: Math.floor(Date.now() / 1000) - 3600,
        nowMs: () => Date.now(),
      },
      store: store as never,
      master: MASTER,
      logger: { admin: () => undefined },
    })
  );
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gateway-mint-'));
  chmodSync(dir, 0o700);
  keyFile = join(dir, 'controller.pem');
  writeFileSync(keyFile, controller.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  chmodSync(keyFile, 0o600);
  store = new MemoryCredentialStore();
  wireLog.length = 0;
  const handler = gatewayHandler();
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function hostWith(
  handOver: GatewayHandOver,
  wire: AdminWire = loopbackWire,
  appHost: Pick<StatusClaims, 'statusOf'> = appHostSaying(UNCLAIMED)
): StorageGatewayHost {
  const admin = new StorageGatewayAdmin({
    wire,
    keyFile,
    now: () => Date.now(),
    nonce: () => randomBytes(16).toString('base64url'),
  });
  return new StorageGatewayHost({ admin, handOver, uploadCeilingMib: 5, appHost });
}

const SLOT = 'slot-one';

function mintRequest(): StepRequest {
  return {
    key: `${TENANT}/mint-media-credential`,
    id: 'mint-media-credential',
    idempotencyKey: `${TENANT}/mint-media-credential@test`,
    inputs: { bucket: BUCKET, prefix: FOLDER, slot: SLOT },
  };
}

/** The app host's `status` answer for a slot it never claimed. */
const UNCLAIMED: SlugStatus = {
  claimed: false,
  claim: null,
  volumes: false,
  secrets: false,
  stack: false,
  enabled: false,
  slot: false,
};

/** Claimed, its volumes made, and no secrets file yet. */
const CLAIMED_NO_SECRETS: SlugStatus = {
  ...UNCLAIMED,
  claimed: true,
  claim: { uid: 20001, portA: 20001, portB: 20002, portHealth: 20003 },
  volumes: true,
};

/** Claimed with its secrets file in place: the site already has its secrets. */
const HAS_SECRETS: SlugStatus = {
  ...CLAIMED_NO_SECRETS,
  secrets: true,
  stack: true,
  enabled: true,
  slot: true,
};

/** A stand-in for the app host's status reader: records each slot asked about, answers as given. */
function appHostSaying(
  answer: SlugStatus | Error
): Pick<StatusClaims, 'statusOf'> & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    statusOf: async (slot: string): Promise<SlugStatus> => {
      asked.push(slot);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

/** The app host is down on its first answer and answers as given from then on. */
function appHostDownThenAnswering(
  answer: SlugStatus
): Pick<StatusClaims, 'statusOf'> & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    statusOf: async (slot: string): Promise<SlugStatus> => {
      asked.push(slot);
      if (asked.length === 1) throw new Error('the app host did not answer');
      return answer;
    },
  };
}

/** A hand-over that already holds the tenant's copy. */
function heldHandOver(): GatewayHandOver {
  return {
    has: async () => true,
    read: async () => undefined,
    store: async () => {
      throw new Error('not used');
    },
    discard: async () => {
      throw new Error('not used');
    },
  };
}

/** The key the site already has in the folder, as the gateway's store holds it before a mint. */
const EXISTING = 'EXISTINGKEY00000001';
function seedActiveKey(): void {
  const r = store.insert({
    keyId: EXISTING,
    folder: FOLDER,
    bucket: BUCKET,
    createdAt: '2026-01-01T00:00:00Z',
    uploadCeilingMib: 5,
  });
  expect(r.ok).toBe(true);
}

/** What a run threw, or a failure if it did not throw. */
async function thrownBy(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (e) {
    return e;
  }
  throw new Error('the step was expected to fail, and it did not');
}

function renderRequest(): StepRequest {
  return {
    key: `${TENANT}/render-host-secrets`,
    id: 'render-host-secrets',
    idempotencyKey: `${TENANT}/render-host-secrets@test`,
    inputs: { slot: 'slot-one' },
  };
}

/** The base inputs a secrets template comes from: the template and no literal. */
function baseInputs(template: string): TenantEntryInputs {
  return {
    secrets: async () => ({ template, values: {} }),
    stack: async () => {
      throw new Error('not used');
    },
    owner: async () => {
      throw new Error('not used');
    },
    deployKey: async () => {
      throw new Error('not used');
    },
  } as unknown as TenantEntryInputs;
}

/** A database hand-over that holds the one password this test's database has. */
const databaseHandOver: DatabaseHandOver = {
  has: async () => true,
  store: async () => undefined,
  read: async () => DB_PASSWORD,
  discard: async () => undefined,
};

const TEMPLATE =
  'GHOST_DB_PASSWORD=\nGHOST_STORAGE_GATEWAY_KEY_ID=\nGHOST_STORAGE_GATEWAY_SECRET=\n';
const S3_TEMPLATE = 'GHOST_DB_PASSWORD=\nGHOST_S3_ACCESS_KEY_ID=\nGHOST_S3_SECRET_ACCESS_KEY=\n';

describe('mint-media-credential: a mint reaches the site secrets', () => {
  it('the gateway key the site receives is the one minted, and no random value stands in', async () => {
    const dirHandOver = new FileGatewayHandOver(dir);
    await hostWith(dirHandOver).run(mintRequest());

    const active = store.activeFor(FOLDER);
    expect(active).toHaveLength(1);
    const held = await dirHandOver.read(TENANT);
    expect(held?.keyId).toBe(active[0]?.keyId);
    // The gateway derives the secret from the master secret; the host holds the answer's copy.
    expect(held?.secret).toBe(deriveTenantSecret(MASTER, held!.keyId));

    const sentinel = 'RANDOM-SENTINEL-MUST-NOT-REACH-A-SITE';
    const generated = new GeneratedTenantEntryInputs(
      baseInputs(TEMPLATE),
      databaseHandOver,
      () => sentinel,
      undefined,
      dirHandOver
    );
    const { values } = await generated.secrets(renderRequest());
    expect(values['GHOST_STORAGE_GATEWAY_KEY_ID']).toBe(held!.keyId);
    expect(values['GHOST_STORAGE_GATEWAY_SECRET']).toBe(held!.secret);
    expect(Object.values(values)).not.toContain(sentinel);
  });
});

describe('mint-media-credential: a lost answer', () => {
  it('a run that died between the mint and the hand-over leaves exactly one live key', async () => {
    const real = new FileGatewayHandOver(dir);
    let dying = true;
    const dyingHandOver: GatewayHandOver = {
      has: (t) => real.has(t),
      read: (t) => real.read(t),
      discard: (t) => real.discard(t),
      store: async (t, credential) => {
        if (dying) throw new Error('the process died here');
        await real.store(t, credential);
      },
    };
    await expect(hostWith(dyingHandOver).run(mintRequest())).rejects.toThrow(
      'the process died here'
    );
    expect(store.activeFor(FOLDER)).toHaveLength(1);
    expect(await real.has(TENANT)).toBe(false);

    dying = false;
    await hostWith(dyingHandOver).run(mintRequest());
    const active = store.activeFor(FOLDER);
    expect(active).toHaveLength(1);
    expect((await real.read(TENANT))?.keyId).toBe(active[0]?.keyId);
  });

  it('a second run with the hand-over present mints nothing and disables nothing', async () => {
    const handOver = new FileGatewayHandOver(dir);
    await hostWith(handOver).run(mintRequest());
    const before = wireLog.length;
    await hostWith(handOver).run(mintRequest());
    expect(wireLog.slice(before)).toEqual([]);
    expect(store.activeFor(FOLDER)).toHaveLength(1);
  });
});

describe('mint-media-credential: a completed step is not run again', () => {
  it('a second run of the plan sends nothing to the gateway for a completed mint', async () => {
    const world = new World();
    world.entry = gatewayEntry();
    const handOver = new FileGatewayHandOver(dir);
    const base = world.ports();
    const host = hostWith(handOver);
    const ports = { ...base, hosts: { ...base.hosts, 'storage-gateway': host } };

    const first = await executeOnboarding(APPROVAL.approvalId, ports);
    expect(first.status).toBe('complete');
    expect(store.activeFor(world.entry.mediaFolder)).toHaveLength(1);

    const before = wireLog.length;
    const second = await executeOnboarding(APPROVAL.approvalId, ports);
    expect(second.status).toBe('complete');
    expect(second.skipped).toContain(`${ENTRY.tenantId}/mint-media-credential`);
    expect(wireLog.slice(before)).toEqual([]);
  });
});

describe('mint-media-credential: an s3 customer', () => {
  it('its mint is not applicable, and its secrets are the same placeholders as before', async () => {
    const world = new World();
    world.entry = { ...ENTRY, mediaMode: 's3' } as RegisterEntry;
    const handOver = new FileGatewayHandOver(dir);
    const base = world.ports();
    const ports = { ...base, hosts: { ...base.hosts, 'storage-gateway': hostWith(handOver) } };
    const run = await executeOnboarding(APPROVAL.approvalId, ports);
    expect(run.notApplicable).toContain(`${ENTRY.tenantId}/mint-media-credential`);
    expect(wireLog).toEqual([]);

    let n = 0;
    const counting = () => `r${++n}`;
    const withGateway = await new GeneratedTenantEntryInputs(
      baseInputs(S3_TEMPLATE),
      databaseHandOver,
      counting,
      undefined,
      handOver
    ).secrets(renderRequest());
    n = 0;
    const withoutGateway = await new GeneratedTenantEntryInputs(
      baseInputs(S3_TEMPLATE),
      databaseHandOver,
      counting
    ).secrets(renderRequest());
    expect(withGateway).toEqual(withoutGateway);
    expect(withGateway.values).toEqual({
      GHOST_DB_PASSWORD: DB_PASSWORD,
      GHOST_S3_ACCESS_KEY_ID: `${PLACEHOLDER_PREFIX}r1`,
      GHOST_S3_SECRET_ACCESS_KEY: `${PLACEHOLDER_PREFIX}r2`,
    });
  });
});

describe('mint-media-credential: refusals by name', () => {
  it('a gateway key the hand-over does not hold is refused by name, never filled', async () => {
    const generated = new GeneratedTenantEntryInputs(
      baseInputs(TEMPLATE),
      databaseHandOver,
      () => 'RANDOM',
      undefined,
      new FileGatewayHandOver(dir)
    );
    await expect(generated.secrets(renderRequest())).rejects.toThrow(
      /GHOST_STORAGE_GATEWAY_KEY_ID|gateway/
    );
  });

  it('a gateway key in the base literals is refused, as for the database password', async () => {
    const base = {
      ...baseInputs(TEMPLATE),
      secrets: async () => ({
        template: TEMPLATE,
        values: { GHOST_STORAGE_GATEWAY_SECRET: 'literal-value' },
      }),
    } as unknown as TenantEntryInputs;
    const generated = new GeneratedTenantEntryInputs(
      base,
      databaseHandOver,
      () => 'RANDOM',
      undefined,
      new FileGatewayHandOver(dir)
    );
    await expect(generated.secrets(renderRequest())).rejects.toBeInstanceOf(PermanentStepError);
  });
});

describe('mint-media-credential: nothing secret in any output', () => {
  it('no log line, error text, state record or call holds the secret', async () => {
    const written: string[] = [];
    const out = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      });
    const err = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      });
    try {
      const world = new World();
      world.entry = gatewayEntry();
      const real = new FileGatewayHandOver(dir);
      let crashing = true;
      const crashyHandOver: GatewayHandOver = {
        has: (t) => real.has(t),
        read: (t) => real.read(t),
        discard: (t) => real.discard(t),
        store: async (t, credential) => {
          if (crashing) throw new Error('disk full while holding the copy');
          await real.store(t, credential);
        },
      };
      const base = world.ports();
      const ports = {
        ...base,
        hosts: { ...base.hosts, 'storage-gateway': hostWith(crashyHandOver) },
      };

      const failed = await executeOnboarding(APPROVAL.approvalId, ports);
      expect(failed.status).toBe('stopped');
      crashing = false;
      const done = await executeOnboarding(APPROVAL.approvalId, ports);
      expect(done.status).toBe('complete');

      const secret = (await real.read(ENTRY.tenantId))!.secret;
      expect(secret.length).toBe(43);
      const captured = [
        ...written,
        JSON.stringify(world.state.records),
        JSON.stringify(world.events),
        JSON.stringify(world.calls),
        JSON.stringify(failed),
        JSON.stringify(done),
      ].join('\n');
      expect(captured).not.toContain(secret);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

describe('tenantOf', () => {
  it('reads the tenant from the step key and refuses a key of another step', () => {
    expect(tenantOf(mintRequest())).toBe(TENANT);
    expect(() => tenantOf({ ...mintRequest(), key: `${TENANT}/render-host-secrets` })).toThrow(
      PermanentStepError
    );
  });
});

// The configured chain: a configuration read by parseRunConfig, composed by composeHostPorts, and a
// mint over real HTTPS to the gateway's listener, trusting only the configured CA.
describe('the configured chain: a parsed configuration reaches a mint at the gateway', () => {
  const KEY_PATH = '/etc/controller/entry_key';
  const KNOWN = '/etc/controller/known_hosts';
  const PINNED = [
    'stricthostkeychecking true',
    'batchmode yes',
    'identitiesonly yes',
    `userknownhostsfile ${KNOWN}`,
    'globalknownhostsfile /dev/null',
    `identityfile ${KEY_PATH}`,
  ];

  it('mints through the configured section, and holds the copy where the step reads it', async () => {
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
    const https = createHttpsServer(
      { key: readFileSync(certKeyPath), cert: readFileSync(certPath) },
      gatewayHandler()
    );
    await new Promise<void>((resolve) => https.listen(0, 'localhost', resolve));
    const gatewayPort = (https.address() as AddressInfo).port;
    try {
      const handOverDir = join(dir, 'hand-over');
      mkdirSync(handOverDir, { mode: 0o700 });
      chmodSync(handOverDir, 0o700);
      const sshProgram = join(dir, 'ssh');
      writeFileSync(
        sshProgram,
        `#!/bin/sh\nif [ "$1" = "-G" ]; then printf '%s\\n' ${PINNED.map((l) => `'${l}'`).join(' ')}; fi\ncase " $* " in *" status "*) printf 'claimed-here=no\\n' ;; esac\nexit 0\n`
      );
      chmodSync(sshProgram, 0o755);

      const config = parseRunConfig({
        stateFile: join(dir, 'state.jsonl'),
        approvalsFile: join(dir, 'approvals.json'),
        registerFile: join(dir, 'register.json'),
        hosts: {},
        sshEntry: {
          keyFile: KEY_PATH,
          knownHostsFile: KNOWN,
          sshConfigFile: '/etc/controller/ssh_config',
          jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
          target: { user: 'tenant-entry', host: 'app1.example.test' },
          inputs: {
            secretsFile: '/etc/controller/secrets.json',
            stackFile: '/etc/controller/stack.json',
          },
          sshProgram,
        },
        dbEntry: {
          target: { user: 'tenantdb', host: 'db1.example.test' },
          handOverDir,
        },
        storageGateway: {
          adminUrl: `https://localhost:${gatewayPort}`,
          caFile: certPath,
          keyFile,
          uploadCeilingMib: 5,
        },
      });
      const inputs = {} as TenantEntryInputs;
      const keys = {} as SlotKeys;
      const hosts = await composeHostPorts(
        config,
        { PATH: '/usr/bin:/bin' },
        {
          tenantEntryInputs: inputs,
          slotKeys: keys,
        }
      );
      expect(hosts['storage-gateway']).toBeInstanceOf(StorageGatewayHost);

      await hosts['storage-gateway'].run(mintRequest());

      const active = store.activeFor(FOLDER);
      expect(active).toHaveLength(1);
      const held = await new FileGatewayHandOver(handOverDir).read(TENANT);
      expect(held?.keyId).toBe(active[0]?.keyId);
      expect(held?.secret).toBe(deriveTenantSecret(MASTER, held!.keyId));
    } finally {
      await new Promise<void>((resolve) => https.close(() => resolve()));
    }
  });

  it('asks the app host over the ssh transport it was given, and a site with its secrets is done with nothing sent', async () => {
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
    const https = createHttpsServer(
      { key: readFileSync(certKeyPath), cert: readFileSync(certPath) },
      gatewayHandler()
    );
    await new Promise<void>((resolve) => https.listen(0, 'localhost', resolve));
    const gatewayPort = (https.address() as AddressInfo).port;
    try {
      const handOverDir = join(dir, 'hand-over');
      mkdirSync(handOverDir, { mode: 0o700 });
      chmodSync(handOverDir, 0o700);
      // The fake ssh logs every argument list it is run with, and answers `status` as a site with its secrets.
      const argvLog = join(dir, 'ssh-argv.log');
      const sshProgram = join(dir, 'ssh');
      writeFileSync(
        sshProgram,
        `#!/bin/sh\necho "$*" >> ${argvLog}\nif [ "$1" = "-G" ]; then printf '%s\\n' ${PINNED.map((l) => `'${l}'`).join(' ')}; fi\ncase " $* " in *" status "*) printf 'claimed-here=yes\\nuid=20001\\nport_a=20001\\nport_b=20002\\nport_health=20003\\nvolumes=yes\\nsecrets=yes\\nstack=yes\\nenabled=yes\\nslot=yes\\n' ;; esac\nexit 0\n`
      );
      chmodSync(sshProgram, 0o755);

      const config = parseRunConfig({
        stateFile: join(dir, 'state.jsonl'),
        approvalsFile: join(dir, 'approvals.json'),
        registerFile: join(dir, 'register.json'),
        hosts: {},
        sshEntry: {
          keyFile: KEY_PATH,
          knownHostsFile: KNOWN,
          sshConfigFile: '/etc/controller/ssh_config',
          jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
          target: { user: 'tenant-entry', host: 'app1.example.test' },
          inputs: {
            secretsFile: '/etc/controller/secrets.json',
            stackFile: '/etc/controller/stack.json',
          },
          sshProgram,
        },
        dbEntry: {
          target: { user: 'tenantdb', host: 'db1.example.test' },
          handOverDir,
        },
        storageGateway: {
          adminUrl: `https://localhost:${gatewayPort}`,
          caFile: certPath,
          keyFile,
          uploadCeilingMib: 5,
        },
      });
      seedActiveKey();
      const hosts = await composeHostPorts(
        config,
        { PATH: '/usr/bin:/bin' },
        { tenantEntryInputs: {} as TenantEntryInputs, slotKeys: {} as SlotKeys }
      );
      await expect(hosts['storage-gateway'].run(mintRequest())).resolves.toBeUndefined();

      // The question went over the ssh transport, for this slot.
      expect(readFileSync(argvLog, 'utf8')).toContain(`status ${SLOT}`);
      // Nothing was disabled or minted at the gateway.
      expect(store.get(EXISTING)?.state).toBe('active');
      expect(store.activeFor(FOLDER).map((r) => r.keyId)).toEqual([EXISTING]);
    } finally {
      await new Promise<void>((resolve) => https.close(() => resolve()));
    }
  });
});

// The HTTPS wire: its CA file is read through the trusted-file check, and an answer is capped.
describe('the HTTPS wire to the gateway', () => {
  async function servingCert(answerBytes: number) {
    const certPath = join(dir, 'wire-cert.pem');
    const certKeyPath = join(dir, 'wire-cert-key.pem');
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
    const https = createHttpsServer(
      { key: readFileSync(certKeyPath), cert: readFileSync(certPath) },
      (_req, res) => {
        res.writeHead(200);
        res.end('x'.repeat(answerBytes));
      }
    );
    await new Promise<void>((resolve) => https.listen(0, 'localhost', resolve));
    const url = new URL(`https://localhost:${(https.address() as AddressInfo).port}`);
    return { https, certPath, url };
  }

  const request = {
    method: 'POST' as const,
    path: '/credentials',
    headers: {},
    body: Buffer.alloc(0),
  };

  it('refuses a CA file that others can write, by name, and sends nothing', async () => {
    const { https, certPath, url } = await servingCert(10);
    try {
      chmodSync(certPath, 0o666);
      const failure = await httpsWire(url, certPath)
        .send(request)
        .catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Permanent);
      expect((failure as Error).message).toContain('other users can write it');
    } finally {
      await new Promise<void>((resolve) => https.close(() => resolve()));
    }
  });

  it('refuses a CA file that is empty or holds no certificate, by name, before any request', async () => {
    const { https, url } = await servingCert(10);
    let hits = 0;
    https.on('request', () => {
      hits += 1;
    });
    const empty = join(dir, 'empty-ca.pem');
    const notCert = join(dir, 'not-a-cert-ca.pem');
    writeFileSync(empty, '');
    writeFileSync(notCert, 'this is not a certificate\n');
    chmodSync(empty, 0o644);
    chmodSync(notCert, 0o644);
    try {
      for (const file of [empty, notCert]) {
        const failure = await httpsWire(url, file)
          .send(request)
          .catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(Permanent);
        expect((failure as Error).message).toContain('holds no certificate');
      }
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => https.close(() => resolve()));
    }
  });

  it('refuses an answer larger than the cap', async () => {
    const { https, certPath, url } = await servingCert(MAX_ANSWER_BYTES + 1024);
    try {
      chmodSync(certPath, 0o644);
      await expect(httpsWire(url, certPath).send(request)).rejects.toThrow(/too large/);
    } finally {
      await new Promise<void>((resolve) => https.close(() => resolve()));
    }
  });
});

// Before a mint disables or makes anything, the app host is asked whether the site already has its
// secrets. A site that has them is refused: its new key would never reach it.
describe('mint-media-credential: the app host is asked before any key is disabled', () => {
  it('a copy the controller holds: the step is done, and neither the host is asked nor the gateway sent to', async () => {
    seedActiveKey();
    const appHost = appHostSaying(HAS_SECRETS);
    await hostWith(heldHandOver(), loopbackWire, appHost).run(mintRequest());
    expect(appHost.asked).toEqual([]);
    expect(wireLog).toEqual([]);
    expect(store.activeFor(FOLDER).map((r) => r.keyId)).toEqual([EXISTING]);
  });

  it('no copy held and the host has the secrets: the step is done, and nothing is minted, disabled or sent', async () => {
    seedActiveKey();
    const appHost = appHostSaying(HAS_SECRETS);
    await expect(
      hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).run(mintRequest())
    ).resolves.toBeUndefined();
    expect(appHost.asked).toEqual([SLOT]);
    expect(wireLog).toEqual([]);
    expect(store.activeFor(FOLDER).map((r) => r.keyId)).toEqual([EXISTING]);
  });

  it('the same when the host reply is read by the real reader', async () => {
    seedActiveKey();
    await expect(
      hostWith(new FileGatewayHandOver(dir), loopbackWire, readerReplying(HAS_SECRETS_LINES)).run(
        mintRequest()
      )
    ).resolves.toBeUndefined();
    expect(wireLog).toEqual([]);
    expect(store.activeFor(FOLDER).map((r) => r.keyId)).toEqual([EXISTING]);
  });

  it.each([
    ['never claimed', UNCLAIMED],
    ['claimed, with no secrets yet', CLAIMED_NO_SECRETS],
  ])(
    'no copy held and no secrets on the host (%s): the mint goes on as before',
    async (_, answer) => {
      seedActiveKey();
      const handOver = new FileGatewayHandOver(dir);
      const appHost = appHostSaying(answer);
      await hostWith(handOver, loopbackWire, appHost).run(mintRequest());
      expect(appHost.asked).toEqual([SLOT]);
      expect(wireLog.length).toBeGreaterThan(0);
      expect(store.get(EXISTING)?.state).toBe('disabled');
      const active = store.activeFor(FOLDER);
      expect(active).toHaveLength(1);
      expect((await handOver.read(TENANT))?.keyId).toBe(active[0]?.keyId);
    }
  );

  it.each([
    ['no slot', {}],
    ['an empty slot', { slot: '' }],
  ])(
    '%s to ask the host about: refused, and the host is not asked nor the gateway sent to',
    async (_, extra) => {
      seedActiveKey();
      const appHost = appHostSaying(HAS_SECRETS);
      const request = { ...mintRequest(), inputs: { bucket: BUCKET, prefix: FOLDER, ...extra } };
      const refusal = await thrownBy(
        hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).run(request)
      );
      expect(refusal).toBeInstanceOf(PermanentStepError);
      expect(appHost.asked).toEqual([]);
      expect(wireLog).toEqual([]);
      expect(store.get(EXISTING)?.state).toBe('active');
    }
  );

  it('the host cannot be asked: the step fails, is tried again, and nothing is sent before it answers', async () => {
    seedActiveKey();
    const appHost = appHostDownThenAnswering(UNCLAIMED);
    const host = hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost);
    const failure = await thrownBy(host.run(mintRequest()));
    expect(failure).not.toBeInstanceOf(PermanentStepError);
    expect((failure as Error).message).toContain('did not answer');
    expect(wireLog).toEqual([]);
    expect(store.get(EXISTING)?.state).toBe('active');

    await host.run(mintRequest());
    expect(appHost.asked).toEqual([SLOT, SLOT]);
    expect(store.get(EXISTING)?.state).toBe('disabled');
    expect(store.activeFor(FOLDER)).toHaveLength(1);
  });

  it.each([
    ['an answer with no status in it', { code: 0, stdout: 'not a status\n', stderr: '' }],
    ['a failed answer', { code: 4, stdout: '', stderr: 'failed' }],
    [
      'a claimed slot with no secrets line',
      { code: 0, stdout: `${CLAIM_LINES.join('\n')}\n`, stderr: '' },
    ],
    [
      'a claimed slot with a secrets line that is neither yes nor no',
      { code: 0, stdout: `${[...CLAIM_LINES, 'secrets=maybe'].join('\n')}\n`, stderr: '' },
    ],
  ])('the answer cannot be read (%s): the step fails, and nothing is sent', async (_, reply) => {
    seedActiveKey();
    const reader = new StatusClaims({ send: async () => reply });
    const failure = await thrownBy(
      hostWith(new FileGatewayHandOver(dir), loopbackWire, reader).run(mintRequest())
    );
    expect(failure).not.toBeInstanceOf(PermanentStepError);
    expect(wireLog).toEqual([]);
    expect(store.get(EXISTING)?.state).toBe('active');
  });
});

/** The reply lines a claimed slot's status carries, before the flags. */
const CLAIM_LINES = [
  'claimed-here=yes',
  'uid=20001',
  'port_a=20001',
  'port_b=20002',
  'port_health=20003',
];
const HAS_SECRETS_LINES = [
  ...CLAIM_LINES,
  'volumes=yes',
  'secrets=yes',
  'stack=yes',
  'enabled=yes',
  'slot=yes',
];

/** The real status reader, answering with the given reply lines. */
function readerReplying(lines: readonly string[]): StatusClaims {
  return new StatusClaims({
    send: async () => ({ code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }),
  });
}

describe('mint-media-credential: the secrets line is the one read', () => {
  it('a site whose secrets are in place is done, whatever its stack line says', async () => {
    seedActiveKey();
    const lines = [
      ...CLAIM_LINES,
      'volumes=yes',
      'secrets=yes',
      'stack=no',
      'enabled=no',
      'slot=no',
    ];
    await expect(
      hostWith(new FileGatewayHandOver(dir), loopbackWire, readerReplying(lines)).run(mintRequest())
    ).resolves.toBeUndefined();
    expect(wireLog).toEqual([]);
    expect(store.get(EXISTING)?.state).toBe('active');
  });

  it('secrets not in place, though the stack is: the mint goes on', async () => {
    seedActiveKey();
    const lines = [
      ...CLAIM_LINES,
      'volumes=yes',
      'secrets=no',
      'stack=yes',
      'enabled=yes',
      'slot=yes',
    ];
    await hostWith(new FileGatewayHandOver(dir), loopbackWire, readerReplying(lines)).run(
      mintRequest()
    );
    expect(wireLog.length).toBeGreaterThan(0);
    expect(store.get(EXISTING)?.state).toBe('disabled');
  });
});

describe('mint-media-credential: holds, the executor\u2019s question for a recorded step', () => {
  it('holds while a copy is held, without asking the host', async () => {
    const appHost = appHostSaying(UNCLAIMED);
    expect(await hostWith(heldHandOver(), loopbackWire, appHost).holds(mintRequest())).toBe(true);
    expect(appHost.asked).toEqual([]);
  });

  it('holds when no copy is held and the site has its secrets, and sends nothing', async () => {
    const appHost = appHostSaying(HAS_SECRETS);
    expect(
      await hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).holds(mintRequest())
    ).toBe(true);
    expect(appHost.asked).toEqual([SLOT]);
    expect(wireLog).toEqual([]);
  });

  it.each([
    ['never claimed', UNCLAIMED],
    ['claimed, with no secrets yet', CLAIMED_NO_SECRETS],
  ])(
    'does not hold with no copy and no secrets on the host (%s), so the mint runs again',
    async (_, answer) => {
      seedActiveKey();
      const appHost = appHostSaying(answer);
      expect(
        await hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).holds(mintRequest())
      ).toBe(false);
      expect(wireLog).toEqual([]);
      expect(store.get(EXISTING)?.state).toBe('active');
    }
  );

  it('does not hold a mint with no slot to ask about, and does not ask', async () => {
    const appHost = appHostSaying(HAS_SECRETS);
    const request = { ...mintRequest(), inputs: { bucket: BUCKET, prefix: FOLDER } };
    expect(await hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).holds(request)).toBe(
      false
    );
    expect(appHost.asked).toEqual([]);
  });

  it('holds true for every other step on this entry point, without asking', async () => {
    const appHost = appHostSaying(UNCLAIMED);
    expect(
      await hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).holds(renderRequest())
    ).toBe(true);
    expect(appHost.asked).toEqual([]);
  });

  it('a host that cannot be asked makes holds reject: the executor counts that as false', async () => {
    const appHost = appHostSaying(new Error('the app host did not answer'));
    await expect(
      hostWith(new FileGatewayHandOver(dir), loopbackWire, appHost).holds(mintRequest())
    ).rejects.toThrow('did not answer');
  });
});

describe('mint-media-credential: a recorded mint whose holds throws runs, asks again, and sends nothing', () => {
  it('the executor runs the step, the host is asked again and fails, and the gateway is not sent to', async () => {
    const world = new World();
    world.entry = gatewayEntry();
    const plan = await planOnboarding(APPROVAL.approvalId, world.ports(new MemoryStore()));
    const mint = plan.steps.find((s) => s.id === MINT_STEP);
    if (mint === undefined) throw new Error('the plan has no mint step');

    // The mint was recorded complete under its own digest, so the executor asks holds.
    const state = new MemoryStore();
    await state.append({
      at: '2026-12-01T00:00:00.000Z',
      approvalId: APPROVAL.approvalId,
      event: 'complete',
      key: mint.key,
      inputDigest: mint.inputDigest,
      attempt: 1,
    });

    const appHost = appHostSaying(new Error('the app host did not answer'));
    const sent: string[] = [];
    const admin = new StorageGatewayAdmin({
      wire: {
        send: async (req: AdminWireRequest) => {
          sent.push(req.path);
          return { status: 500, body: '' };
        },
      },
      keyFile,
      now: () => Date.now(),
      nonce: () => randomBytes(16).toString('base64url'),
    });
    const gateway = new StorageGatewayHost({
      admin,
      handOver: new FileGatewayHandOver(dir),
      uploadCeilingMib: 5,
      appHost,
    });
    const ports = world.ports(state);
    const result = await executeOnboarding(APPROVAL.approvalId, {
      ...ports,
      hosts: { ...ports.hosts, 'storage-gateway': gateway },
    });

    expect(result.status).toBe('stopped');
    expect(result.stoppedAt?.key).toBe(mint.key);
    expect(result.skipped).not.toContain(mint.key);
    // One ask from holds and at least one from the step's own run.
    expect(appHost.asked.length).toBeGreaterThan(1);
    expect(sent).toEqual([]);
  });
});

// The step's digest is the one main gives, so a recorded run of either kind of site is still skipped.
// The slot travels with the request and is not part of the digest.
describe('mint-media-credential: the step digest is unchanged', () => {
  const site = { ...ENTRY, mediaBucket: BUCKET, mediaFolder: 'folderaaaaaaaaaaaaaaaa' };

  it('a shared-store site: the digest main gives today, and the request carries the slot', () => {
    const mint = buildSteps({ ...site, mediaMode: 's3' }).find(
      (s) => s.id === 'mint-media-credential'
    );
    expect(mint?.inputDigest).toBe(
      '4d2590d38ec81a24fa42cf7634a51ff85f65a347a100582d9f3bc29f10483826'
    );
    expect(mint?.inputs['slot']).toBe(ENTRY.appHostSlot);
  });

  it('a gateway site: the digest main gives today, and the request carries the slot', () => {
    const mint = buildSteps(site).find((s) => s.id === 'mint-media-credential');
    expect(mint?.inputDigest).toBe(
      'cedfe30e605c734b1060fbcd813b073163b0585906d867797734f3be9e7722dc'
    );
    expect(mint?.inputs).toEqual({
      bucket: BUCKET,
      prefix: 'folderaaaaaaaaaaaaaaaa',
      slot: ENTRY.appHostSlot,
    });
  });
});

describe('mint-media-credential: a gateway with no app host to ask is refused', () => {
  it('composing the hosts without an sshEntry refuses the gateway by name', async () => {
    // parseRunConfig refuses a dbEntry without an sshEntry, so the configuration is read whole and
    // its sshEntry then taken away, as a hand-built configuration would lack it.
    const config = parseRunConfig({
      stateFile: join(dir, 'state.jsonl'),
      approvalsFile: join(dir, 'approvals.json'),
      registerFile: join(dir, 'register.json'),
      hosts: {},
      sshEntry: {
        keyFile: '/etc/controller/entry_key',
        knownHostsFile: '/etc/controller/known_hosts',
        sshConfigFile: '/etc/controller/ssh_config',
        jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
        target: { user: 'tenant-entry', host: 'app1.example.test' },
        inputs: {
          secretsFile: '/etc/controller/secrets.json',
          stackFile: '/etc/controller/stack.json',
        },
        sshProgram: '/usr/bin/ssh',
      },
      dbEntry: {
        target: { user: 'tenantdb', host: 'db1.example.test' },
        handOverDir: '/var/lib/controller/hand-over',
      },
    });
    const withGateway = {
      ...config,
      sshEntry: undefined,
      tenantEntryFiles: undefined,
      storageGateway: {
        adminUrl: 'https://gateway.example.invalid:8444',
        caFile: '/etc/controller/gateway-ca.pem',
        keyFile: '/etc/controller/controller-ed25519.pem',
        uploadCeilingMib: 5,
      },
    };
    await expect(composeHostPorts(withGateway, { PATH: '/usr/bin:/bin' })).rejects.toThrow(
      'storageGateway needs sshEntry'
    );
  });
});
