import { readFile } from 'node:fs/promises';
import { vi } from 'vitest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT, runCli } from '../../src/index.js';
import { APPROVAL } from '../support/doubles.js';
import { Workdir } from '../support/workdir.js';

/**
 * `--config PATH --rollout`: the rollout pass alone, with no approval. One line on stderr, exit 0
 * for every state the pass can end in; a usage error with `--approval-id`; a refusal with the switch
 * off, and nothing is run or written.
 */

// Makes the rollout's own set-up throw, so `rolloutRunFor` fails and the settings stop is taken.
const failSetUp = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/rolloutWiring.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/rolloutWiring.js')>();
  return {
    ...actual,
    resolveRolloutSites: (...args: Parameters<typeof actual.resolveRolloutSites>) => {
      if (failSetUp.on) throw new Error('set-up refused');
      return actual.resolveRolloutSites(...args);
    },
  };
});

let work: Workdir;
beforeEach(async () => {
  work = await Workdir.create();
});
afterEach(async () => {
  failSetUp.on = false;
  await work.remove();
});

function io() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    options: {
      stdout: (l: string) => stdout.push(l),
      stderr: (l: string) => stderr.push(l),
      env: { PATH: process.env['PATH'] },
    },
  };
}

describe('runCli --rollout', () => {
  it('refuses --rollout together with --approval-id as a usage error, and names both flags', async () => {
    const config = await work.deployment();
    const run = io();
    const code = await runCli(
      ['--config', config, '--rollout', '--approval-id', APPROVAL.approvalId],
      run.options
    );
    expect(code).toBe(EXIT.usage);
    expect(run.stdout).toEqual([]);
    expect(run.stderr.join('\n')).toContain('--rollout takes --config and nothing else');
  });

  it('with the switch off, refuses (exit 2), prints no rollout line and runs nothing', async () => {
    const config = await work.deployment();
    const run = io();
    const code = await runCli(['--config', config, '--rollout'], run.options);
    expect(code).toBe(EXIT.refused);
    expect(run.stdout).toEqual([]);
    expect(run.stderr.filter((l) => l.startsWith('rollout state='))).toEqual([]);
  });
});

const SSH_ENTRY = {
  keyFile: '/etc/controller/entry_key',
  knownHostsFile: '/etc/controller/known_hosts',
  jumpHops: [],
  target: { user: 'tenant-entry', host: 'app1.example.test' },
  inputs: { secretsFile: '/etc/controller/secrets', stackFile: '/etc/controller/stack' },
  releaseRecord: {
    store: {
      endpoint: 'https://objects.example.test',
      bucket: 'release-records',
      region: 'eu-west-2',
      credentialsFile: '/etc/controller/reader.credentials',
    },
    trustedKeysFile: '/etc/controller/release-keys.pem',
  },
};

describe('runCli --rollout with settings that cannot be used', () => {
  it('writes the settings stop to the metrics file, so the stop alert can fire', async () => {
    const metrics = `${work.dir}/rollout.prom`;
    const config = await work.deployment({
      sshEntry: SSH_ENTRY,
      dbEntry: {
        target: { user: 'tenantdb', host: 'db1.example.test' },
        handOverDir: work.path('hand-over'),
      },
      rollout: { enabled: true, sites: ['no-such-site'], controllerUid: 0, metricsFile: metrics },
    });
    failSetUp.on = true;
    const run = io();
    const code = await runCli(['--config', config, '--rollout'], run.options);
    expect(code).toBe(EXIT.complete);
    expect(run.stderr.join('\n')).toContain('rollout-settings');
    const text = await readFile(metrics, 'utf8');
    expect(text).toContain(
      'ghost_platform_rollout_stopped{reason="rollout-settings",release="-"} 1'
    );
  });
});
