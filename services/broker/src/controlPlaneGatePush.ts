/**
 * The control-plane call site that delivers the demo gate to a host: it fixes
 * the two facts only this image has (its GHCR name and the workflow that must
 * have attested it) and hands the rest to `pushOciImage`. Mirrors
 * `controlPlaneSidecarPush.ts`. Narrative: controlPlaneGatePush.md.
 */
import { readFile } from 'node:fs/promises';
import {
  type ImageProvenanceDeps,
  type PushOciImageResult,
  pushOciImage,
} from './controlPlaneImagePush.js';

export const GATE_IMAGE_REF = 'ghcr.io/branchleft/demo-gate';
export const GATE_SIGNER_WORKFLOW =
  'branchLeft/ghost-platform/.github/workflows/demo-gate-image.yml';
/**
 * The host's own name for the gate: `GATE_IMAGE_REF` without its registry
 * host. demo1 reaches no registry, so the slot wrapper tags a loaded gate
 * under this name (`branchleft_slot.py`'s `GATE_IMAGE_NAME`).
 */
export const GATE_IMAGE_HOST_NAME = 'branchleft/demo-gate';
/** The variable the gate's unit reads from the host's gate image env file. */
export const GATE_IMAGE_VARIABLE = 'DEMO_GATE_IMAGE';

export interface GatePushEnv {
  readonly manifestDigest: string;
  readonly baseUrl: string;
  readonly keyPath: string;
  readonly tarPath: string;
}

export interface GatePushOutcome extends PushOciImageResult {
  /** The one line the host's gate image env file must hold; only set when the host accepted the image. */
  readonly envLine: string | undefined;
}

export class GatePushConfigError extends Error {
  constructor(name: string) {
    super(`${name} is not set`);
    this.name = 'GatePushConfigError';
  }
}

function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new GatePushConfigError(name);
  }
  return value;
}

export function gatePushEnv(env: Readonly<Record<string, string | undefined>>): GatePushEnv {
  return {
    manifestDigest: required(env, 'GATE_MANIFEST_DIGEST'),
    baseUrl: required(env, 'PUSH_BASE_URL'),
    keyPath: required(env, 'PUSH_KEY_PATH'),
    tarPath: required(env, 'PUSH_TAR_PATH'),
  };
}

export async function pushDemoGate(
  config: GatePushEnv,
  deps: ImageProvenanceDeps,
  nowSeconds?: number
): Promise<GatePushOutcome> {
  const privateKeyRaw = await readFile(config.keyPath);
  const result = await pushOciImage({
    imageRef: GATE_IMAGE_REF,
    manifestDigest: config.manifestDigest,
    signerWorkflow: GATE_SIGNER_WORKFLOW,
    baseUrl: config.baseUrl,
    privateKeyRaw,
    tarPath: config.tarPath,
    deps,
    ...(nowSeconds === undefined ? {} : { nowSeconds }),
  });
  const envLine = result.push.ok
    ? `${GATE_IMAGE_VARIABLE}=${GATE_IMAGE_HOST_NAME}@${config.manifestDigest}`
    : undefined;
  return { ...result, envLine };
}
