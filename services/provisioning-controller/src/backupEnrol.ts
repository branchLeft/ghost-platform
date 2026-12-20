import { spawn } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { childEnvironment, type Env } from './commandHost.js';
import { PermanentStepError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';

/**
 * The `enrol-backups` step, carried out on ops1 by the controller's own account. The account
 * runs exactly one root program, through sudo, with one argument: the tenant's slug. That program
 * (shared-infra's `branchleft-enrol-tenant-backup-entry`) reads the tenant's record itself and
 * refuses anything it cannot check, so this side only passes the slug, reads one receipt line and
 * records it. No secret, key or path travels here: the receipt holds the tenant, the public
 * recipient and the dump's object name.
 */

/** The root program's installed path. Fixed here: a deployment cannot point the controller at another program. */
export const BACKUP_ENROL_PROGRAM = '/usr/local/sbin/branchleft-enrol-tenant-backup-entry';
export const SUDO_PROGRAM = '/usr/bin/sudo';

/** The enrolment's own exit codes (enrol_tenant_backup.py): 3 half enrolled, 4 wrong key, 5 first dump, 6 rollback incomplete. */
const EXIT_OK = 0;
const EXIT_HALF_ENROLLED = 3;
const EXIT_WRONG_KEY = 4;
const EXIT_FIRST_DUMP = 5;
const EXIT_ROLLBACK_INCOMPLETE = 6;

export const RECEIPT_PREFIX = 'enrol_tenant_backup: receipt ';
const SLUG_PATTERN = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
const MAX_SLUG_LENGTH = 26;
const RECIPIENT_PATTERN = /^age1[a-z0-9]{58}$/;
const DUMP_PATTERN = /^[a-z]+:[A-Za-z0-9/._-]{1,512}$/;
const RECEIPT_KEYS = ['dump', 'recipient', 'status', 'tenant'] as const;
const MAX_OUTPUT_BYTES = 64 * 1024;
/** The program's first-dump wait is two hours and ten minutes; the controller waits a little longer. */
export const ENROL_TIMEOUT_MS = (2 * 3600 + 720) * 1000;

/** One line of the root program's output, recorded once per tenant. Public values only. */
export interface BackupReceipt {
  readonly tenant: string;
  readonly status: 'enrolled' | 'already-enrolled';
  readonly recipient: string;
  readonly dump?: string;
}

/** Where receipts are recorded. The controller's own state; never a secret store. */
export interface BackupReceipts {
  append(receipt: BackupReceipt): Promise<void>;
}

/** Appends one JSON line per receipt to a file the controller owns. */
export class FileBackupReceipts implements BackupReceipts {
  constructor(private readonly path: string) {}

  async append(receipt: BackupReceipt): Promise<void> {
    await appendFile(this.path, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  }
}

/** The result of one call to the root program. Its output is read only for the receipt line. */
export interface ProgramResult {
  readonly status: number | null;
  readonly stdout: string;
}

export type ProgramRunner = (
  argv: readonly string[],
  env: Env,
  timeoutMs: number
) => Promise<ProgramResult>;

/** Runs argv without a shell, with a minimal environment, stdin closed, and output capped. */
export const runProgram: ProgramRunner = (argv, env, timeoutMs) =>
  new Promise((resolve, reject) => {
    const [program = '', ...args] = argv;
    let out = '';
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const child = spawn(program, args, { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('the backup enrolment timed out')));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (out.length < MAX_OUTPUT_BYTES) out += chunk.toString('utf8');
    });
    child.once('error', () =>
      finish(() => reject(new Error('the backup enrolment could not be started')))
    );
    child.once('close', (status) => finish(() => resolve({ status, stdout: out })));
  });

/**
 * Reads the receipt the enrolment printed for `tenant`. Exactly the expected keys, the tenant
 * named back, a public recipient and a well-formed dump name; anything else is refused, and the
 * refusal never echoes what was read.
 */
export function parseReceipt(stdout: string, tenant: string): BackupReceipt {
  const lines = stdout.split('\n').filter((line) => line.startsWith(RECEIPT_PREFIX));
  if (lines.length !== 1)
    throw new PermanentStepError(
      'the backup enrolment printed no single receipt; nothing recorded'
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse((lines[0] ?? '').slice(RECEIPT_PREFIX.length));
  } catch {
    throw new PermanentStepError('the backup receipt is not JSON; nothing recorded');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PermanentStepError('the backup receipt is not an object; nothing recorded');
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length < 3 || keys.some((k) => !(RECEIPT_KEYS as readonly string[]).includes(k))) {
    throw new PermanentStepError('the backup receipt holds keys it should not; nothing recorded');
  }
  const { tenant: named, status, recipient, dump } = record;
  if (named !== tenant)
    throw new PermanentStepError('the backup receipt names another tenant; nothing recorded');
  if (status !== 'enrolled' && status !== 'already-enrolled') {
    throw new PermanentStepError('the backup receipt has an unknown status; nothing recorded');
  }
  if (typeof recipient !== 'string' || !RECIPIENT_PATTERN.test(recipient)) {
    throw new PermanentStepError(
      'the backup receipt has no valid public recipient; nothing recorded'
    );
  }
  if (dump !== undefined && (typeof dump !== 'string' || !DUMP_PATTERN.test(dump))) {
    throw new PermanentStepError('the backup receipt has a malformed dump name; nothing recorded');
  }
  return {
    tenant,
    status,
    recipient,
    ...(dump !== undefined && { dump }),
  } as BackupReceipt;
}

/** The `enrol-backups` entry point. Refuses without a slug; never runs anything else. */
export class BackupEnrolHost implements HostEntryPoint {
  constructor(
    private readonly receipts: BackupReceipts,
    private readonly env: Env,
    private readonly program: ProgramRunner = runProgram
  ) {}

  async run(request: StepRequest): Promise<void> {
    const slug = request.inputs['tenantSlug'];
    if (typeof slug !== 'string' || slug.length > MAX_SLUG_LENGTH || !SLUG_PATTERN.test(slug)) {
      throw new PermanentStepError(
        'the step has no valid tenant slug, so no backup enrolment was run; the register must hold the slug'
      );
    }
    let result: ProgramResult;
    try {
      result = await this.program(
        [SUDO_PROGRAM, '-n', '--', BACKUP_ENROL_PROGRAM, slug],
        childEnvironment(this.env),
        ENROL_TIMEOUT_MS
      );
    } catch (cause) {
      // The program's own message is a fixed sentence of ours; it never carries output.
      throw new Error(cause instanceof Error ? cause.message : 'the backup enrolment failed');
    }
    switch (result.status) {
      case EXIT_OK:
        await this.receipts.append(parseReceipt(result.stdout, slug));
        return;
      case EXIT_HALF_ENROLLED:
        throw new PermanentStepError(
          `tenant ${slug} is half enrolled for backups: resolve it by name (enrol_tenant_backup.md); it is not repeated blindly`
        );
      case EXIT_WRONG_KEY:
        throw new PermanentStepError(
          `tenant ${slug}'s first dump does not open with its own key: the tenant is not listed`
        );
      case EXIT_FIRST_DUMP:
        throw new PermanentStepError(
          `tenant ${slug} is enrolled but its first dump is not verified: NOT complete; the nightly run retries it`
        );
      case EXIT_ROLLBACK_INCOMPLETE:
        throw new PermanentStepError(
          `tenant ${slug}: a failed enrolment could not be rolled back; the owner must look`
        );
      case null:
        throw new Error(
          `the backup enrolment for ${slug} ended without a status; it may be retried`
        );
      default:
        throw new PermanentStepError(
          `the backup enrolment refused ${slug} (exit ${result.status}); nothing recorded`
        );
    }
  }
}
