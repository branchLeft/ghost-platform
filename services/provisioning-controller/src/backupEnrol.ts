import { randomBytes } from 'node:crypto';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PermanentStepError, StepPendingError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';

/**
 * The `enrol-backups` step, carried out on ops1 by a root program the controller never runs.
 *
 * The controller writes one request file per tenant into `backup-enrol/requests/`. A root
 * systemd path unit starts a root oneshot when that directory changes; the oneshot runs the
 * enrolment for each valid request and writes one result file into `backup-enrol/results/`,
 * which is root's and which the controller can read but not write. The exchange directory is
 * root's; only `requests/` belongs to the controller. The controller never waits:
 * it reports "requested, not complete" and looks again on its next pass.
 *
 * Contract (shared with shared-infra's `branchleft-enrol-tenant-backup-entry`; the same golden
 * file is pinned in both repositories, see test/unit/backupEnrolContract.test.ts). The key in the
 * `slug` field and in the file names is the tenant's slot name (`app-t1-7`), the name the db host
 * makes the database under; it is not the publication's name, which the key never carries:
 *   request  requests/<key>.json  {"id": "<32 lowercase hex>", "slug": "<key>"}
 *   result   results/<key>.json   {"code": <int>, "id": "<same id>", "slug": "<key>",
 *                                   "status": "enrolled" | "already-enrolled" | "incomplete" | "refused",
 *                                   "dump"?: "<copy>:<key>", "recipient"?: "<age1...>"}
 * Only `enrolled` with a verified dump counts as done. `already-enrolled` and `incomplete` mean
 * the first dump is not verified yet: the step stays incomplete and is requested again.
 * Nothing secret crosses either file.
 */

export const SLUG_PATTERN = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
export const MAX_SLUG_LENGTH = 26;
const ID_PATTERN = /^[0-9a-f]{32}$/;
// Classic X25519 (`age1` + 58) or post-quantum (`age1pq1` + 1952). `age-keygen` makes
// post-quantum keys by default from age v1.4.0, so enrolment may return one.
const RECIPIENT_PATTERN = /^age1(?:pq1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{1952}|[a-z0-9]{58})$/;
const DUMP_PATTERN = /^[a-z]+:[A-Za-z0-9/._-]{1,512}$/;
// A result carries a post-quantum recipient (1959 characters) and a dump key (up to ~530), so 1024 was too small.
const MAX_FILE_BYTES = 4096;
const RESULT_STATUSES = ['enrolled', 'already-enrolled', 'incomplete', 'refused'] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

/** One line per tenant, recorded only once its first dump is verified. Public values only. */
export interface BackupReceipt {
  readonly tenant: string;
  readonly status: 'enrolled';
  readonly recipient: string;
  readonly dump: string;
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

/** The result the root program wrote for one request, read strictly. */
export interface BackupResult {
  readonly id: string;
  readonly slug: string;
  readonly status: ResultStatus;
  readonly code: number;
  readonly recipient?: string;
  readonly dump?: string;
}

/** A request the controller has written and not yet had answered: its id and, when written, its media. */
export interface PendingRequest {
  readonly id: string;
  readonly media?: MediaFolder;
}

/** The request and result files for the base directory the controller owns. */
export interface BackupRequests {
  currentRequest(slug: string): Promise<PendingRequest | undefined>;
  writeRequest(slug: string, media?: MediaFolder): Promise<string>;
  result(slug: string): Promise<BackupResult | undefined>;
}

/**
 * Where a tenant's media lives, carried on the request when the root side needs it to write the
 * tenant-folders file. Both parts or neither: a request with one part is refused by the root side.
 * Absent from a request unless the caller passes it, so the pinned request shape (`{id, slug}`,
 * the golden contract) is unchanged for every caller that does not.
 */
export interface MediaFolder {
  readonly bucket: string;
  readonly folder: string;
}

const MEDIA_KEYS = ['bucket', 'folder'] as const;
// The shape the root side reads the pair in (shared-infra's tenant_backup_enrol, BUCKET_PATTERN and
// FOLDER_PATTERN in its media_backup_weekly reader). A pair outside it is never written.
const BUCKET_SHAPE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const FOLDER_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The media pair as the root side reads it: undefined when neither part is given; the pair when
 * both are text in the root side's shape; otherwise a permanent refusal (one part alone, or a
 * wrong shape), so no request is written that the root side would refuse.
 */
export function mediaFromFields(bucket: unknown, folder: unknown): MediaFolder | undefined {
  if (bucket === undefined && folder === undefined) return undefined;
  if (
    typeof bucket !== 'string' ||
    typeof folder !== 'string' ||
    !BUCKET_SHAPE.test(bucket) ||
    !FOLDER_SHAPE.test(folder)
  ) {
    throw new PermanentStepError(
      'the tenant media bucket and folder must both be given, in the shape the root side reads; the owner must look'
    );
  }
  return { bucket, folder };
}

function sameMedia(a: MediaFolder | undefined, b: MediaFolder | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.bucket === b.bucket && a.folder === b.folder;
}

/** The exchange on disk: requests under the controller's state, results the root side writes. */
export class FileBackupRequests implements BackupRequests {
  constructor(private readonly base: string) {}

  private get requestsDir(): string {
    return join(this.base, 'requests');
  }

  private get resultsDir(): string {
    return join(this.base, 'results');
  }

  async currentRequest(slug: string): Promise<PendingRequest | undefined> {
    const raw = await readOptional(join(this.requestsDir, `${slug}.json`));
    if (raw === undefined) return undefined;
    const parsed = parseObject(raw, ['id', 'slug'], MEDIA_KEYS);
    if (
      parsed === undefined ||
      parsed['slug'] !== slug ||
      !isId(parsed['id']) ||
      (parsed['bucket'] === undefined) !== (parsed['folder'] === undefined)
    ) {
      throw new PermanentStepError(
        `the backup request for ${slug} is malformed; the owner must look`
      );
    }
    const media = mediaFromFields(parsed['bucket'], parsed['folder']);
    return media === undefined ? { id: parsed['id'] } : { id: parsed['id'], media };
  }

  async writeRequest(slug: string, media?: MediaFolder): Promise<string> {
    const id = randomBytes(16).toString('hex');
    if (media !== undefined) mediaFromFields(media.bucket, media.folder);
    const body =
      media === undefined ? { id, slug } : { id, slug, bucket: media.bucket, folder: media.folder };
    // The requests directory is made by the root side, with this account as its owner. The
    // controller never makes it: it does not own the directory above it.
    const finalPath = join(this.requestsDir, `${slug}.json`);
    const tmp = join(this.requestsDir, `.${slug}.json.tmp`);
    try {
      await writeFile(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
      await rename(tmp, finalPath);
    } catch (cause) {
      if ((cause as { code?: unknown }).code === 'ENOENT') {
        throw new StepPendingError(
          'the backup enrolment requests directory is not there yet: the root side has not set it up; waiting'
        );
      }
      throw cause;
    }
    return id;
  }

  async result(slug: string): Promise<BackupResult | undefined> {
    const raw = await readOptional(join(this.resultsDir, `${slug}.json`));
    if (raw === undefined) return undefined;
    const keys = ['code', 'id', 'slug', 'status'];
    const parsed = parseObject(raw, keys, ['dump', 'recipient']);
    if (
      parsed === undefined ||
      parsed['slug'] !== slug ||
      !isId(parsed['id']) ||
      typeof parsed['code'] !== 'number' ||
      !Number.isInteger(parsed['code']) ||
      !(RESULT_STATUSES as readonly unknown[]).includes(parsed['status']) ||
      (parsed['recipient'] !== undefined &&
        (typeof parsed['recipient'] !== 'string' ||
          !RECIPIENT_PATTERN.test(parsed['recipient']))) ||
      (parsed['dump'] !== undefined &&
        (typeof parsed['dump'] !== 'string' || !DUMP_PATTERN.test(parsed['dump'])))
    ) {
      throw new PermanentStepError(
        `the backup result for ${slug} is malformed; the owner must look`
      );
    }
    return {
      id: parsed['id'] as string,
      slug,
      status: parsed['status'] as ResultStatus,
      code: parsed['code'] as number,
      ...(parsed['recipient'] !== undefined && { recipient: parsed['recipient'] as string }),
      ...(parsed['dump'] !== undefined && { dump: parsed['dump'] as string }),
    };
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    const raw = await readFile(path, { encoding: 'utf8' });
    if (Buffer.byteLength(raw) > MAX_FILE_BYTES) {
      throw new PermanentStepError('a backup file is too large; the owner must look');
    }
    return raw;
  } catch (cause) {
    if (cause instanceof PermanentStepError) throw cause;
    if ((cause as { code?: unknown }).code === 'ENOENT') return undefined;
    throw new Error('a backup file could not be read; it will be looked at again');
  }
}

/** A JSON object with exactly the required keys and at most the optional ones; anything else is undefined. */
function parseObject(
  raw: string,
  required: readonly string[],
  optional: readonly string[] = []
): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!required.every((k) => keys.includes(k))) return undefined;
  if (keys.some((k) => !required.includes(k) && !optional.includes(k))) return undefined;
  return record;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** The `enrol-backups` entry point. Refuses a key of the wrong shape; never waits for a dump. */
export class BackupEnrolHost implements HostEntryPoint {
  constructor(
    private readonly requests: BackupRequests,
    private readonly receipts: BackupReceipts
  ) {}

  async run(request: StepRequest): Promise<void> {
    const slug = request.inputs['tenantSlug'];
    if (typeof slug !== 'string' || slug.length > MAX_SLUG_LENGTH || !SLUG_PATTERN.test(slug)) {
      throw new PermanentStepError(
        'the step has no valid tenant key (the slot name), so no backup enrolment was requested; the plan must name the slot'
      );
    }
    // The media pair is checked before anything is written; a request without it, or with another
    // pair, is replaced so the root side never records a tenant under stale media.
    const media = mediaFromFields(request.inputs['bucket'], request.inputs['folder']);
    const pending = await this.requests.currentRequest(slug);
    if (pending === undefined || !sameMedia(pending.media, media)) {
      await this.requests.writeRequest(slug, media);
      throw new StepPendingError(`backup enrolment for ${slug} requested, not complete`);
    }
    const id = pending.id;
    const result = await this.requests.result(slug);
    if (result === undefined || result.id !== id) {
      throw new StepPendingError(`backup enrolment for ${slug} requested, not complete`);
    }
    switch (result.status) {
      case 'enrolled': {
        if (result.recipient === undefined || result.dump === undefined) {
          throw new PermanentStepError(
            `backup enrolment for ${slug} reports enrolled without a verified dump; the owner must look`
          );
        }
        await this.receipts.append({
          tenant: slug,
          status: 'enrolled',
          recipient: result.recipient,
          dump: result.dump,
        });
        return;
      }
      case 'already-enrolled':
        // Everything is in place but no verified dump is recorded: ask again, so the root side
        // takes or finds the dump and answers `enrolled`.
        await this.requests.writeRequest(slug, media);
        throw new StepPendingError(
          `tenant ${slug} is enrolled but its first dump is not verified yet; requested again`
        );
      case 'incomplete':
        // The root side could not finish this pass (time or a dump): ask again on the next pass.
        await this.requests.writeRequest(slug, media);
        throw new StepPendingError(
          `backup enrolment for ${slug} is not complete (code ${result.code}); requested again`
        );
      case 'refused':
        throw new PermanentStepError(
          `backup enrolment for ${slug} refused (code ${result.code}): the owner must look`
        );
    }
  }
}
