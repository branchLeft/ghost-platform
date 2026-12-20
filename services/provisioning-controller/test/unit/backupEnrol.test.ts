import { describe, expect, it } from 'vitest';
import {
  BACKUP_ENROL_PROGRAM,
  BackupEnrolHost,
  SUDO_PROGRAM,
  parseReceipt,
  type BackupReceipt,
  type BackupReceipts,
  type ProgramResult,
  type ProgramRunner,
} from '../../src/backupEnrol.js';
import { ControllerHost } from '../../src/controllerHost.js';
import { PermanentStepError } from '../../src/errors.js';
import type { HostEntryPoint, StepRequest } from '../../src/executePorts.js';

const RECIPIENT = `age1${'q'.repeat(58)}`;
const RECEIPT = (fields: Record<string, unknown>): string =>
  `enrol_tenant_backup: receipt ${JSON.stringify(fields)}\n`;
const ENROLLED = RECEIPT({
  tenant: 'bravo',
  status: 'enrolled',
  recipient: RECIPIENT,
  dump: 'primary:dumps/bravo/x.sql.age',
});

class Receipts implements BackupReceipts {
  readonly got: BackupReceipt[] = [];
  async append(receipt: BackupReceipt): Promise<void> {
    this.got.push(receipt);
  }
}

interface Call {
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
}

function fakeProgram(result: ProgramResult): { run: ProgramRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: ProgramRunner = async (argv, env) => {
    calls.push({ argv, env: { ...env } });
    return result;
  };
  return { run, calls };
}

const request = (inputs: Record<string, string>): StepRequest => ({
  key: 'enrol-backups:bravo',
  id: 'enrol-backups',
  idempotencyKey: 'enrol-backups:bravo@x',
  inputs,
});

function hostWith(result: ProgramResult) {
  const receipts = new Receipts();
  const program = fakeProgram(result);
  const env = { PATH: '/usr/bin', CONTROLLER_TOKEN: 'not-for-the-child' };
  return { host: new BackupEnrolHost(receipts, env, program.run), receipts, calls: program.calls };
}

describe('parseReceipt', () => {
  it('reads one enrolment receipt for the tenant it names', () => {
    expect(parseReceipt(ENROLLED, 'bravo')).toEqual({
      tenant: 'bravo',
      status: 'enrolled',
      recipient: RECIPIENT,
      dump: 'primary:dumps/bravo/x.sql.age',
    });
  });

  it('refuses a receipt that names another tenant, an unknown key, a bad recipient or dump, or two receipts', () => {
    const cases: [string, string][] = [
      ['another tenant', RECEIPT({ tenant: 'alpha', status: 'enrolled', recipient: RECIPIENT })],
      [
        'an extra key',
        RECEIPT({ tenant: 'bravo', status: 'enrolled', recipient: RECIPIENT, identity: 'x' }),
      ],
      [
        'a private key in the recipient',
        RECEIPT({ tenant: 'bravo', status: 'enrolled', recipient: 'AGE-SECRET-KEY-1ABC' }),
      ],
      [
        'a malformed dump name',
        RECEIPT({ tenant: 'bravo', status: 'enrolled', recipient: RECIPIENT, dump: '../x' }),
      ],
      ['an unknown status', RECEIPT({ tenant: 'bravo', status: 'rolled', recipient: RECIPIENT })],
      ['two receipts', ENROLLED + ENROLLED],
      ['no receipt', 'enrol_tenant_backup: done\n'],
    ];
    for (const [name, text] of cases) {
      expect(() => parseReceipt(text, 'bravo'), name).toThrow(PermanentStepError);
    }
  });

  it('never echoes what it read in a refusal', () => {
    let message = '';
    try {
      parseReceipt(
        RECEIPT({ tenant: 'bravo', status: 'enrolled', recipient: 'AGE-SECRET-KEY-1SECRETVALUE' }),
        'bravo'
      );
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain('PermanentStepError');
    expect(message).not.toContain('SECRETVALUE');
  });
});

describe('BackupEnrolHost', () => {
  it('runs only the fixed root program through sudo, with the slug as the one argument and a minimal environment', async () => {
    const { host, receipts, calls } = hostWith({ status: 0, stdout: ENROLLED });
    await host.run(request({ tenantSlug: 'bravo' }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual([SUDO_PROGRAM, '-n', '--', BACKUP_ENROL_PROGRAM, 'bravo']);
    expect(calls[0]?.env).not.toHaveProperty('CONTROLLER_TOKEN');
    expect(receipts.got).toEqual([
      {
        tenant: 'bravo',
        status: 'enrolled',
        recipient: RECIPIENT,
        dump: 'primary:dumps/bravo/x.sql.age',
      },
    ]);
  });

  it('refuses without a valid slug and runs nothing', async () => {
    const slugs: (string | undefined)[] = [
      undefined,
      '',
      '../bravo',
      '-bravo',
      'Bravo',
      'bra_vo',
      'bravo/x',
      'bravo x',
      'a'.repeat(27),
    ];
    for (const slug of slugs) {
      const { host, calls, receipts } = hostWith({ status: 0, stdout: ENROLLED });
      const inputs = slug === undefined ? {} : { tenantSlug: slug };
      await expect(host.run(request(inputs)), String(slug)).rejects.toBeInstanceOf(
        PermanentStepError
      );
      expect(calls).toHaveLength(0);
      expect(receipts.got).toHaveLength(0);
    }
  });

  it('treats an already enrolled tenant as done, with its receipt', async () => {
    const already = RECEIPT({ tenant: 'bravo', status: 'already-enrolled', recipient: RECIPIENT });
    const { host, receipts } = hostWith({ status: 0, stdout: already });
    await host.run(request({ tenantSlug: 'bravo' }));
    expect(receipts.got[0]?.status).toBe('already-enrolled');
  });

  it('never claims a half-enrolled tenant complete, and never repeats it', async () => {
    const { host, receipts } = hostWith({ status: 3, stdout: '' });
    await expect(host.run(request({ tenantSlug: 'bravo' }))).rejects.toThrow(/half enrolled/);
    expect(receipts.got).toHaveLength(0);
  });

  it('does not claim complete when the first dump is not verified', async () => {
    const { host, receipts } = hostWith({ status: 5, stdout: '' });
    await expect(host.run(request({ tenantSlug: 'bravo' }))).rejects.toThrow(/NOT complete/);
    expect(receipts.got).toHaveLength(0);
  });

  it('records nothing when the program exits 0 without a receipt', async () => {
    const { host, receipts } = hostWith({ status: 0, stdout: 'enrol_tenant_backup: done\n' });
    await expect(host.run(request({ tenantSlug: 'bravo' }))).rejects.toBeInstanceOf(
      PermanentStepError
    );
    expect(receipts.got).toHaveLength(0);
  });

  it('retries a status-less end, and refuses every other failing status permanently', async () => {
    const dead = hostWith({ status: null, stdout: '' });
    const error: unknown = await dead.host
      .run(request({ tenantSlug: 'bravo' }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentStepError);
    for (const status of [1, 2, 4, 6]) {
      const { host } = hostWith({ status, stdout: '' });
      await expect(host.run(request({ tenantSlug: 'bravo' }))).rejects.toBeInstanceOf(
        PermanentStepError
      );
    }
  });
});

describe('ControllerHost routing', () => {
  const fallbackSeen: string[] = [];
  const fallback: HostEntryPoint = {
    run: async (r) => void fallbackSeen.push(r.id),
  };
  it('sends enrol-backups to the enrolment host when the deployment has one', async () => {
    const seen: string[] = [];
    const enrol: HostEntryPoint = { run: async (r) => void seen.push(r.id) };
    await new ControllerHost({ ensure: async () => undefined }, fallback, enrol).run(
      request({ tenantSlug: 'bravo' })
    );
    expect(seen).toEqual(['enrol-backups']);
    expect(fallbackSeen).toEqual([]);
  });

  it('sends enrol-backups to the configured fallback, which refuses, when there is no receipt place', async () => {
    const refuse: HostEntryPoint = {
      run: async () =>
        Promise.reject(new PermanentStepError('no host entry point is configured for controller')),
    };
    await expect(
      new ControllerHost({ ensure: async () => undefined }, refuse).run(
        request({ tenantSlug: 'bravo' })
      )
    ).rejects.toBeInstanceOf(PermanentStepError);
  });
});
