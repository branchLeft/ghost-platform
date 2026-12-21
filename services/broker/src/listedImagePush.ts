/**
 * Sends every listed image to one host, through the same `POST /image` route the Ghost image
 * uses (controlPlaneImagePush.ts, imagePush.ts). The list says which images, by manifest digest,
 * and which workflow must have attested each one. An empty digest is not listed, so an empty
 * list sends nothing and touches no key or script.
 *
 * The checks are the ones pushOciImage already makes, on ops1, before a byte is sent: the
 * attestation for the digest must verify against the listed signer, the pulled image must hold
 * the listed digest, and the saved tar must not exceed the size limit. The receiver checks the
 * bytes' digest and signature on its side, and demo1 checks the digest again after the load.
 *
 * A host that already holds an image is not sent it again: the ledger records each send the
 * receiver answered 200 to, keyed by host, image name and digest. The route has no query for
 * what a host holds, so a host rebuilt after a send is not seen; the ledger then needs clearing.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type ImageProvenanceDeps, pushOciImage } from './controlPlaneImagePush.js';

/**
 * The receiver's default size limit for an image (config.ts, BROKER_IMAGE_MAX_BYTES). The Ghost
 * image uses the same route and the same limit; a listed image is refused above it on this side.
 */
export const LISTED_IMAGE_MAX_BYTES = 4 * 1024 * 1024 * 1024;

const NAME = /^[a-z0-9][a-z0-9._-]*$/;
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface ListedImage {
  readonly name: string;
  readonly repository: string;
  /** `sha256:<64 lowercase hex>`, or empty when the image is not listed. */
  readonly digest: string;
  readonly repo: string;
  readonly signer: string;
}

export class ListedImageError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ListedImageError';
  }
}

export type ListedOutcome =
  | { readonly name: string; readonly outcome: 'sent'; readonly status: 200 }
  | { readonly name: string; readonly outcome: 'skipped' }
  | { readonly name: string; readonly outcome: 'refused'; readonly reason: string };

export interface SentLedger {
  has(host: string, name: string, digest: string): boolean;
  record(host: string, name: string, digest: string): void;
}

function text(entry: Record<string, unknown>, key: string): string {
  const value = entry[key];
  if (typeof value !== 'string')
    throw new ListedImageError(`an image entry has no text for ${key}`);
  return value;
}

function checked(entry: unknown): ListedImage {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new ListedImageError('an image entry is not an object');
  }
  const record = entry as Record<string, unknown>;
  const image: ListedImage = {
    name: text(record, 'name'),
    repository: text(record, 'repository'),
    digest: text(record, 'digest'),
    repo: text(record, 'repo'),
    signer: text(record, 'signer'),
  };
  if (!NAME.test(image.name)) throw new ListedImageError(`image name ${image.name} is not plain`);
  if (image.repository !== `ghcr.io/branchleft/${image.name}`) {
    throw new ListedImageError(`image ${image.name} is not a ghcr.io/branchleft repository`);
  }
  if (image.digest !== '' && !DIGEST.test(image.digest)) {
    throw new ListedImageError(`image ${image.name} has a malformed digest`);
  }
  if (!REPO.test(image.repo)) throw new ListedImageError(`image ${image.name} names no owner/repo`);
  const prefix = `${image.repo}/.github/workflows/`;
  if (!image.signer.startsWith(prefix) || !image.signer.endsWith('.yml')) {
    throw new ListedImageError(`image ${image.name} is signed outside ${image.repo}`);
  }
  return image;
}

/** The listed images only: an entry with an empty digest is checked, then left out. */
export function listedImages(document: unknown): ListedImage[] {
  const entries =
    typeof document === 'object' && document !== null && !Array.isArray(document)
      ? (document as Record<string, unknown>).images
      : undefined;
  if (!Array.isArray(entries)) throw new ListedImageError('the image list has no images array');
  return entries.map(checked).filter((image) => image.digest !== '');
}

interface LedgerFile {
  readonly sent: readonly string[];
}

/** A JSON file of the sends the receiver accepted. Written whole after each send. */
export function createSentLedger(path: string): SentLedger {
  const load = (): Set<string> => {
    if (!existsSync(path)) return new Set();
    const file = JSON.parse(readFileSync(path, 'utf8')) as LedgerFile;
    return new Set(file.sent);
  };
  const key = (host: string, name: string, digest: string): string => `${host}|${name}|${digest}`;
  return {
    has: (host, name, digest) => load().has(key(host, name, digest)),
    record(host, name, digest) {
      const sent = load();
      sent.add(key(host, name, digest));
      writeFileSync(path, JSON.stringify({ sent: [...sent].sort() }) + '\n');
    },
  };
}

export interface ListedPushArgs {
  readonly images: readonly ListedImage[];
  readonly baseUrl: string;
  readonly privateKeyRaw: Buffer;
  readonly workDir: string;
  readonly deps: ImageProvenanceDeps;
  readonly ledger: SentLedger;
  readonly host: string;
  readonly maxBytes: number;
  readonly nowSeconds?: number;
}

/**
 * Sends each listed image not yet recorded for this host. One image's refusal does not stop the
 * others; each outcome says what happened, and nothing is recorded unless the receiver said 200.
 */
export async function pushListedImages(args: ListedPushArgs): Promise<ListedOutcome[]> {
  const outcomes: ListedOutcome[] = [];
  for (const image of args.images) {
    if (args.ledger.has(args.host, image.name, image.digest)) {
      outcomes.push({ name: image.name, outcome: 'skipped' });
      continue;
    }
    const tarPath = join(args.workDir, `${image.name}.tar`);
    try {
      const result = await pushOciImage({
        imageRef: image.repository,
        manifestDigest: image.digest,
        signerWorkflow: image.signer,
        baseUrl: args.baseUrl,
        privateKeyRaw: args.privateKeyRaw,
        tarPath,
        deps: args.deps,
        maxBytes: args.maxBytes,
        ...(args.nowSeconds === undefined ? {} : { nowSeconds: args.nowSeconds }),
      });
      if (result.push.ok && result.push.status === 200) {
        args.ledger.record(args.host, image.name, image.digest);
        outcomes.push({ name: image.name, outcome: 'sent', status: 200 });
      } else {
        outcomes.push({
          name: image.name,
          outcome: 'refused',
          reason: `the receiver answered ${result.push.status}`,
        });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      outcomes.push({ name: image.name, outcome: 'refused', reason });
    } finally {
      await rm(tarPath, { force: true });
    }
  }
  return outcomes;
}
