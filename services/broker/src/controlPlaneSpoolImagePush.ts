/**
 * The control-plane call site that delivers the demo host's mail-spool image
 * (`ghcr.io/branchleft/mailgun-shim`) to a host that may not pull it: it fixes
 * the two facts only this image has (its GHCR name and the workflow that must
 * have attested it), takes the one digest to send from the Compose file the
 * host is pinned to, and hands the rest to `pushOciImage`.
 * Narrative: controlPlaneSpoolImagePush.md.
 */
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ImageProvenanceDeps,
  ImageRefusedError,
  type PushOciImageResult,
  pushOciImage,
} from './controlPlaneImagePush.js';

export const SPOOL_IMAGE_REF = 'ghcr.io/branchleft/mailgun-shim';
export const SPOOL_IMAGE_SIGNER_WORKFLOW =
  'branchLeft/ghost-platform/.github/workflows/mailgun-shim-image.yml';

export interface SpoolImagePushEnv {
  /** The Compose file whose one `image:` line is the pin: the file the host's signed commit holds. */
  readonly composePath: string;
  readonly baseUrl: string;
  readonly keyPath: string;
}

export interface SpoolImagePushOutcome extends PushOciImageResult {
  /** The `name@digest` the host's pin names; only set when the host accepted the image. */
  readonly imageRef: string | undefined;
}

export class SpoolImagePushConfigError extends Error {
  constructor(name: string) {
    super(`${name} is not set`);
    this.name = 'SpoolImagePushConfigError';
  }
}

function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new SpoolImagePushConfigError(name);
  }
  return value;
}

export function spoolImagePushEnv(
  env: Readonly<Record<string, string | undefined>>
): SpoolImagePushEnv {
  return {
    composePath: required(env, 'SPOOL_COMPOSE_PATH'),
    baseUrl: required(env, 'PUSH_BASE_URL'),
    keyPath: required(env, 'PUSH_KEY_PATH'),
  };
}

const IMAGE_LINE = /^\s*image:\s*(.*?)\s*$/gm;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const QUOTED = /^(['"])(.*)\1$/;
// A plain tag, as Docker defines one: at most 128 characters, none of `/`, `:`,
// `@` or a space, and not starting with `.` or `-`.
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * The manifest digest the Compose file pins the spool to. The file must hold
 * exactly one `image:` line and it must be this repository by digest, as
 * `name@sha256:<digest>` or `name:<tag>@sha256:<digest>`. The digest is the only
 * thing read: the tag is a label for people and is never sent or trusted. A tag
 * with no digest, a tag that is not a plain tag, a second image or another
 * repository is refused, so what is sent is never something the host's pin does
 * not name.
 */
export function pinnedSpoolDigest(compose: string): string {
  const lines = [...compose.matchAll(IMAGE_LINE)].map((m) => m[1] ?? '');
  if (lines.length !== 1) {
    throw new ImageRefusedError(
      `the Compose file must hold exactly one image line, it holds ${lines.length}`
    );
  }
  const line = lines[0] ?? '';
  const ref = QUOTED.exec(line)?.[2] ?? line;
  // After the repository comes the first `@`: what is between is nothing or `:tag`.
  const rest = ref.startsWith(SPOOL_IMAGE_REF) ? ref.slice(SPOOL_IMAGE_REF.length) : undefined;
  const at = rest?.indexOf('@') ?? -1;
  const beside = rest === undefined || at < 0 ? undefined : rest.slice(0, at);
  const tagOk = beside === '' || (beside?.startsWith(':') === true && TAG.test(beside.slice(1)));
  const digest = rest !== undefined && tagOk ? rest.slice(at + 1) : undefined;
  if (digest === undefined || !DIGEST.test(digest)) {
    throw new ImageRefusedError(
      `the Compose file's image is not ${SPOOL_IMAGE_REF}[:tag]@sha256:<digest>`
    );
  }
  return digest;
}

export async function pushDemoSpoolImage(
  config: SpoolImagePushEnv,
  deps: ImageProvenanceDeps,
  nowSeconds?: number
): Promise<SpoolImagePushOutcome> {
  const manifestDigest = pinnedSpoolDigest(await readFile(config.composePath, 'utf-8'));
  const privateKeyRaw = await readFile(config.keyPath);
  // A fresh owner-only directory, and in it a file created with `wx`, so the
  // tar is never written through a path or a link that already existed.
  const dir = await mkdtemp(join(tmpdir(), 'spool-image-push-'));
  try {
    const tarPath = join(dir, 'image.tar');
    await (await open(tarPath, 'wx', 0o600)).close();
    const result = await pushOciImage({
      imageRef: SPOOL_IMAGE_REF,
      manifestDigest,
      signerWorkflow: SPOOL_IMAGE_SIGNER_WORKFLOW,
      baseUrl: config.baseUrl,
      privateKeyRaw,
      tarPath,
      deps,
      ...(nowSeconds === undefined ? {} : { nowSeconds }),
    });
    const imageRef = hostConfirmed(result) ? `${SPOOL_IMAGE_REF}@${manifestDigest}` : undefined;
    return { ...result, imageRef };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The host accepted the push and its reply names the digest of the tar this
 * caller sent. A bare 2xx is not enough: the reply body is what the receiver
 * wrote after checking and loading the bytes.
 */
function hostConfirmed(result: PushOciImageResult): boolean {
  const { body } = result.push;
  return (
    result.push.ok &&
    typeof body === 'object' &&
    body !== null &&
    'digest' in body &&
    body.digest === result.tarDigest
  );
}
