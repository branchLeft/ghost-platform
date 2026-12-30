/**
 * The control-plane call site that delivers the demo edge proxy image to a
 * host: it fixes the two facts only this image has (its GHCR name and the
 * workflow that must have attested it) and hands the rest to `pushOciImage`.
 * Narrative: controlPlaneDemoEdgePush.md.
 */
import { readFile } from 'node:fs/promises';
import {
  type ImageProvenanceDeps,
  type PushOciImageResult,
  pushOciImage,
} from './controlPlaneImagePush.js';

export const DEMO_EDGE_IMAGE_REF = 'ghcr.io/branchleft/demo-edge';
export const DEMO_EDGE_SIGNER_WORKFLOW =
  'branchLeft/ghost-platform/.github/workflows/demo-edge-image.yml';
/** The variable the host's demo edge image env file must hold. */
export const DEMO_EDGE_IMAGE_VARIABLE = 'DEMO_EDGE_IMAGE';

export interface DemoEdgePushEnv {
  readonly manifestDigest: string;
  readonly baseUrl: string;
  readonly keyPath: string;
  readonly tarPath: string;
}

export interface DemoEdgePushOutcome extends PushOciImageResult {
  /** The one line the host's demo edge image env file must hold; only set when the host accepted the image. */
  readonly envLine: string | undefined;
}

export class DemoEdgePushConfigError extends Error {
  constructor(name: string) {
    super(`${name} is not set`);
    this.name = 'DemoEdgePushConfigError';
  }
}

function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new DemoEdgePushConfigError(name);
  }
  return value;
}

export function demoEdgePushEnv(
  env: Readonly<Record<string, string | undefined>>
): DemoEdgePushEnv {
  return {
    manifestDigest: required(env, 'DEMO_EDGE_MANIFEST_DIGEST'),
    baseUrl: required(env, 'PUSH_BASE_URL'),
    keyPath: required(env, 'PUSH_KEY_PATH'),
    tarPath: required(env, 'PUSH_TAR_PATH'),
  };
}

export async function pushDemoEdge(
  config: DemoEdgePushEnv,
  deps: ImageProvenanceDeps,
  nowSeconds?: number
): Promise<DemoEdgePushOutcome> {
  const privateKeyRaw = await readFile(config.keyPath);
  const result = await pushOciImage({
    imageRef: DEMO_EDGE_IMAGE_REF,
    manifestDigest: config.manifestDigest,
    signerWorkflow: DEMO_EDGE_SIGNER_WORKFLOW,
    baseUrl: config.baseUrl,
    privateKeyRaw,
    tarPath: config.tarPath,
    deps,
    ...(nowSeconds === undefined ? {} : { nowSeconds }),
  });
  const envLine = result.push.ok
    ? `${DEMO_EDGE_IMAGE_VARIABLE}=${DEMO_EDGE_IMAGE_REF}@${config.manifestDigest}`
    : undefined;
  return { ...result, envLine };
}
