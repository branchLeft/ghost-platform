import { chmod, readFile, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PermanentStepError,
  SlotDeployHost,
  SshEntryTransport,
  TENANT_IMAGE,
  hostImageOf,
  prefetchTenantImage,
  type HostEntryPoint,
  type StepId,
  type StepRequest,
} from '../../src/index.js';
import { invalidSshSettings } from '../../src/sshEntryTransport.js';
import { Workdir } from '../support/workdir.js';

const DIGEST = `sha256:${'cd'.repeat(32)}`;
const IMAGE = `${TENANT_IMAGE}@${DIGEST}`;
const KEY_FILE = '/var/lib/controller/slot-keys/slot-one.key';

const request = (id: StepId, inputs: StepRequest['inputs']): StepRequest => ({
  key: `t/${id}`,
  id,
  idempotencyKey: `t/${id}@d`,
  inputs,
});
const firstDeploy = (): StepRequest =>
  request('first-deploy', { slot: 'slot-one', imageDigest: DIGEST });

interface Fake {
  host: SlotDeployHost;
  deploys: string[][];
  statusCalls: string[][];
  prefetchCalls: string[][];
}

function fake(stdout: string, opts: { requireImage?: boolean; statusCode?: number } = {}): Fake {
  const deploys: string[][] = [];
  const statusCalls: string[][] = [];
  const prefetchCalls: string[][] = [];
  const fallback: HostEntryPoint = { run: async () => undefined };
  const host = new SlotDeployHost({
    keys: { privateKeyPath: async () => KEY_FILE },
    fallback,
    ...(opts.requireImage !== undefined && { requireImage: opts.requireImage }),
    transport: {
      deploy: async (keyFile, user, image) => {
        deploys.push([keyFile, user, image]);
        return 0;
      },
      statusWithImage: async (slug, image) => {
        statusCalls.push([slug, image]);
        return { code: opts.statusCode ?? 0, stdout, stderr: '' };
      },
      prefetch: async (slug, image) => {
        prefetchCalls.push([slug, image]);
        return { code: 0, stdout: '', stderr: '' };
      },
    },
  });
  return { host, deploys, statusCalls, prefetchCalls };
}

describe('hostImageOf', () => {
  it('reads exactly one image= line, and treats anything else as unreported', () => {
    expect(hostImageOf('claimed-here=yes\nimage=yes\n')).toBe('present');
    expect(hostImageOf('image=no')).toBe('absent');
    expect(hostImageOf('image=yes\r\n')).toBe('present');
    expect(hostImageOf('claimed-here=yes\n')).toBe('unreported');
    expect(hostImageOf('')).toBe('unreported');
    expect(hostImageOf('image=yes\nimage=no\n')).toBe('unreported');
    expect(hostImageOf('image=maybe\n')).toBe('unreported');
    expect(hostImageOf('image=\n')).toBe('unreported');
  });
});

describe('SlotDeployHost image precondition', () => {
  it('is off by default: asks nothing and deploys even when the host says image=no', async () => {
    const f = fake('image=no\n');
    await f.host.run(firstDeploy());
    expect(f.statusCalls).toEqual([]);
    expect(f.deploys).toHaveLength(1);
  });

  it('when on, asks the host about the exact image, then deploys', async () => {
    const f = fake('claimed-here=no\nimage=yes\n', { requireImage: true });
    await f.host.run(firstDeploy());
    expect(f.statusCalls).toEqual([['slot-one', IMAGE]]);
    expect(f.deploys).toEqual([[KEY_FILE, 'deploy', IMAGE]]);
    expect(f.prefetchCalls).toEqual([]);
  });

  it('when on, refuses an absent image before any deploy, with a readable reason', async () => {
    const f = fake('image=no\n', { requireImage: true });
    const error = await f.host.run(firstDeploy()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermanentStepError);
    expect((error as Error).message).toContain(`does not hold ${IMAGE}`);
    expect((error as Error).message).toContain('Nothing has been started');
    expect(f.deploys).toEqual([]);
    expect(f.prefetchCalls).toEqual([]);
  });

  it('when on, refuses a host with no image= line (older host) with its own reason, not as present', async () => {
    const f = fake('claimed-here=yes\n', { requireImage: true });
    const error = await f.host.run(firstDeploy()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermanentStepError);
    expect((error as Error).message).toContain('older host');
    expect((error as Error).message).toContain('not taken as present');
    expect(f.deploys).toEqual([]);
  });

  it('when on, refuses an ambiguous image line as unreported', async () => {
    const f = fake('image=yes\nimage=no\n', { requireImage: true });
    await expect(f.host.run(firstDeploy())).rejects.toBeInstanceOf(PermanentStepError);
    expect(f.deploys).toEqual([]);
  });

  it('when on, a failed status is retried, never taken as present', async () => {
    const f = fake('image=yes\n', { requireImage: true, statusCode: 4 });
    const error = await f.host.run(firstDeploy()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentStepError);
    expect(f.deploys).toEqual([]);
  });
});

describe('prefetchTenantImage', () => {
  it('sends the image line for the slot to the prefetch verb', async () => {
    const calls: string[][] = [];
    await prefetchTenantImage(
      {
        prefetch: async (slug, image) => (
          calls.push([slug, image]),
          { code: 0, stdout: 'prefetch=done\n', stderr: '' }
        ),
      },
      'slot-one',
      DIGEST
    );
    expect(calls).toEqual([['slot-one', IMAGE]]);
  });

  it('is done only on prefetch=done with exit 0; refused is permanent, a failed pull is retried', async () => {
    const reply = (code: number, stdout: string) => ({
      prefetch: async () => ({ code, stdout, stderr: '' }),
    });
    await expect(prefetchTenantImage(reply(0, 'nothing\n'), 'slot-one', DIGEST)).rejects.toThrow(
      'did not confirm'
    );
    await expect(
      prefetchTenantImage(reply(1, 'refused: image-reference\n'), 'slot-one', DIGEST)
    ).rejects.toBeInstanceOf(PermanentStepError);
    const pull = await prefetchTenantImage(reply(4, 'failed: pull\n'), 'slot-one', DIGEST).catch(
      (e: unknown) => e
    );
    expect(pull).toBeInstanceOf(Error);
    expect(pull).not.toBeInstanceOf(PermanentStepError);
  });

  it('refuses a digest that is not sha256 with 64 hex digits, before any call', async () => {
    const calls: string[][] = [];
    const transport = {
      prefetch: async (slug: string, image: string) => (
        calls.push([slug, image]),
        { code: 0, stdout: '', stderr: '' }
      ),
    };
    for (const bad of ['latest', 'sha256:abc', `${DIGEST}\nx`]) {
      await expect(prefetchTenantImage(transport, 'slot-one', bad)).rejects.toBeInstanceOf(
        PermanentStepError
      );
    }
    expect(calls).toEqual([]);
  });
});

describe('SshEntryTransport image verbs and settings', () => {
  let work: Workdir;
  beforeEach(async () => {
    work = await Workdir.create();
  });
  afterEach(async () => {
    await work.remove();
  });

  async function transport(): Promise<SshEntryTransport> {
    const program = work.path('ssh');
    await writeFile(
      program,
      [
        '#!/bin/sh',
        `echo "$*" > ${work.path('args.log')}`,
        `cat > ${work.path('stdin.txt')}`,
        'echo "image=yes"',
        'exit 0',
        '',
      ].join('\n')
    );
    await chmod(program, 0o755);
    return new SshEntryTransport({
      keyFile: '/etc/controller/entry_key',
      knownHostsFile: '/etc/controller/known_hosts',
      jumpHops: [],
      target: { user: 'tenant-entry', host: 'app1.example.test' },
      sshProgram: program,
    });
  }

  it('status with the image and prefetch both send the verb, the slot, and the image line', async () => {
    const t = await transport();
    const status = await t.statusWithImage('slot-one', IMAGE);
    expect(status.stdout).toContain('image=yes');
    expect(
      (await readFile(work.path('args.log'), 'utf8')).trim().endsWith(' status slot-one')
    ).toBe(true);
    expect(await readFile(work.path('stdin.txt'), 'utf8')).toBe(`${IMAGE}\n`);
    await t.prefetch('slot-one', IMAGE);
    expect(
      (await readFile(work.path('args.log'), 'utf8')).trim().endsWith(' prefetch slot-one')
    ).toBe(true);
    expect(await readFile(work.path('stdin.txt'), 'utf8')).toBe(`${IMAGE}\n`);
  });

  it('gives prefetch its own 600 s limit and leaves status at the configured one', async () => {
    const program = work.path('ssh-slow');
    await writeFile(
      program,
      ['#!/bin/sh', 'cat > /dev/null', 'sleep 2', 'echo "prefetch=done"', 'exit 0', ''].join('\n')
    );
    await chmod(program, 0o755);
    const t = new SshEntryTransport({
      keyFile: '/etc/controller/entry_key',
      knownHostsFile: '/etc/controller/known_hosts',
      jumpHops: [],
      target: { user: 'tenant-entry', host: 'app1.example.test' },
      sshProgram: program,
      timeoutMs: 1000,
    });
    // The configured limit (1 s) is shorter than the program's 2 s: a status call is cut off ...
    await expect(t.statusWithImage('slot-one', IMAGE)).rejects.toThrow(
      /did not answer within 1000 ms/
    );
    // ... and prefetch, with its own 600 s limit, is not.
    const reply = await t.prefetch('slot-one', IMAGE);
    expect(reply.code).toBe(0);
    expect(reply.stdout).toContain('prefetch=done');
  }, 15000);

  it('a status with no payload still closes standard input, so the host reads to its end', async () => {
    const program = work.path('ssh-status');
    await writeFile(
      program,
      [
        '#!/bin/sh',
        `cat > ${work.path('status-stdin.txt')}`,
        'echo "claimed-here=no"',
        'exit 0',
        '',
      ].join('\n')
    );
    await chmod(program, 0o755);
    const t = new SshEntryTransport({
      keyFile: '/etc/controller/entry_key',
      knownHostsFile: '/etc/controller/known_hosts',
      jumpHops: [],
      target: { user: 'tenant-entry', host: 'app1.example.test' },
      sshProgram: program,
    });
    const reply = await t.send('status', 'slot-one');
    expect(reply.code).toBe(0);
    expect(await readFile(work.path('status-stdin.txt'), 'utf8')).toBe('');
  });

  it('refuses a non-digest image before any process starts', async () => {
    const t = await transport();
    await expect(t.statusWithImage('slot-one', 'img:latest')).rejects.toBeInstanceOf(
      PermanentStepError
    );
    await expect(t.prefetch('slot-one', `${IMAGE}\nx`)).rejects.toBeInstanceOf(PermanentStepError);
    await expect(readFile(work.path('args.log'), 'utf8')).rejects.toThrow();
  });

  it('a non-boolean requireImageBeforeDeploy is named as unusable', () => {
    const base = {
      keyFile: '/etc/controller/entry_key',
      knownHostsFile: '/etc/controller/known_hosts',
      jumpHops: [],
      target: { user: 'tenant-entry', host: 'app1.example.test' },
    };
    expect(invalidSshSettings({ ...base, requireImageBeforeDeploy: true })).toEqual([]);
    expect(
      invalidSshSettings({ ...base, requireImageBeforeDeploy: 'yes' as unknown as boolean })
    ).toEqual(['requireImageBeforeDeploy']);
  });
});
