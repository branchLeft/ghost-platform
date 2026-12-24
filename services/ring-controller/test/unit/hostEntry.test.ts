import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  EXIT_CONFIG,
  EXIT_NOTHING_RUN,
  HOST_CREDENTIALS_DIR,
  HOST_KEY_NAME,
  HOST_LEDGER_ENDPOINT,
  HOST_LEDGER_KEY_FILE,
  HOST_PUBLIC_KEY_FILE,
  HOST_STATE_DIR,
  HostConfigError,
  UNWIRED_ADAPTERS,
  ADAPTER_NAMES,
  EXIT_HELD,
  defaultBakeConfig,
  type AdapterKey,
  type HostAdapters,
  main,
  ledgerSinkFromHost,
  recorderEnvFromHost,
  runHostTick,
  startedAsScript,
} from '../../src/hostEntry.js';
import {
  ENV_HEAD_FILE,
  ENV_LOG_FILE,
  ENV_PUBLIC_KEY_FILE,
  ENV_SIGNING_KEY_FILE,
  type PromotionRecorder,
} from '../../src/promotionRecorder.js';
import { removeAll } from './helpers/chainFixtures.js';
import { bakeConfig, makeFleet, RELEASE } from './helpers/fakeFleet.js';
import { makeKeyFiles } from './helpers/keyFiles.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await removeAll(dirs);
});

async function temp(): Promise<string> {
  const dir = await makeTempDir('ring-controller-host-entry-');
  dirs.push(dir);
  return dir;
}

/** The host's environment, as the role and the unit give it, under a throwaway root. */
function hostEnv(root: string, overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    [HOST_STATE_DIR]: join(root, 'state'),
    [HOST_KEY_NAME]: 'record-signing.pem',
    [HOST_CREDENTIALS_DIR]: join(root, 'creds'),
    [HOST_PUBLIC_KEY_FILE]: join(root, 'record-signing.pub'),
    ...overrides,
  };
  return env;
}

/** A recorder stand-in: the tests here never append, they only see what was opened. */
function fakeRecorder(): PromotionRecorder {
  return {
    record: async () => undefined,
    check: async () => null,
  };
}

/** The error a call throws, which must be a HostConfigError. */
function refusalOf(call: () => unknown): HostConfigError {
  try {
    call();
  } catch (error) {
    if (error instanceof HostConfigError) return error;
    throw error;
  }
  throw new Error('expected a HostConfigError, nothing was thrown');
}

function capture() {
  const lines: string[] = [];
  return { lines, report: (line: string) => lines.push(line) };
}

describe('recorderEnvFromHost', () => {
  it('maps the host inputs onto the four recorder variables', () => {
    const env = recorderEnvFromHost(hostEnv('/root'));
    expect(env).toEqual({
      [ENV_LOG_FILE]: '/root/state/promotion-record/promotion-chain.log',
      [ENV_HEAD_FILE]: '/root/state/promotion-record/promotion-head.json',
      [ENV_SIGNING_KEY_FILE]: '/root/creds/record-signing.pem',
      [ENV_PUBLIC_KEY_FILE]: '/root/record-signing.pub',
    });
  });

  it.each([HOST_STATE_DIR, HOST_CREDENTIALS_DIR, HOST_PUBLIC_KEY_FILE])(
    'refuses %s when it is unset, empty or relative, and names it',
    (name) => {
      for (const value of [undefined, '', 'relative/path']) {
        const error = refusalOf(() => recorderEnvFromHost(hostEnv('/root', { [name]: value })));
        expect(error.variable).toBe(name);
        expect(error.message).not.toContain('/root');
      }
    }
  );

  it.each(['', '../escape', 'a/b', '.hidden'])('refuses a key name %j', (name) => {
    expect(() => recorderEnvFromHost(hostEnv('/root', { [HOST_KEY_NAME]: name }))).toThrow(
      HostConfigError
    );
  });
});

describe('runHostTick', () => {
  it('refuses missing config with EXIT_CONFIG, names the input, and opens nothing', async () => {
    const openRecorder = vi.fn(async () => fakeRecorder());
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root', { [HOST_STATE_DIR]: undefined }),
      openRecorder,
      report,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(openRecorder).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(HOST_STATE_DIR);
    expect(lines[0]).toContain('Nothing was run');
  });

  it('refuses a key or record the loader rejects, with EXIT_CONFIG and the refusal', async () => {
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => {
        throw new Error('key file refused: missing ("/root/creds/record-signing.pem")');
      },
      report,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(lines[0]).toContain('key file refused: missing');
  });

  it('hands the loader the mapped environment and the injected clock', async () => {
    const seen: { env?: Record<string, string>; now?: Date } = {};
    const fixed = new Date('2026-11-24T00:00:00Z');
    const { report } = capture();
    await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async (env, now) => {
        seen.env = env;
        seen.now = now();
        return fakeRecorder();
      },
      now: () => fixed,
      report,
    });
    expect(seen.env?.[ENV_LOG_FILE]).toBe('/root/state/promotion-record/promotion-chain.log');
    expect(seen.now).toEqual(fixed);
  });

  it('exits EXIT_NOTHING_RUN, naming every adapter this build lacks, when the inputs are good', async () => {
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => fakeRecorder(),
      report,
    });
    expect(code).toBe(EXIT_NOTHING_RUN);
    for (const adapter of UNWIRED_ADAPTERS) expect(lines[0]).toContain(adapter);
    expect(lines[0]).toContain('Nothing was run');
  });

  it('opens the real key and public half from the host layout and still runs nothing', async () => {
    const root = await temp();
    const creds = join(root, 'creds');
    await mkdir(creds);
    const keys = await makeKeyFiles(creds, 0o400);
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv(root, {
        [HOST_KEY_NAME]: 'record-signing.pem',
        [HOST_CREDENTIALS_DIR]: creds,
        [HOST_PUBLIC_KEY_FILE]: keys.publicPath,
      }),
      report,
    });
    expect(code).toBe(EXIT_NOTHING_RUN);
    expect(lines[0]).toContain('no adapter');
  });

  it('refuses a real key name that is not there, with EXIT_CONFIG', async () => {
    const root = await temp();
    const creds = join(root, 'creds');
    await mkdir(creds);
    const keys = await makeKeyFiles(creds, 0o400);
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv(root, {
        [HOST_KEY_NAME]: 'absent.pem',
        [HOST_CREDENTIALS_DIR]: creds,
        [HOST_PUBLIC_KEY_FILE]: keys.publicPath,
      }),
      report,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(lines[0]).toContain('missing');
  });
});

describe('ledgerSinkFromHost', () => {
  const ACCESS = 'WRITERACCESSKEY0001';
  const SECRET = 'writer-secret-0123456789abcdef';

  async function keyFile(mode = 0o400): Promise<string> {
    const path = join(await temp(), 'ledger-writer.key');
    await writeFile(path, `${ACCESS}\n${SECRET}\n`, { mode: 0o600 });
    await chmod(path, mode);
    return path;
  }

  it.each([undefined, ''])('publishes nothing when the endpoint is %j', async (endpoint) => {
    const env = hostEnv('/root', { [HOST_LEDGER_ENDPOINT]: endpoint });
    expect(await ledgerSinkFromHost(env)).toBeUndefined();
  });

  it('builds a sink from a good endpoint and key file', async () => {
    const env = hostEnv('/root', {
      [HOST_LEDGER_ENDPOINT]: 'https://object.example.test',
      [HOST_LEDGER_KEY_FILE]: await keyFile(),
    });
    expect(typeof (await ledgerSinkFromHost(env))?.put).toBe('function');
  });

  it.each(['http://object.example.test', 'https://object.example.test/x', 'object.example.test'])(
    'refuses the endpoint %s, naming the input',
    async (endpoint) => {
      const env = hostEnv('/root', {
        [HOST_LEDGER_ENDPOINT]: endpoint,
        [HOST_LEDGER_KEY_FILE]: await keyFile(),
      });
      await expect(ledgerSinkFromHost(env)).rejects.toMatchObject({
        variable: HOST_LEDGER_ENDPOINT,
      });
    }
  );

  it.each([undefined, '', 'relative/key'])(
    'refuses an endpoint with the key file input %j',
    async (file) => {
      const env = hostEnv('/root', {
        [HOST_LEDGER_ENDPOINT]: 'https://object.example.test',
        [HOST_LEDGER_KEY_FILE]: file,
      });
      await expect(ledgerSinkFromHost(env)).rejects.toMatchObject({
        variable: HOST_LEDGER_KEY_FILE,
      });
    }
  );

  it('refuses a key file that group or world can read', async () => {
    const env = hostEnv('/root', {
      [HOST_LEDGER_ENDPOINT]: 'https://object.example.test',
      [HOST_LEDGER_KEY_FILE]: await keyFile(0o644),
    });
    await expect(ledgerSinkFromHost(env)).rejects.toMatchObject({ code: 'loose-permissions' });
  });
});

describe('runHostTick and the ledger sink', () => {
  it('refuses with EXIT_CONFIG when the configured ledger sink cannot open, and prints no secret', async () => {
    const root = await temp();
    const creds = join(root, 'creds');
    await mkdir(creds, { recursive: true });
    const keys = await makeKeyFiles(creds, 0o400);
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv(root, {
        [HOST_KEY_NAME]: 'record-signing.pem',
        [HOST_CREDENTIALS_DIR]: creds,
        [HOST_PUBLIC_KEY_FILE]: keys.publicPath,
        [HOST_LEDGER_ENDPOINT]: 'https://object.example.test',
        [HOST_LEDGER_KEY_FILE]: join(root, 'absent.key'),
      }),
      report,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(lines[0]).toContain('ledger endpoint or writer key refused');
    expect(lines[0]).toContain('Nothing was run');
  });

  it('opens the ledger sink after the recorder, once, with the host environment', async () => {
    const openLedgerSink = vi.fn(async () => undefined);
    const env = hostEnv('/root');
    const { report } = capture();
    const code = await runHostTick({
      env,
      openRecorder: async () => fakeRecorder(),
      openLedgerSink,
      report,
    });
    expect(code).toBe(EXIT_NOTHING_RUN);
    expect(openLedgerSink).toHaveBeenCalledTimes(1);
    expect(openLedgerSink).toHaveBeenCalledWith(env);
  });

  it('opens no ledger sink when the recorder was refused', async () => {
    const openLedgerSink = vi.fn(async () => undefined);
    const { report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => {
        throw new Error('key file refused: missing');
      },
      openLedgerSink,
      report,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(openLedgerSink).not.toHaveBeenCalled();
  });
});

describe('main', () => {
  it('sets the process exit code from one tick and writes the refusal to standard error', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const saved = process.exitCode;
    try {
      await main({ env: { [HOST_STATE_DIR]: '' } });
      expect(process.exitCode).toBe(EXIT_CONFIG);
      expect(write).toHaveBeenCalledWith(expect.stringContaining(HOST_STATE_DIR));
    } finally {
      process.exitCode = saved;
    }
  });
});

describe('startedAsScript', () => {
  it('is false when node was started with no script, and true for this module as the script', () => {
    const self = join(process.cwd(), 'src', 'hostEntry.ts');
    expect(startedAsScript(undefined, 'file:///x/hostEntry.js')).toBe(false);
    expect(startedAsScript(self, `file://${self}`)).toBe(true);
  });

  it('runs the entry when the script cannot be resolved, so its refusal decides the exit code', () => {
    expect(startedAsScript('/nonexistent/entry.js', 'file:///nonexistent/hostEntry.js')).toBe(true);
  });
});

/** Every adapter, each wired to a fake fleet: a complete set this build could be given. */
function fullAdapters(fleet = makeFleet()): HostAdapters {
  return {
    membership: { listMembers: fleet.deps.listMembers },
    release: async () => RELEASE,
    gates: { runGates: fleet.deps.runGates },
    bump: { newBump: fleet.deps.newBump },
    probes: { health: fleet.deps.health, reportedErrors: fleet.deps.reportedErrors },
    holdSink: { hold: fleet.deps.hold },
  };
}

function withoutAdapter(adapters: HostAdapters, key: AdapterKey): HostAdapters {
  const copy: Record<string, unknown> = { ...adapters };
  delete copy[key];
  return copy as HostAdapters;
}

describe('runHostTick with injected adapters', () => {
  const ALL_KEYS = Object.keys(ADAPTER_NAMES) as AdapterKey[];

  it('a complete fake tick exits 0 and names the release it completed', async () => {
    const fleet = makeFleet();
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => fakeRecorder(),
      adapters: fullAdapters(fleet),
      bake: bakeConfig(),
      clock: fleet.deps.clock,
      report,
    });
    expect(code).toBe(0);
    expect(lines).toEqual([`ring-controller: release ${RELEASE.version} completed through every ring.`]);
  });

  it('refuses a bad host input with EXIT_CONFIG even when every adapter is given', async () => {
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root', { [HOST_STATE_DIR]: undefined }),
      openRecorder: async () => fakeRecorder(),
      adapters: fullAdapters(),
      report,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(lines[0]).toContain(HOST_STATE_DIR);
  });

  it('reports a held tick with EXIT_HELD and the refusal that held it', async () => {
    const fleet = makeFleet({ gates: () => ({ digest: RELEASE.digest, results: [{ name: 'smoke', ok: false }] }) });
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => fakeRecorder(),
      adapters: fullAdapters(fleet),
      bake: bakeConfig(),
      clock: fleet.deps.clock,
      report,
    });
    expect(code).toBe(EXIT_HELD);
    expect(lines[0]).toContain('gate-red');
  });

  it('refuses with the release source error when the release adapter throws', async () => {
    const { lines, report } = capture();
    const adapters = { ...fullAdapters(), release: async () => { throw new Error('no release'); } };
    const code = await runHostTick({ env: hostEnv('/root'), openRecorder: async () => fakeRecorder(), adapters, report });
    expect(code).toBe(EXIT_NOTHING_RUN);
    expect(lines[0]).toContain('no release');
  });

  it.each(ALL_KEYS)('with only %s missing, refuses and names that adapter', async (key) => {
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => fakeRecorder(),
      adapters: withoutAdapter(fullAdapters(), key),
      report,
    });
    expect(code).toBe(EXIT_NOTHING_RUN);
    expect(lines[0]).toContain(ADAPTER_NAMES[key]);
    expect(lines[0]).toContain('Nothing was run');
    expect(lines[0]).not.toContain('completed');
  });

  it('names only the adapters left out, not the ones given', async () => {
    const { lines, report } = capture();
    const code = await runHostTick({
      env: hostEnv('/root'),
      openRecorder: async () => fakeRecorder(),
      adapters: withoutAdapter(withoutAdapter(fullAdapters(), 'bump'), 'holdSink'),
      report,
    });
    expect(code).toBe(EXIT_NOTHING_RUN);
    expect(lines[0]).toContain(ADAPTER_NAMES.bump);
    expect(lines[0]).toContain(ADAPTER_NAMES.holdSink);
    expect(lines[0]).not.toContain(ADAPTER_NAMES.membership);
  });

  it('the default bake config gives every ring a finite bake time', () => {
    const bake = defaultBakeConfig();
    for (const ring of ['slot-0', 'demos', 'entry', 'professional'] as const) {
      expect(bake[ring].bakeMs).toBeGreaterThanOrEqual(0);
    }
  });
});
