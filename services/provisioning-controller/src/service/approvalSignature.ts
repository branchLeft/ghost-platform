import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The portal's signature on a promotion approval (workspace#5359, "Who signs what"). The owner's
 * approval names the request, the approval, the demo and the new site's slug, and expires. The
 * portal signs exactly those five fields; the recipient key is not known yet and is signed by the
 * tenant host instead.
 *
 * The format is OpenSSH's own signature (SSHSIG, `ssh-keygen -Y sign`), Ed25519. The demo host
 * checks it with `ssh-keygen -Y verify` against its allowed-signers line for the principal below,
 * in the namespace below, so one signing format serves both signers and each has its own namespace.
 *
 * The signed bytes are the canonical JSON of the fields in SIGNED_FIELDS: keys sorted, compact,
 * ASCII. The demo host builds the same bytes from the same fields.
 */
export const SIGNING_NAMESPACE = 'branchleft-promotion-approval';
export const SIGNING_PRINCIPAL = 'portal-approval';
export const SIGNED_FIELDS = [
  'approval_id',
  'approved_at',
  'demo_id',
  'expires_at',
  'promotion_id',
  'slug',
] as const;

export type SignedField = (typeof SIGNED_FIELDS)[number];

/** A site name as the register's `tenant_name` column holds it (migration 0008): 3 to 26 characters. */
const SITE_SLUG = /^[a-z][a-z0-9-]{1,24}[a-z0-9]$/;

/** The demo's id as the demo host's slot record holds it: a lower-case UUID. */
const DEMO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether a value is a demo id the signature may name. */
export function isDemoId(value: string): boolean {
  return DEMO_ID.test(value);
}

/** Whether a value is a site name the signature may name. */
export function isSiteSlug(value: string): boolean {
  return SITE_SLUG.test(value);
}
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
 * name, so a release cannot run with a missing key and fail quietly.
 *
 * Raises:
 *   Error naming APPROVAL_SIGNING_KEY_FILE: the switch is on and no key file is given.
 */
export function loadSigningConfig(
  environment: Readonly<Record<string, string | undefined>>,
): SigningConfig {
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
  return JSON.stringify(sorted).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * The SSHSIG text for an approval, made with the private key at `keyPath`. The key is read by
 * ssh-keygen and never copied. The temporary directory is made 0700 by mkdtemp and removed after.
 * Errors never carry ssh-keygen's output: it can name the key's path.
 *
 * Raises:
 *   Error `approval signing failed`: ssh-keygen could not sign.
 */
export function signApproval(fields: SignedApproval, keyPath: string): string {
  const message = canonicalApproval(fields);
  const directory = mkdtempSync(join(tmpdir(), 'approval-sign-'));
  try {
    const file = join(directory, 'approval.json');
    writeFileSync(file, message, { mode: 0o600 });
    try {
      execFileSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', SIGNING_NAMESPACE, file], {
        stdio: 'ignore',
      });
    } catch {
      throw new Error('approval signing failed');
    }
    return readFileSync(`${file}.sig`, 'utf8');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
