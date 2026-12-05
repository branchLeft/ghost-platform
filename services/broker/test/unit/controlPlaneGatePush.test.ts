import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import type { ImageProvenanceDeps } from '../../src/controlPlaneImagePush.js';
import {
  GATE_IMAGE_HOST_NAME,
  GATE_IMAGE_REF,
  GatePushConfigError,
  gatePushEnv,
  pushDemoGate,
} from '../../src/controlPlaneGatePush.js';
import { SIDECAR_SIGNER_WORKFLOW } from '../../src/controlPlaneSidecarPush.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const MANIFEST = `sha256:${'d'.repeat(64)}`;
const GATE_SIGNER = 'branchLeft/ghost-platform/.github/workflows/demo-gate-image.yml';
const ARRIVAL_SIGNER = 'branchLeft/ghost-platform/.github/workflows/demo-gate-arrival-image.yml';

/**
 * A verifier that, like the real attestation check, accepts the gate's
 * digest only from `trustedSigner`; every call is recorded.
 */
function fakeDeps(
  bytes: Buffer,
  trustedSigner: string = GATE_SIGNER
): { deps: ImageProvenanceDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: ImageProvenanceDeps = {
    verifyAttestation: async (ref, signer) => {
      calls.push(`verify ${ref} ${signer}`);
      return signer === trustedSigner;
    },
    pull: async (ref) => {
      calls.push(`pull ${ref}`);
    },
    repoDigests: async (ref) => [ref],
    save: async (_ref, tarPath) => {
      await writeFile(tarPath, bytes);
    },
  };
  return { deps, calls };
}

describe('gatePushEnv', () => {
  const full = {
    GATE_MANIFEST_DIGEST: MANIFEST,
    PUSH_BASE_URL: 'http://host.invalid:1',
    PUSH_KEY_PATH: '/k',
    PUSH_TAR_PATH: '/t',
  };

  it('reads the four settings', () => {
    expect(gatePushEnv(full)).toEqual({
      manifestDigest: MANIFEST,
      baseUrl: 'http://host.invalid:1',
      keyPath: '/k',
      tarPath: '/t',
    });
  });

  it.each(Object.keys(full))('refuses when %s is missing or empty', (name) => {
    expect(() => gatePushEnv({ ...full, [name]: undefined })).toThrow(GatePushConfigError);
    expect(() => gatePushEnv({ ...full, [name]: '' })).toThrow(`${name} is not set`);
  });
});

describe('the gate names', () => {
  it('the host name is the GHCR path without its registry host', () => {
    const [registry, ...path] = GATE_IMAGE_REF.split('/');
    expect(registry).toContain('.');
    expect(GATE_IMAGE_HOST_NAME).toBe(path.join('/'));
  });
});

describe('pushDemoGate', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  async function setup(): Promise<{ keyPath: string; tarPath: string }> {
    broker = await startTestBroker();
    const dir = await makeTempDir('control-plane-gate-push-');
    const keyPath = join(dir, 'key');
    await writeFile(keyPath, broker.keyPair.privateKeyRaw);
    return { keyPath, tarPath: join(dir, 'image.tar') };
  }

  it('verifies the gate workflow attestation, pushes, and returns the bare-name env line the host needs', async () => {
    const bytes = Buffer.from('gate docker save bytes');
    const { keyPath, tarPath } = await setup();
    const { deps, calls } = fakeDeps(bytes);

    const out = await pushDemoGate(
      { manifestDigest: MANIFEST, baseUrl: broker!.baseUrl, keyPath, tarPath },
      deps,
      Math.floor(broker!.nowMs() / 1000)
    );

    expect(calls).toEqual([
      `verify ghcr.io/branchleft/demo-gate@${MANIFEST} ${GATE_SIGNER}`,
      `pull ghcr.io/branchleft/demo-gate@${MANIFEST}`,
    ]);
    expect(out.push.ok).toBe(true);
    expect(out.tarDigest).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`);
    expect(out.envLine).toBe(`DEMO_GATE_IMAGE=branchleft/demo-gate@${MANIFEST}`);
    expect(broker!.imageLoader.calls).toHaveLength(1);
  });

  it('returns no env line when the host refuses the push', async () => {
    const bytes = Buffer.from('gate docker save bytes');
    const { keyPath, tarPath } = await setup();
    const { deps } = fakeDeps(bytes);

    const out = await pushDemoGate(
      { manifestDigest: MANIFEST, baseUrl: broker!.baseUrl, keyPath, tarPath },
      deps,
      // A request signed far outside the replay window is refused by the host.
      Math.floor(broker!.nowMs() / 1000) - 100000
    );

    expect(out.push.ok).toBe(false);
    expect(out.envLine).toBeUndefined();
  });

  it.each([
    ['the drain sidecar', SIDECAR_SIGNER_WORKFLOW],
    ['the arrival gate', ARRIVAL_SIGNER],
    [
      'the gate workflow in another repository',
      'evil/ghost-platform/.github/workflows/demo-gate-image.yml',
    ],
  ])(
    'refuses a gate attested only by %s workflow, before any pull or push',
    async (_who, signer) => {
      const bytes = Buffer.from('x');
      const { keyPath, tarPath } = await setup();
      const { deps, calls } = fakeDeps(bytes, signer);

      await expect(
        pushDemoGate({ manifestDigest: MANIFEST, baseUrl: broker!.baseUrl, keyPath, tarPath }, deps)
      ).rejects.toThrow(/unattested/);
      expect(calls.filter((c) => c.startsWith('pull '))).toHaveLength(0);
      expect(broker!.imageLoader.calls).toHaveLength(0);
    }
  );

  it('refuses an unattested gate before any pull', async () => {
    const bytes = Buffer.from('x');
    const { keyPath, tarPath } = await setup();
    const { deps, calls } = fakeDeps(bytes);
    const unattested: ImageProvenanceDeps = { ...deps, verifyAttestation: async () => false };

    await expect(
      pushDemoGate(
        { manifestDigest: MANIFEST, baseUrl: broker!.baseUrl, keyPath, tarPath },
        unattested
      )
    ).rejects.toThrow(/unattested/);
    expect(calls).toHaveLength(0);
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  it('refuses a digest that is not sha256:<64 hex> before verifying anything', async () => {
    const { keyPath, tarPath } = await setup();
    const { deps, calls } = fakeDeps(Buffer.from('x'));

    await expect(
      pushDemoGate({ manifestDigest: 'latest', baseUrl: broker!.baseUrl, keyPath, tarPath }, deps)
    ).rejects.toThrow(/manifest digest/);
    expect(calls).toHaveLength(0);
  });
});
