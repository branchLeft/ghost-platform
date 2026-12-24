import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT, runCli } from '../../src/index.js';
import { APPROVAL } from '../support/doubles.js';
import { Workdir } from '../support/workdir.js';

/**
 * `--config PATH --rollout`: the rollout pass alone, with no approval. One line on stderr, exit 0
 * for every state the pass can end in; a usage error with `--approval-id`; a refusal with the switch
 * off, and nothing is run or written.
 */
let work: Workdir;
beforeEach(async () => {
  work = await Workdir.create();
});
afterEach(async () => {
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
