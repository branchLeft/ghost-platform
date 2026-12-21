import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermanentStepError } from './errors.js';

/**
 * The controller's half of the offline attestation check (workspace#3133). Before a first deploy,
 * the controller reads the signed proof for one image digest from the release-records bucket,
 * checks it names that digest, and hands it to the app host's `prefetch` verb, which verifies it
 * offline. The host never calls GitHub, and the controller is not trusted with the verdict: the
 * host checks the signature itself and records pass or fail for the digest.
 *
 * The object layout is the one ghost-platform#1521 writes (services/release-record/README.md and
 * attestation/README.md): an index object per release, listing each image's manifest and bundle
 * objects by key and sha256. Storage keys and credentials are never logged or recorded.
 */

/** The host's own cap on the JSON it reads from standard input (MAX_PAYLOAD in the host program). */
export const MAX_PROOF_REQUEST_BYTES = 64 * 1024;
/** The largest object the controller will fetch; an index or a proof part above this is refused. */
export const MAX_PROOF_OBJECT_BYTES = 64 * 1024;

export const ATTESTATIONS_PREFIX = 'release-records/v1/attestations/';
export const INDEX_SCHEMA = 'release-attestation-index/v1';
const TENANT_IMAGE_NAME = 'ghost-tenant';
const HEX = '[0-9a-f]{64}';
const INDEX_KEY = new RegExp(
  `^${ATTESTATIONS_PREFIX}index/v[0-9]+\\.[0-9]+\\.[0-9]+-(${HEX})\\.json$`
);
const OBJECT_KEY = new RegExp(
  `^${ATTESTATIONS_PREFIX}(${HEX})/(manifest|bundle)\\.(${HEX})\\.(json|jsonl)$`
);

/** The refusals the plan stops on, each named by its fixed word. */
export type ProofReason =
  | 'proof-missing'
  | 'proof-ambiguous'
  | 'proof-too-large'
  | 'proof-digest'
  | 'proof-mismatch'
  | 'proof-index';

/** The plan stopped before any deploy: the proof for the digest is not usable. */
export class ProofRefusedError extends PermanentStepError {
  constructor(readonly reason: ProofReason) {
    super(`The offline proof was refused (${reason}); nothing has been started.`);
    this.name = 'ProofRefusedError';
  }
}

/** The app host read the proof and did not pass it. The reason is the host's own fixed word. */
export class HostProofRefusedError extends PermanentStepError {
  constructor(readonly reason: string) {
    super(
      `The app host did not pass the offline proof (${reason}); the first deploy was not started.`
    );
    this.name = 'HostProofRefusedError';
  }
}

/** The `offlineAttestation` section of `sshEntry`: where the read-only proof is, and its key file. */
export interface AttestationStoreSettings {
  /** The https endpoint of the object storage. */
  readonly endpoint: string;
  /** The release-records bucket. */
  readonly bucket: string;
  /** The region the endpoint signs for. */
  readonly region: string;
  /** Absolute path to an AWS-format credentials file holding the reader key, in its `[default]` profile. */
  readonly credentialsFile: string;
}

/** Read-only access to the release-records bucket: the port the proof is read through. */
export interface ProofObjectStore {
  /** Every key under `prefix`. */
  list(prefix: string): Promise<string[]>;
  /** The object's size in bytes, before it is fetched. */
  size(key: string): Promise<number>;
  /** The object's bytes. */
  get(key: string): Promise<Buffer>;
}

/** The proof for one digest: the image manifest (whose sha256 is the digest) and its bundle. */
export interface OfflineProof {
  readonly manifest: Buffer;
  readonly bundle: Buffer;
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * The one JSON object the host's `prefetch` takes on standard input when the offline switch is on:
 * exactly the keys `image`, `manifest` and `bundle`, the parts base64. Refused as too large when it
 * would not fit the host's own limit, so nothing is sent that the host would refuse for size.
 */
export function proofRequestBody(image: string, proof: OfflineProof): string {
  const body = JSON.stringify({
    image,
    manifest: proof.manifest.toString('base64'),
    bundle: proof.bundle.toString('base64'),
  });
  if (Buffer.byteLength(body, 'utf8') > MAX_PROOF_REQUEST_BYTES)
    throw new ProofRefusedError('proof-too-large');
  return body;
}

/** The index object's shape, checked field by field; anything else is refused as an index. */
interface IndexObject {
  readonly digest: string;
  readonly objects: ReadonlyArray<{ readonly key: string; readonly sha256: string }>;
}

function indexEntryOf(text: string): IndexObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProofRefusedError('proof-index');
  }
  const schema = (parsed as { schema?: unknown }).schema;
  const images = (parsed as { images?: unknown }).images;
  if (schema !== INDEX_SCHEMA || typeof images !== 'object' || images === null) {
    throw new ProofRefusedError('proof-index');
  }
  const tenant = (images as Record<string, unknown>)[TENANT_IMAGE_NAME];
  if (typeof tenant !== 'object' || tenant === null) throw new ProofRefusedError('proof-digest');
  const digest = (tenant as { digest?: unknown }).digest;
  const objects = (tenant as { objects?: unknown }).objects;
  if (typeof digest !== 'string' || !Array.isArray(objects))
    throw new ProofRefusedError('proof-index');
  const listed = objects.map((o: unknown) => {
    const key = (o as { key?: unknown }).key;
    const sha = (o as { sha256?: unknown }).sha256;
    if (typeof key !== 'string' || typeof sha !== 'string')
      throw new ProofRefusedError('proof-index');
    return { key, sha256: sha };
  });
  return { digest, objects: listed };
}

/**
 * Reads and checks the proof for one tenant image digest. Every refusal stops the plan by name
 * before anything is sent to a host. The index must name exactly this digest, each object must be
 * a manifest or bundle under this digest, be no larger than the limit, and hash to the sha256 the
 * index gives. The manifest's own sha256 must be the digest.
 */
export async function readOfflineProof(
  store: ProofObjectStore,
  digest: string
): Promise<OfflineProof> {
  const hex = digest.replace(/^sha256:/, '');
  const indexKeys = (await store.list(`${ATTESTATIONS_PREFIX}index/`)).filter(
    (key) => INDEX_KEY.exec(key)?.[1] === hex
  );
  if (indexKeys.length === 0) throw new ProofRefusedError('proof-missing');
  if (indexKeys.length > 1) throw new ProofRefusedError('proof-ambiguous');
  const indexKey = indexKeys[0] ?? '';
  if ((await store.size(indexKey)) > MAX_PROOF_OBJECT_BYTES)
    throw new ProofRefusedError('proof-too-large');
  const index = indexEntryOf((await store.get(indexKey)).toString('utf8'));
  if (index.digest !== `sha256:${hex}`) throw new ProofRefusedError('proof-digest');

  const pick = (kind: 'manifest' | 'bundle'): Buffer | Promise<Buffer> => {
    const found = index.objects.filter((o) => {
      const match = OBJECT_KEY.exec(o.key);
      return match !== null && match[1] === hex && match[2] === kind && match[3] === o.sha256;
    });
    if (found.length !== 1) throw new ProofRefusedError('proof-missing');
    return fetchChecked(store, found[0]?.key ?? '', found[0]?.sha256 ?? '');
  };
  const manifest = await pick('manifest');
  const bundle = await pick('bundle');
  if (sha256Hex(manifest) !== hex) throw new ProofRefusedError('proof-digest');
  return { manifest, bundle };
}

async function fetchChecked(store: ProofObjectStore, key: string, sha256: string): Promise<Buffer> {
  if ((await store.size(key)) > MAX_PROOF_OBJECT_BYTES)
    throw new ProofRefusedError('proof-too-large');
  const bytes = await store.get(key);
  if (sha256Hex(bytes) !== sha256) throw new ProofRefusedError('proof-mismatch');
  return bytes;
}

/** Reads the host's refusal word from its output: `refused: WORD`, and nothing else is kept. */
export function hostRefusalWord(stdout: string, stderr: string): string {
  const found = /refused: ([a-z0-9-]{1,40})/.exec(`${stdout}\n${stderr}`);
  return found?.[1] ?? 'unnamed';
}

/**
 * The bucket through the aws CLI, read-only: list, size and get. The credentials are the
 * controller's own environment, read by the CLI and never printed; a failed call says only its exit
 * status.
 */
export class AwsCliProofStore implements ProofObjectStore {
  private readonly scratch: Promise<string>;

  constructor(private readonly options: AttestationStoreSettings) {
    this.scratch = mkdtemp(join(tmpdir(), 'proof-read-'));
  }

  /** Removes the scratch folder; call once the plan has finished with the proof. */
  async close(): Promise<void> {
    await rm(await this.scratch, { recursive: true, force: true });
  }

  private aws(args: string[]): Promise<string> {
    // The read key is only the credentials file the settings name; the CLI reads no other key.
    const env: Record<string, string> = {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      AWS_SHARED_CREDENTIALS_FILE: this.options.credentialsFile,
      AWS_CONFIG_FILE: '/dev/null',
      AWS_DEFAULT_REGION: this.options.region,
    };
    return new Promise((resolve, reject) => {
      execFile(
        'aws',
        ['s3api', '--endpoint-url', this.options.endpoint, '--output', 'json', ...args],
        { env, maxBuffer: 1024 * 1024, timeout: 120_000 },
        (error, stdout) => {
          if (error)
            reject(new Error(`storage read failed (exit ${String(error.code ?? 'signal')})`));
          else resolve(stdout);
        }
      );
    });
  }

  async list(prefix: string): Promise<string[]> {
    const out = await this.aws([
      'list-objects-v2',
      '--bucket',
      this.options.bucket,
      '--prefix',
      prefix,
      '--query',
      'Contents[].Key',
    ]);
    const keys: unknown = out.trim() === '' || out.trim() === 'null' ? [] : JSON.parse(out);
    return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
  }

  async size(key: string): Promise<number> {
    const out = await this.aws([
      'head-object',
      '--bucket',
      this.options.bucket,
      '--key',
      key,
      '--query',
      'ContentLength',
    ]);
    const n = Number(JSON.parse(out));
    if (!Number.isFinite(n)) throw new Error('storage read failed (no size)');
    return n;
  }

  async get(key: string): Promise<Buffer> {
    const dir = await this.scratch;
    const target = join(dir, `obj-${String(process.hrtime.bigint())}`);
    await this.aws(['get-object', '--bucket', this.options.bucket, '--key', key, target]);
    const bytes = await readFile(target);
    await rm(target, { force: true });
    return bytes;
  }
}
