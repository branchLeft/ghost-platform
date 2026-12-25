import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ControllerHost,
  EXIT,
  SshEntryStartupError,
  composeHostPorts,
  parseRunConfig,
  runCli,
  type HostComposition,
  type RunConfig,
  type SlotKeys,
  type TenantEntryInputs,
} from '../../src/index.js';
import { DbEntryHost } from '../../src/dbEntryHost.js';
import type { HostEntryPoint, StepRequest } from '../../src/executePorts.js';
import { TenantEntryHost } from '../../src/tenantEntryHost.js';
import { APPROVAL } from '../support/doubles.js';
import { Workdir } from '../support/workdir.js';

let dir: string;
let work: Workdir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pc-compose-'));
  work = await Workdir.create();
  await mkdir(join(dir, 'hand-over'), { mode: 0o700 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await work.remove();
});

const KEY = '/etc/controller/entry_key';
const KNOWN = '/etc/controller/known_hosts';

/** What `ssh -G` prints for a hop that is configured as the target is. */
const PINNED = [
  'stricthostkeychecking true',
  'batchmode yes',
  'identitiesonly yes',
  `userknownhostsfile ${KNOWN}`,
  'globalknownhostsfile /dev/null',
  `identityfile ${KEY}`,
];

/** A stand-in for the ssh client: `-G` prints the given lines, and every call's arguments are logged. */
async function fakeSsh(gOutput: readonly string[]): Promise<string> {
  await writeFile(join(dir, 'g.out'), `${gOutput.join('\n')}\n`);
  const program = join(dir, 'ssh');
  await writeFile(
    program,
    `#!/bin/sh\necho "$*" >> ${dir}/calls.log\nif [ "$1" = "-G" ]; then cat ${dir}/g.out; fi\nexit 0\n`
  );
  await chmod(program, 0o755);
  return program;
}

const sshEntry = (program: string): Record<string, unknown> => ({
  keyFile: KEY,
  knownHostsFile: KNOWN,
  sshConfigFile: '/etc/controller/ssh_config',
  jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
  target: { user: 'tenant-entry', host: 'app1.example.test' },
  inputs: {
    secretsFile: '/etc/controller/secrets.json',
    stackFile: '/etc/controller/stack.json',
  },
  sshProgram: program,
});

const dbEntry = (): Record<string, unknown> => ({
  target: { user: 'tenantdb', host: 'db1.example.test' },
  handOverDir: join(dir, 'hand-over'),
});

const configBase = {
  stateFile: '/var/lib/controller/state.jsonl',
  approvalsFile: '/var/lib/controller/approvals.json',
  registerFile: '/var/lib/controller/register.json',
  hosts: {},
};

const configWith = (entry?: Record<string, unknown>, db: unknown = dbEntry()): RunConfig =>
  parseRunConfig({
    ...configBase,
    ...(entry !== undefined && { sshEntry: entry }),
    ...(entry !== undefined && db !== undefined && { dbEntry: db }),
  });

const INPUTS: TenantEntryInputs = {
  secrets: () => Promise.reject(new Error('not reached')),
  stack: () => Promise.reject(new Error('not reached')),
  deployKey: () => Promise.reject(new Error('not reached')),
  owner: () => Promise.reject(new Error('not reached')),
};
const KEYS: SlotKeys = {
  ensure: () => Promise.reject(new Error('not reached')),
  publicKey: () => Promise.reject(new Error('not reached')),
  privateKeyPath: () => Promise.reject(new Error('not reached')),
};
const WITH_INPUTS: HostComposition = { tenantEntryInputs: INPUTS, slotKeys: KEYS };
const ENV = { PATH: '/usr/bin:/bin' };

async function sshCalls(): Promise<string[]> {
  try {
    return (await readFile(join(dir, 'calls.log'), 'utf8')).split('\n').filter((l) => l !== '');
  } catch {
    return [];
  }
}

describe('composeHostPorts: the release key file is checked by the rollout, not at start (change 5)', () => {
  it('an absent or empty trusted keys file does not stop the controller from starting', async () => {
    const program = await fakeSsh(PINNED);
    const store = {
      endpoint: 'https://objects.example.test',
      bucket: 'release-records',
      region: 'eu-west-2',
      credentialsFile: '/etc/controller/reader.credentials',
    };
    const config = parseRunConfig({
      ...configBase,
      sshEntry: {
        ...sshEntry(program),
        releaseRecord: { store, trustedKeysFile: join(dir, 'absent-release-keys.pem') },
      },
      dbEntry: dbEntry(),
    });
    const hosts = await composeHostPorts(config, ENV, WITH_INPUTS);
    expect(hosts['app-host']).toBeInstanceOf(TenantEntryHost);
  });
});

describe('composeHostPorts: ssh stays off unless configured', () => {
  it('uses the configured programs alone when there is no sshEntry section, and starts no ssh', async () => {
    const config = configWith();
    expect(config.sshEntry).toBeUndefined();
    const hosts = await composeHostPorts(config, ENV, WITH_INPUTS);
    expect(hosts['app-host']).not.toBeInstanceOf(TenantEntryHost);
    await expect(hosts['app-host'].run(STEP)).rejects.toThrow(/no host entry point/);
    expect(await sshCalls()).toEqual([]);
  });

  it('has no default: the section is refused for a missing key file, host or hop list', () => {
    const base = sshEntry('/usr/bin/ssh');
    for (const key of ['keyFile', 'knownHostsFile', 'target', 'jumpHops', 'inputs']) {
      const { [key]: _left, ...rest } = base;
      expect(() => configWith(rest)).toThrow(new RegExp(`sshEntry\\.${key} is required`));
    }
  });

  it('refuses a key it does not know, a relative path and a malformed hop', () => {
    const base = sshEntry('/usr/bin/ssh');
    expect(() => configWith({ ...base, agent: true })).toThrow(/unknown keys: agent/);
    expect(() => configWith({ ...base, keyFile: 'entry_key' })).toThrow(/keyFile is not usable/);
    expect(() => configWith({ ...base, jumpHops: [{ user: 'a b', host: 'x.test' }] })).toThrow(
      /jumpHops\[0\]\.user is not usable/
    );
  });
});

describe('composeHostPorts: the hop check runs at startup', () => {
  it('selects the tenant entry adapter for the app host once every hop is pinned, having asked ssh -G', async () => {
    const program = await fakeSsh(PINNED);
    const hosts = await composeHostPorts(configWith(sshEntry(program)), ENV, WITH_INPUTS);
    expect(hosts['app-host']).toBeInstanceOf(TenantEntryHost);
    expect(hosts['db-host']).toBeInstanceOf(DbEntryHost);
    expect(hosts['controller']).toBeInstanceOf(ControllerHost);
    const calls = await sshCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(
      /^-G -F \/etc\/controller\/ssh_config -l jumper edge1\.example\.test$/
    );
  });

  it('refuses to start when a hop would not use strict host keys, and names the problem', async () => {
    const program = await fakeSsh(PINNED.filter((l) => !l.startsWith('stricthostkeychecking')));
    const started = composeHostPorts(configWith(sshEntry(program)), ENV, WITH_INPUTS);
    await expect(started).rejects.toBeInstanceOf(SshEntryStartupError);
    await expect(started).rejects.toThrow(/jumpHops\[0\]: StrictHostKeyChecking is not yes/);
  });

  it('refuses to start when ssh cannot read the configuration at all', async () => {
    const started = composeHostPorts(
      configWith(sshEntry(join(dir, 'missing-ssh'))),
      ENV,
      WITH_INPUTS
    );
    await expect(started).rejects.toThrow(/ssh could not read the configuration/);
  });

  it('refuses to start when no source of the tenant entry inputs is available', async () => {
    const program = await fakeSsh(PINNED);
    await expect(composeHostPorts(configWith(sshEntry(program)), ENV)).rejects.toThrow(
      /no source of the tenant entry inputs/
    );
  });

  it('refuses to start when there is no place to make and keep the slot deploy keys', async () => {
    const program = await fakeSsh(PINNED);
    await expect(
      composeHostPorts(configWith(sshEntry(program)), ENV, { tenantEntryInputs: INPUTS })
    ).rejects.toThrow(/no place to make and keep the slot deploy keys/);
  });
});

describe('composeHostPorts: the database entry', () => {
  it('is required with sshEntry, needs it, and is closed to other keys', () => {
    const ssh = sshEntry('/usr/bin/ssh');
    expect(() => parseRunConfig({ ...configBase, sshEntry: ssh })).toThrow(
      /dbEntry is required with sshEntry/
    );
    expect(() => parseRunConfig({ ...configBase, dbEntry: dbEntry() })).toThrow(
      /dbEntry needs sshEntry/
    );
    expect(() => configWith(ssh, { ...dbEntry(), agent: true })).toThrow(
      /dbEntry has unknown keys: agent/
    );
    expect(() => configWith(ssh, 'x')).toThrow(/dbEntry is not an object/);
    expect(() => configWith(ssh, { handOverDir: '/a' })).toThrow(/dbEntry\.target is required/);
    expect(() => configWith(ssh, { ...dbEntry(), handOverDir: 'relative' })).toThrow(
      /dbEntry\.handOverDir is not an absolute path/
    );
    expect(() =>
      configWith(ssh, { ...dbEntry(), target: { user: 'a b', host: 'db1.example.test' } })
    ).toThrow(/dbEntry\.target\.user is not usable/);
  });

  it('refuses to start over a hand-over directory others can reach, or one that is missing', async () => {
    const program = await fakeSsh(PINNED);
    await chmod(join(dir, 'hand-over'), 0o755);
    const open = composeHostPorts(configWith(sshEntry(program)), ENV, WITH_INPUTS);
    await expect(open).rejects.toBeInstanceOf(SshEntryStartupError);
    await expect(open).rejects.toThrow(/hand-over directory .* its mode lets other users/);
    await rm(join(dir, 'hand-over'), { recursive: true });
    await expect(composeHostPorts(configWith(sshEntry(program)), ENV, WITH_INPUTS)).rejects.toThrow(
      /hand-over directory .* it cannot be read/
    );
  });
});

describe('runCli: a configured ssh entry point that is not usable stops the run before any step', () => {
  const run = async (
    config: string,
    withInputs = false
  ): Promise<{ code: number; stdout: string[]; stderr: string[] }> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['--config', config, '--approval-id', APPROVAL.approvalId], {
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
      env: { PATH: process.env['PATH'] },
      ...(withInputs && { tenantEntryInputs: () => INPUTS }),
    });
    return { code, stdout, stderr };
  };

  it('exits with the usage status, runs no step and writes no state, over an unpinned hop', async () => {
    const program = await fakeSsh(PINNED.filter((l) => l !== 'batchmode yes'));
    const config = await work.deployment({ sshEntry: sshEntry(program), dbEntry: dbEntry() });
    const outcome = await run(config, true);
    expect(outcome.code).toBe(EXIT.usage);
    expect(outcome.stdout).toEqual([]);
    expect(outcome.stderr.join('\n')).toContain('BatchMode is not yes');
    expect(await work.calledIds()).toEqual([]);
    await expect(readFile(work.path('state.jsonl'), 'utf8')).rejects.toThrow();
  });

  it('exits with the usage status over a configuration that names no key file', async () => {
    const { keyFile: _left, ...rest } = sshEntry('/usr/bin/ssh');
    const outcome = await run(await work.deployment({ sshEntry: rest, dbEntry: dbEntry() }));
    expect(outcome.code).toBe(EXIT.usage);
    expect(outcome.stderr.join('\n')).toContain('sshEntry.keyFile is required');
    expect(await work.calledIds()).toEqual([]);
  });
});

const STEP = {
  key: 'k',
  id: 'create-app-host-slot',
  idempotencyKey: 'k@d',
  inputs: { slot: 'acme-blog' },
} as const;

describe('composeHostPorts: the register confirmation is passed on to the controller', () => {
  it('serves confirm-register-assignment from the registerConfirm the composition gives, not the configured program', async () => {
    const program = await fakeSsh(PINNED);
    const confirmed: string[] = [];
    const registerConfirm: HostEntryPoint = {
      run: async (request) => {
        confirmed.push(request.id);
      },
    };
    const hosts = await composeHostPorts(configWith(sshEntry(program)), ENV, {
      ...WITH_INPUTS,
      registerConfirm,
    });

    await hosts['controller'].run({ ...STEP, id: 'confirm-register-assignment' });
    expect(confirmed).toEqual(['confirm-register-assignment']);
  });
});

describe('composeHostPorts: the departure programs', () => {
  const DEPART_KEY = '/etc/controller/depart_key';
  const APP_STEP: StepRequest = {
    key: 't/remove-app-host-slot',
    id: 'remove-app-host-slot',
    idempotencyKey: 't/remove-app-host-slot@d',
    inputs: { slot: 'tenant-a' },
  };
  const DB_STEP: StepRequest = {
    key: 't/drop-database',
    id: 'drop-database',
    idempotencyKey: 't/drop-database@d',
    inputs: { slot: 'tenant-a' },
  };
  // Jump hops are left out: the hop check reads one identity for every hop, which the departure key
  // does not share with the entry key.
  const sshNoHops = (program: string): Record<string, unknown> => ({
    ...sshEntry(program),
    jumpHops: [],
  });
  const DEPART = {
    keyFile: DEPART_KEY,
    appHost: { user: 'tenant-depart', host: 'app1.example.test', port: 2201 },
    dbHost: { user: 'tenant-depart-db', host: 'db1.example.test', port: 2202 },
    jumpHops: [],
  };
  const HOP = { user: 'depart-jumper', host: 'edge1.example.test' };
  const EDGE_KEY = '/etc/controller/edge_key';
  const EDGE = {
    target: { user: 'edge', host: 'edge1.example.test' },
    jumpHops: [],
    platformZone: 'sites.example.test',
    keyFile: EDGE_KEY,
  };
  /** The pinned output with the identity the departure key's hops must have. */
  const pinnedFor = (key: string): string[] =>
    PINNED.map((line) => (line === `identityfile ${KEY}` ? `identityfile ${key}` : line));
  const departing = (program: string, depart: Record<string, unknown>): RunConfig =>
    parseRunConfig({
      ...configBase,
      sshEntry: sshNoHops(program),
      dbEntry: dbEntry(),
      departEntry: depart,
    });

  it('routes each departure to its own account, port and key', async () => {
    const program = await fakeSsh(pinnedFor(DEPART_KEY));
    const hosts = await composeHostPorts(departing(program, DEPART), ENV, WITH_INPUTS);

    // The fake prints no result line, so each call reads as not done. What matters is the route.
    await expect(hosts['app-host'].run(APP_STEP)).rejects.toThrow(/no readable result/);
    await expect(hosts['db-host'].run(DB_STEP)).rejects.toThrow(/no readable result/);

    // The identity check adds one `ssh -G` per target before these; only the two calls are routed.
    const calls = (await sshCalls()).filter((c) => !c.startsWith('-G '));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('-p 2201');
    expect(calls[0]).toContain(`-i ${DEPART_KEY}`);
    expect(calls[0]?.endsWith('tenant-depart@app1.example.test depart tenant-a')).toBe(true);
    expect(calls[1]).toContain('-p 2202');
    expect(calls[1]).toContain(`-i ${DEPART_KEY}`);
    expect(calls[1]?.endsWith('tenant-depart-db@db1.example.test drop-tenant-db tenant-a')).toBe(
      true
    );
  });

  it('starts with its own hops when each takes the departure key', async () => {
    const program = await fakeSsh(pinnedFor(DEPART_KEY));
    const hosts = await composeHostPorts(
      departing(program, { ...DEPART, jumpHops: [HOP] }),
      ENV,
      WITH_INPUTS
    );
    await expect(hosts['app-host'].run(APP_STEP)).rejects.toThrow(/no readable result/);
    await expect(hosts['db-host'].run(DB_STEP)).rejects.toThrow(/no readable result/);

    const calls = await sshCalls();
    // One hop check per account, then the two calls, each through the departure's own hop.
    const departCalls = calls.filter(
      (c) => c.includes(' depart ') || c.includes(' drop-tenant-db ')
    );
    expect(departCalls).toHaveLength(2);
    for (const call of departCalls) {
      expect(call).toContain(`-i ${DEPART_KEY}`);
      expect(call).toContain('-J ');
      expect(call).toContain('edge1.example.test');
    }
  });

  it('refuses a departure hop with another identity, by name', async () => {
    // The fake answers every hop check with the entry key: the departure's hop must refuse it.
    const program = await fakeSsh(PINNED);
    await expect(
      composeHostPorts(departing(program, { ...DEPART, jumpHops: [HOP] }), ENV, WITH_INPUTS)
    ).rejects.toThrow(/departEntry\.appHost: jumpHops\[0\]: IdentityFile is not the key/);
  });

  it('refuses a departure target that lists the entry key as an identity, by name', async () => {
    const program = await fakeSsh([...pinnedFor(DEPART_KEY), `identityfile ${KEY}`]);
    await expect(
      composeHostPorts(departing(program, DEPART), ENV, WITH_INPUTS)
    ).rejects.toThrow(
      /departEntry\.appHost: lists sshEntry\.keyFile \(the entry key\) as an identity/
    );
  });

  it('refuses a departure hop that lists the entry key beside the departure key', async () => {
    // The hop check passes here (the departure key is listed); the entry key beside it must refuse.
    const program = await fakeSsh([...pinnedFor(DEPART_KEY), `identityfile ${KEY}`]);
    await expect(
      composeHostPorts(departing(program, { ...DEPART, jumpHops: [HOP] }), ENV, WITH_INPUTS)
    ).rejects.toThrow(/departEntry\.appHost: jumpHops\[0\]: lists sshEntry\.keyFile/);
  });

  it('refuses a departure target that lists the edge key, by name', async () => {
    const program = await fakeSsh([...pinnedFor(DEPART_KEY), `identityfile ${EDGE_KEY}`]);
    const config = parseRunConfig({
      ...configBase,
      sshEntry: sshNoHops(program),
      dbEntry: dbEntry(),
      edgeEntry: EDGE,
      departEntry: DEPART,
    });
    const composition = {
      ...WITH_INPUTS,
      edgeHostnames: {} as unknown as NonNullable<HostComposition['edgeHostnames']>,
    };
    await expect(composeHostPorts(config, ENV, composition)).rejects.toThrow(
      /departEntry\.appHost: lists edgeEntry\.keyFile \(the edge key\) as an identity/
    );
  });

  it('refuses a departure key that is the entry key or the edge key, as resolved paths', () => {
    const ssh = sshNoHops('/usr/bin/ssh');
    expect(() =>
      parseRunConfig({
        ...configBase,
        sshEntry: ssh,
        dbEntry: dbEntry(),
        departEntry: { ...DEPART, keyFile: KEY },
      })
    ).toThrow(/departEntry\.keyFile is the same key as sshEntry\.keyFile/);
    expect(() =>
      parseRunConfig({
        ...configBase,
        sshEntry: ssh,
        dbEntry: dbEntry(),
        edgeEntry: EDGE,
        departEntry: { ...DEPART, keyFile: '/etc/controller/./edge_key' },
      })
    ).toThrow(/departEntry\.keyFile is the same key as edgeEntry\.keyFile/);
  });

  it('refuses the removal steps when no departEntry is configured', async () => {
    const program = await fakeSsh(PINNED);
    const config = parseRunConfig({
      ...configBase,
      sshEntry: sshNoHops(program),
      dbEntry: dbEntry(),
    });
    expect(config.departEntry).toBeUndefined();
    const hosts = await composeHostPorts(config, ENV, WITH_INPUTS);
    await expect(hosts['app-host'].run(APP_STEP)).rejects.toThrow(/no host entry point/);
    await expect(hosts['db-host'].run(DB_STEP)).rejects.toThrow(/does not serve step/);
    expect(await sshCalls()).toEqual([]);
  });

  it('refuses a departEntry section that is malformed, named by its field', () => {
    const refuse = (depart: Record<string, unknown>): unknown =>
      parseRunConfig({
        ...configBase,
        sshEntry: sshNoHops('/usr/bin/ssh'),
        dbEntry: dbEntry(),
        departEntry: depart,
      });
    expect(() => parseRunConfig({ ...configBase, departEntry: DEPART })).toThrow(
      /departEntry needs sshEntry/
    );
    expect(() => refuse({ ...DEPART, appHost: undefined })).toThrow(
      /departEntry\.appHost is required/
    );
    expect(() => refuse({ ...DEPART, dbHost: undefined })).toThrow(
      /departEntry\.dbHost is required/
    );
    expect(() => refuse({ ...DEPART, keyFile: 'depart_key' })).toThrow(
      /departEntry\.keyFile is not an absolute path/
    );
    expect(() => refuse({ ...DEPART, agent: true })).toThrow(/departEntry has unknown keys: agent/);
    expect(() => refuse({ ...DEPART, jumpHops: undefined })).toThrow(
      /departEntry\.jumpHops is required/
    );
    expect(() => refuse({ ...DEPART, jumpHops: 'edge1' })).toThrow(
      /departEntry\.jumpHops is not a list/
    );
    expect(() => refuse({ ...DEPART, dbHost: { user: 'a b', host: 'db1.example.test' } })).toThrow(
      /departEntry\.dbHost: .* is not usable/
    );
  });
});
