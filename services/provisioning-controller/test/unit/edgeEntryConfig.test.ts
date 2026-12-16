import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EDGE_ENTRY_VERBS,
  EdgeEntryHost,
  FileEdgeHostnames,
  PermanentStepError,
  SshEntryStartupError,
  SshEntryTransport,
  composeHostPorts,
  parseRunConfig,
  type HostComposition,
  type RunConfig,
  type SlotKeys,
  type StepRequest,
  type TenantEntryInputs,
} from '../../src/index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pc-edgecfg-'));
  await mkdir(join(dir, 'hand-over'), { mode: 0o700 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const KEY = '/etc/controller/entry_key';
const KNOWN = '/etc/controller/known_hosts';
const PINNED = [
  'stricthostkeychecking true',
  'batchmode yes',
  'identitiesonly yes',
  `userknownhostsfile ${KNOWN}`,
  'globalknownhostsfile /dev/null',
  `identityfile ${KEY}`,
];

/**
 * A stand-in for the ssh client. `-G` prints the given lines. Any other call is logged, and its
 * last two arguments (the verb and the slug) are answered like the hosts do: the app host's
 * `status` with a claim, the edge's `publish` (its standard input kept) and `withdraw` with done.
 */
async function fakeSsh(gOutput: readonly string[] = PINNED): Promise<string> {
  await writeFile(join(dir, 'g.out'), `${gOutput.join('\n')}\n`);
  const program = join(dir, 'ssh');
  await writeFile(
    program,
    `#!/bin/sh
echo "$*" >> ${dir}/calls.log
if [ "$1" = "-G" ]; then cat ${dir}/g.out; exit 0; fi
for a in "$@"; do verb=$slug; slug=$a; done
case "$verb" in
  status) printf 'claimed-here=yes\\nuid=30000\\nport_a=40000\\nport_b=40001\\nport_health=40002\\nvolumes=yes\\nsecrets=yes\\nstack=yes\\nenabled=yes\\nslot=yes\\n'; exit 0;;
  publish) cat > ${dir}/payload.json; exit 0;;
  withdraw) exit 0;;
esac
exit 2
`
  );
  await chmod(program, 0o755);
  return program;
}

const sshEntry = (program: string, host = '10.0.1.5'): Record<string, unknown> => ({
  keyFile: KEY,
  knownHostsFile: KNOWN,
  sshConfigFile: '/etc/controller/ssh_config',
  jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
  target: { user: 'tenant-entry', host },
  inputs: { secretsFile: '/etc/controller/secrets.json', stackFile: '/etc/controller/stack.json' },
  sshProgram: program,
});
const dbEntry = (): Record<string, unknown> => ({
  target: { user: 'tenantdb', host: 'db1.example.test' },
  handOverDir: join(dir, 'hand-over'),
});
const edgeEntry = (): Record<string, unknown> => ({
  target: { user: 'edge-entry', host: '10.0.2.9' },
  jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
  platformZone: 'sites.example.test',
});

const base = {
  stateFile: '/var/lib/controller/state.jsonl',
  approvalsFile: '/var/lib/controller/approvals.json',
  registerFile: '/var/lib/controller/register.json',
  hosts: {},
};
/** `edge` is the section as written; `ABSENT` leaves it out. */
const ABSENT = Symbol('absent');
const configWith = (
  ssh: Record<string, unknown> | undefined,
  edge: unknown = edgeEntry()
): RunConfig =>
  parseRunConfig({
    ...base,
    ...(ssh !== undefined && { sshEntry: ssh, dbEntry: dbEntry() }),
    ...(edge !== ABSENT && { edgeEntry: edge }),
  });

const never = (): Promise<never> => Promise.reject(new Error('not reached'));
const INPUTS: TenantEntryInputs = { secrets: never, stack: never, deployKey: never, owner: never };
const KEYS: SlotKeys = { ensure: never, publicKey: never, privateKeyPath: never };
const withEdge = (): HostComposition => ({
  tenantEntryInputs: INPUTS,
  slotKeys: KEYS,
  edgeHostnames: new FileEdgeHostnames(join(dir, 'edge-hostnames')),
});
const ENV = { PATH: '/usr/bin:/bin' };

const STEP = (id: 'publish-hostnames' | 'withdraw-hostnames', slot: string): StepRequest => ({
  key: `${slot}/${id}`,
  id,
  idempotencyKey: `${slot}/${id}@digest`,
  inputs: { hostnames: [`alpha.sites.example.test`], port: 8101, slot },
});

async function calls(): Promise<string[]> {
  return (await readFile(join(dir, 'calls.log'), 'utf8')).split('\n').filter((l) => l !== '');
}

describe('the edgeEntry section', () => {
  it('is absent unless named, and then the edge keeps its configured program', async () => {
    const config = configWith(sshEntry(await fakeSsh()), ABSENT);
    expect(config.edgeEntry).toBeUndefined();
    const hosts = await composeHostPorts(config, ENV, withEdge());
    expect(hosts.edge).not.toBeInstanceOf(EdgeEntryHost);
    await expect(hosts.edge.run(STEP('publish-hostnames', 'tenant-a'))).rejects.toThrow(
      /no host entry point is configured for edge/
    );
  });

  it('needs sshEntry, names its target, hops and zone, and refuses what it does not know', () => {
    const ssh = sshEntry('/usr/bin/ssh');
    expect(() => configWith(undefined, edgeEntry())).toThrow(/edgeEntry needs sshEntry/);
    for (const key of ['target', 'jumpHops', 'platformZone']) {
      const { [key]: _left, ...rest } = edgeEntry();
      expect(() => configWith(ssh, rest)).toThrow(new RegExp(`edgeEntry\\.${key} is required`));
    }
    expect(() => configWith(ssh, 'x')).toThrow(/edgeEntry is not an object/);
    expect(() => configWith(ssh, { ...edgeEntry(), agent: true })).toThrow(
      /edgeEntry has unknown keys: agent/
    );
    expect(() =>
      configWith(ssh, { ...edgeEntry(), target: { user: 'a b', host: 'x.test' } })
    ).toThrow(/edgeEntry\.target\.user is not usable/);
    expect(() => configWith(ssh, { ...edgeEntry(), jumpHops: 'edge1' })).toThrow(
      /edgeEntry\.jumpHops is not a list/
    );
    expect(() => configWith(ssh, { ...edgeEntry(), keyFile: 'relative' })).toThrow(
      /edgeEntry\.keyFile is not usable/
    );
    for (const zone of ['Sites.Example.Test', 'localhost', '', 42, 'a b.example.test']) {
      expect(() => configWith(ssh, { ...edgeEntry(), platformZone: zone })).toThrow(
        /edgeEntry\.platformZone is not a lower-case domain name/
      );
    }
  });

  it('is read as the target, the hops and the zone, with the key only when it names one', () => {
    const ssh = sshEntry('/usr/bin/ssh');
    expect(configWith(ssh).edgeEntry).toEqual({
      target: { user: 'edge-entry', host: '10.0.2.9' },
      jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
      platformZone: 'sites.example.test',
    });
    expect(
      configWith(ssh, { ...edgeEntry(), keyFile: '/etc/controller/edge_key' }).edgeEntry
    ).toMatchObject({ keyFile: '/etc/controller/edge_key' });
  });
});

describe('composeHostPorts with an edgeEntry', () => {
  it('serves the edge through the ssh transport: publish over the hops, the claim from the app host', async () => {
    const program = await fakeSsh();
    const hosts = await composeHostPorts(configWith(sshEntry(program)), ENV, withEdge());
    expect(hosts.edge).toBeInstanceOf(EdgeEntryHost);

    await hosts.edge.run(STEP('publish-hostnames', 'tenant-a'));

    const log = await calls();
    expect(log.filter((l) => l.startsWith('-G'))).toHaveLength(2);
    const asked = log.filter((l) => l.endsWith(' status tenant-a'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('tenant-entry@10.0.1.5');
    const sent = log.filter((l) => l.endsWith(' publish tenant-a'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('-J jumper@edge1.example.test');
    expect(sent[0]).toContain('edge-entry@10.0.2.9');
    expect(sent[0]).toContain(`-i ${KEY}`);
    expect(JSON.parse(await readFile(join(dir, 'payload.json'), 'utf8'))).toEqual({
      version: 1,
      kind: 'tenant',
      slug: 'tenant-a',
      siteUrl: 'https://alpha.sites.example.test',
      appHostIp: '10.0.1.5',
      ports: { a: 40000, b: 40001, health: 40002 },
      live: 'a',
      hostname: { kind: 'ours', sub: 'alpha', gated: false },
    });

    await hosts.edge.run(STEP('withdraw-hostnames', 'tenant-a'));
    expect((await calls()).filter((l) => l.endsWith(' withdraw tenant-a'))).toHaveLength(1);
  });

  it('refuses to start over a hop to the edge that would not use strict host keys', async () => {
    const program = await fakeSsh(PINNED.filter((l) => !l.startsWith('stricthostkeychecking')));
    const started = composeHostPorts(configWith(sshEntry(program)), ENV, withEdge());
    await expect(started).rejects.toBeInstanceOf(SshEntryStartupError);
    await expect(started).rejects.toThrow(/edgeEntry: jumpHops\[0\]: StrictHostKeyChecking/);
  });

  it('checks the hops against the edge key when the section names its own', async () => {
    const program = await fakeSsh();
    const config = configWith(sshEntry(program), {
      ...edgeEntry(),
      keyFile: '/etc/controller/edge_key',
    });
    await expect(composeHostPorts(config, ENV, withEdge())).rejects.toThrow(
      /edgeEntry: jumpHops\[0\]: IdentityFile is not the key/
    );
  });

  it('refuses to start when the app host is reached by a name, not an address the edge can proxy to', async () => {
    const program = await fakeSsh();
    const started = composeHostPorts(
      configWith(sshEntry(program, 'app1.example.test')),
      ENV,
      withEdge()
    );
    await expect(started).rejects.toThrow(/not a private IPv4 address the edge can proxy to/);
    await expect(
      composeHostPorts(configWith(sshEntry(program, '8.8.8.8')), ENV, withEdge())
    ).rejects.toThrow(/not a private IPv4 address/);
  });

  it('refuses to start when there is no place to record the names published', async () => {
    const program = await fakeSsh();
    await expect(
      composeHostPorts(configWith(sshEntry(program)), ENV, {
        tenantEntryInputs: INPUTS,
        slotKeys: KEYS,
      })
    ).rejects.toThrow(/no place to record the names published on the edge/);
  });
});

describe('the edge transport', () => {
  it('sends only the two verbs the edge accepts, whatever is asked', async () => {
    const program = await fakeSsh();
    const ssh = sshEntry(program) as unknown as ConstructorParameters<typeof SshEntryTransport>[0];
    const transport = new SshEntryTransport(ssh, ENV, EDGE_ENTRY_VERBS);
    for (const verb of ['status', 'claim', 'routes', 'create-tenant-db']) {
      const refused = transport.send(verb, 'tenant-a');
      await expect(refused).rejects.toBeInstanceOf(PermanentStepError);
      await expect(refused).rejects.toThrow(/verb is not one the host accepts/);
    }
    await expect(readFile(join(dir, 'calls.log'), 'utf8')).rejects.toThrow();
  });
});
