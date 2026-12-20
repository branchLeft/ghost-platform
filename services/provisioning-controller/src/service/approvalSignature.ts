import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

/**
 * The owner's approval of a promotion, signed once at the moment of approval so the demo host can
 * check the owner gave it without trusting the controller. The format is OpenSSH's own signature
 * (SSHSIG, `ssh-keygen -Y sign`), Ed25519, in the namespace below. The demo host checks it with
 * `ssh-keygen -Y verify` against its allowed-signers line for the principal below.
 *
 * The signed bytes are the canonical JSON of the fields in SIGNED_FIELDS: keys sorted, no spaces,
 * ASCII. `attempt_id` is not signed: a retry is a new attempt under the same approval, and the
 * demo host counts attempts itself.
 */
export const SIGNING_NAMESPACE = 'branchleft-promotion-approval';
export const SIGNING_PRINCIPAL = 'portal-approval';
export const SIGNED_FIELDS = [
  'slug',
  'demo_id',
  'promotion_id',
  'consent_record_id',
  'consent_recorded_at',
  'approval_id',
  'approved_at',
  'recipient',
  'expires_at',
] as const;

export type SignedField = (typeof SIGNED_FIELDS)[number];
export type SignedApproval = Readonly<Record<SignedField, string>>;

/** The switch's environment name, and the one it needs when on. Off unless set to `on`. */
export const SIGNING_ENABLED_VARIABLE = 'APPROVAL_SIGNING_ENABLED';
export const SIGNING_KEY_VARIABLE = 'APPROVAL_SIGNING_KEY_FILE';

export interface SigningConfig {
  readonly enabled: boolean;
  /** The private key file. Read by ssh-keygen only; its path is never logged. */
  readonly keyPath?: string;
}

/**
 * The signing switch from the environment. Off by default. On without a key file it refuses by
 * name, so a release cannot sign with a missing key and fail quietly.
 *
 * Raises:
 *   Error naming APPROVAL_SIGNING_KEY_FILE: the switch is on and no key file is given.
 */
export function loadSigningConfig(environment: Readonly<Record<string, string | undefined>>): SigningConfig {
  const enabled = environment[SIGNING_ENABLED_VARIABLE] === 'on';
  const keyPath = environment[SIGNING_KEY_VARIABLE];
  if (enabled && (keyPath === undefined || keyPath === '')) {
    throw new Error(
      `${SIGNING_KEY_VARIABLE} is required when ${SIGNING_ENABLED_VARIABLE} is on (approval-key-missing)`,
    );
  }
  return keyPath === undefined || keyPath === '' ? { enabled } : { enabled, keyPath };
}

/** The bytes that are signed: the signed fields, sorted by name, compact, ASCII. */
export function canonicalApproval(fields: SignedApproval): string {
  const sorted: Record<string, string> = {};
  for (const name of [...SIGNED_FIELDS].sort()) {
    const value = fields[name];
    if (typeof value !== 'string') {
      throw new Error(`approval field ${name} must be a string`);
    }
    sorted[name] = value;
  }
  return JSON.stringify(sorted).replace(/[\u007f-\uffff]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

const run = promisify(execFile);

/**
 * The SSHSIG text for an approval, made with the private key at `keyPath`. The key is read by
 * ssh-keygen and never copied; the temporary directory is made 0700 by mkdtemp and removed after.
 * Errors do not carry ssh-keygen's output: it can name the key's path.
 *
 * Raises:
 *   Error `approval signing failed`: ssh-keygen could not sign.
 */
export async function signApproval(fields: SignedApproval, keyPath: string): Promise<string> {
  const message = canonicalApproval(fields);
  const directory = await mkdtemp(join(tmpdir(), 'approval-sign-'));
  try {
    const file = join(directory, 'approval.json');
    await writeFile(file, message, { mode: 0o600 });
    try {
      await run('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', SIGNING_NAMESPACE, file]);
    } catch {
      throw new Error('approval signing failed');
    }
    return await readFile(`${file}.sig`, 'utf8');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
