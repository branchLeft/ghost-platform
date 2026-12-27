import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT, runCli, type RunResult } from '../../src/index.js';
import { APPROVAL } from '../support/doubles.js';
import { Workdir } from '../support/workdir.js';

/**
 * With `rollout` absent from the configuration, one approval's run prints exactly what it printed
 * before the rollout existed: the one result line on stdout, and no rollout line on stderr.
 */
let work: Workdir;
beforeEach(async () => {
  work = await Workdir.create();
});
afterEach(async () => {
  await work.remove();
});

describe('runCli with the rollout switched off', () => {
  it('prints the run result and nothing about a rollout', async () => {
    const config = await work.deployment();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['--config', config, '--approval-id', APPROVAL.approvalId], {
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
      env: { PATH: process.env['PATH'] },
    });

    expect(code).toBe(EXIT.complete);
    expect(stdout).toHaveLength(1);
    expect((JSON.parse(stdout[0] ?? '') as RunResult).status).toBe('complete');
    expect(stderr.filter((l) => l.includes('rollout'))).toEqual([]);
  });
});
