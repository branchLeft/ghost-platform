import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { credentialMatches, issuedBy, same, type Credentials } from './auth.js';

/** A credential shorter than this is refused as not configured: it is guessable. */
export const MIN_CREDENTIAL_LENGTH = 16;
/** The estate tenant key is at least 32 bytes, written as lower-case hex. */
export const MIN_TENANT_KEY_HEX_LENGTH = 64;

const TENANT_KEY = /^[0-9a-f]+$/;

/** Why the credentials cannot be used. A code only, never a value. */
export type CredentialProblem =
  | 'owner-credential-unreadable'
  | 'owner-credential-too-short'
  | 'tenant-key-unreadable'
  | 'tenant-key-malformed'
  | 'credentials-not-distinct';

interface Keys {
  readonly owner: string;
  readonly tenantKey: string;
}

type Parsed =
  | { readonly ok: true; readonly keys: Keys }
  | { readonly ok: false; readonly problem: CredentialProblem };

/** The part of a file's stat the owner-only check reads. */
export interface FileStat {
  isFile(): boolean;
  uid: number;
  gid: number;
  mode: number;
}

/**
 * Whether a credential file may be read by this process. Its owner is root or the controller's own
 * user; its permission bits are exactly `0400` or `0600`, or `0440` when its group is the controller's
 * group (the shape the control-plane role writes: `root:1000 0440`). Anything else, including any
 * group-readable file of another group and any file others can read, is refused.
 */
export function credentialFileAdmissible(
  stat: FileStat,
  self: { readonly uid: number; readonly gid: number }
): boolean {
  if (!stat.isFile()) return false;
  if (stat.uid !== 0 && stat.uid !== self.uid) return false;
  const bits = stat.mode & 0o777;
  if (bits === 0o400 || bits === 0o600) return true;
  return bits === 0o440 && stat.gid === self.gid;
}

/**
 * Reads a credential file through one descriptor opened without following a symlink, so what is
 * checked is what is read. Returns undefined when the file is missing, a symlink, or not admissible.
 */
function read(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const self = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
    if (!credentialFileAdmissible(fstatSync(fd), self)) return undefined;
    return readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function parse(ownerFile: string, keyFile: string): Parsed {
  const ownerRaw = read(ownerFile);
  if (ownerRaw === undefined) return { ok: false, problem: 'owner-credential-unreadable' };
  const owner = ownerRaw.trim();
  if (owner.length < MIN_CREDENTIAL_LENGTH) {
    return { ok: false, problem: 'owner-credential-too-short' };
  }
  const keyRaw = read(keyFile);
  if (keyRaw === undefined) return { ok: false, problem: 'tenant-key-unreadable' };
  const tenantKey = keyRaw.trim();
  if (tenantKey.length < MIN_TENANT_KEY_HEX_LENGTH || !TENANT_KEY.test(tenantKey)) {
    return { ok: false, problem: 'tenant-key-malformed' };
  }
  if (same(tenantKey, owner)) return { ok: false, problem: 'credentials-not-distinct' };
  return { ok: true, keys: { owner, tenantKey } };
}

/**
 * The owner credential and the estate tenant key, read again on every use, so
 * a key placed or changed takes effect without a restart. Anything wrong with
 * either file leaves no credential that anyone can present: every call is
 * refused `unauthenticated`, and `onProblem` is told the code once for each
 * change of problem. The stand-ins are random per process and never leave it.
 * `tenants` is the register's current list, which a tenant credential is checked against.
 * `admits`, when given, is also asked before a credential is accepted for a tenant: a tenant it
 * says no to has no credential anyone can present, however it was worked out.
 */
export function fileCredentials(
  ownerFile: string,
  keyFile: string,
  tenants: () => readonly string[],
  onProblem: (problem: CredentialProblem | undefined) => void,
  admits?: (tenantId: string) => boolean
): Credentials {
  const nobody: Keys = {
    owner: randomBytes(32).toString('hex'),
    tenantKey: randomBytes(32).toString('hex'),
  };
  let last: CredentialProblem | undefined;
  const current = (): Keys => {
    const parsed = parse(ownerFile, keyFile);
    const problem = parsed.ok ? undefined : parsed.problem;
    if (problem !== last) {
      last = problem;
      onProblem(problem);
    }
    return parsed.ok ? parsed.keys : nobody;
  };
  return {
    get owner() {
      return current().owner;
    },
    tenantOf: (presented) => issuedBy(current().tenantKey, tenants(), presented),
    belongsTo: (presented, tenantId) =>
      (admits === undefined || admits(tenantId)) &&
      credentialMatches(current().tenantKey, tenantId, presented),
  };
}
