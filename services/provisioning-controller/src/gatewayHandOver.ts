import { constants } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PermanentStepError } from './errors.js';
import type { StepRequest } from './executePorts.js';
import { TrustedFileError } from './trustedFile.js';

/**
 * The hand-over for the storage gateway's answer to a mint. The gateway gives a key's secret in
 * exactly one answer, so the mint's answer is written here before the step is recorded complete, and
 * `render-host-secrets` takes it from here into the site's secrets; `delivered` then discards it.
 *
 * The copy is keyed by tenant, not slot: the mint step's inputs are only the bucket and the folder
 * (its digest is recorded), and both steps carry the tenant in their key (`<tenant>/<step>`).
 *
 * A copy that cannot be read as one whole answer is treated as not held: the only thing it could
 * hold is a secret of a key the gateway may already have issued, and the mint disables that folder
 * before it mints again. A copy that is not the controller's own (another owner, a link, a second
 * name, a group or other reach) is refused, not replaced. The file is never in a log or an error.
 */
export interface GatewayCredential {
  readonly keyId: string;
  readonly secret: string;
}

export interface GatewayHandOver {
  /** True when a usable copy is held for the tenant. Throws when something is there that cannot be trusted. */
  has(tenant: string): Promise<boolean>;
  /** The held copy, or undefined when none is held. */
  read(tenant: string): Promise<GatewayCredential | undefined>;
  /** Holds the copy. Refuses (permanently) when a usable copy is already held: it is never replaced. */
  store(tenant: string, credential: GatewayCredential): Promise<void>;
  /** Removes the tenant's copy, and any unusable remains of one. Nothing held is not an error. */
  discard(tenant: string): Promise<void>;
}

const TENANT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_ID = /^[A-Z0-9]{16,64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const MAX_COPY_BYTES = 4096;
const DIRECTORY_FORBIDDEN = 0o027;
const FILE_FORBIDDEN = 0o077;

/**
 * The tenant a step is for, read from its key (`<tenant>/<step>`). Refused when the key is any other
 * step's, or names a tenant the copies cannot be named after.
 */
export function tenantOf(request: StepRequest): string {
  const suffix = `/${request.id}`;
  if (!request.key.endsWith(suffix)) {
    throw new PermanentStepError(`step ${request.id} has a key that names another step`);
  }
  const tenant = request.key.slice(0, -suffix.length);
  if (!TENANT.test(tenant)) {
    throw new PermanentStepError(`step ${request.id} has no tenant the hand-over can name`);
  }
  return tenant;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const codeOf = (e: unknown): string | undefined => (e as { code?: string }).code;

/** A usable copy: one object with exactly `keyId` and `secret`, both well formed. */
function credentialOf(text: string): GatewayCredential | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(doc) || Object.keys(doc).length !== 2) return undefined;
  const { keyId, secret } = doc;
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) return undefined;
  if (typeof secret !== 'string' || !SECRET.test(secret)) return undefined;
  return { keyId, secret };
}

export class FileGatewayHandOver implements GatewayHandOver {
  /**
   * @param directory absolute path of the directory that holds the copies
   * @param owner the user id that must own the directory and every copy (the controller's own)
   */
  constructor(
    private readonly directory: string,
    private readonly owner: number | undefined = process.getuid?.()
  ) {}

  async has(tenant: string): Promise<boolean> {
    return (await this.read(tenant)) !== undefined;
  }

  async read(tenant: string): Promise<GatewayCredential | undefined> {
    const path = this.pathFor(tenant);
    await this.checkDirectory();
    let file: Awaited<ReturnType<typeof open>>;
    try {
      // O_NONBLOCK: a FIFO planted at the path must not hold this open for a writer.
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return undefined;
      throw new TrustedFileError(
        path,
        codeOf(e) === 'ELOOP' ? 'it is a symbolic link' : 'it cannot be opened'
      );
    }
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new TrustedFileError(path, 'it is not a regular file');
      if (this.owner !== undefined && info.uid !== this.owner) {
        throw new TrustedFileError(path, 'it belongs to another user');
      }
      if ((info.mode & FILE_FORBIDDEN) !== 0) {
        throw new TrustedFileError(path, 'its mode lets other users reach it');
      }
      if (info.nlink !== 1) throw new TrustedFileError(path, 'it has more than one link');
      if (info.size > MAX_COPY_BYTES) throw new TrustedFileError(path, 'it is too large');
      return credentialOf(await file.readFile('utf8'));
    } finally {
      await file.close();
    }
  }

  async store(tenant: string, credential: GatewayCredential): Promise<void> {
    const path = this.pathFor(tenant);
    if (!KEY_ID.test(credential.keyId) || !SECRET.test(credential.secret)) {
      throw new PermanentStepError('the gateway credential is not in a form the controller holds');
    }
    await this.checkDirectory();
    // O_EXCL: a copy that is already there is never replaced. Written in one call, so a death
    // part-way leaves text that is not one whole answer, which `read` treats as not held.
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      );
    } catch (e) {
      if (codeOf(e) === 'EEXIST') {
        throw new PermanentStepError(
          `a gateway copy is already held for ${tenant}; it is never replaced`
        );
      }
      throw e;
    }
    try {
      await file.chmod(0o600);
      await file.writeFile(JSON.stringify({ keyId: credential.keyId, secret: credential.secret }));
      await file.sync();
    } finally {
      await file.close();
    }
    await this.syncDirectory();
  }

  async discard(tenant: string): Promise<void> {
    const path = this.pathFor(tenant);
    await this.checkDirectory();
    await this.removeOwnedFile(path);
    await this.syncDirectory();
  }

  private async removeOwnedFile(path: string): Promise<void> {
    const info = await lstat(path).catch((e: unknown) => {
      if (codeOf(e) === 'ENOENT') return undefined;
      throw e;
    });
    if (info === undefined) return;
    if (!info.isFile()) throw new TrustedFileError(path, 'it is not a regular file');
    if (this.owner !== undefined && info.uid !== this.owner) {
      throw new TrustedFileError(path, 'it belongs to another user');
    }
    await unlink(path);
  }

  private pathFor(tenant: string): string {
    if (typeof tenant !== 'string' || !TENANT.test(tenant)) {
      throw new PermanentStepError('the tenant is not a name the gateway hand-over can hold');
    }
    return join(this.directory, `gateway-handover-${tenant}.json`);
  }

  private async checkDirectory(): Promise<void> {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(this.directory);
    } catch {
      throw new TrustedFileError(this.directory, 'it cannot be read');
    }
    if (info.isSymbolicLink()) throw new TrustedFileError(this.directory, 'it is a symbolic link');
    if (!info.isDirectory()) throw new TrustedFileError(this.directory, 'it is not a directory');
    if (this.owner !== undefined && info.uid !== this.owner) {
      throw new TrustedFileError(this.directory, 'it belongs to another user');
    }
    if ((info.mode & DIRECTORY_FORBIDDEN) !== 0) {
      throw new TrustedFileError(this.directory, 'its mode lets other users write or reach it');
    }
  }

  private async syncDirectory(): Promise<void> {
    const handle = await open(this.directory, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
