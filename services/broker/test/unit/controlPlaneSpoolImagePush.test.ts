import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import type { ImageProvenanceDeps } from '../../src/controlPlaneImagePush.js';
import {
  pinnedSpoolDigest,
  pushDemoSpoolImage,
  SPOOL_IMAGE_REF,
  SpoolImagePushConfigError,
  spoolImagePushEnv,
} from '../../src/controlPlaneSpoolImagePush.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const PINNED = `sha256:${'c'.repeat(64)}`;
const OTHER = `sha256:${'e'.repeat(64)}`;
const PINNED_REF = `${SPOOL_IMAGE_REF}@${PINNED}`;

const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(here, '..', '..', '..', '..', 'render-core', 'test', 'golden');

function compose(imageLine: string): string {
  return `name: 'mail-spool'\nservices:\n  mail-spool:\n    ${imageLine}\n    init: true\n`;
}

interface Fake {
  readonly deps: ImageProvenanceDeps;
  readonly calls: string[];
}

/** `reported` is the digest the engine claims the pulled image has. */
function fakeDeps(bytes: Buffer, reported: string = PINNED): Fake {
  const calls: string[] = [];
  const deps: ImageProvenanceDeps = {
    verifyAttestation: async (ref, signer) => {
      calls.push(`verify ${ref} ${signer}`);
      return true;
    },
    pull: async (ref) => {
      calls.push(`pull ${ref}`);
    },
    repoDigests: async () => [`${SPOOL_IMAGE_REF}@${reported}`],
    save: async (ref, tarPath) => {
      calls.push(`save ${ref}`);
      await writeFile(tarPath, bytes);
    },
  };
  return { deps, calls };
}

describe('spoolImagePushEnv', () => {
  const full = {
    SPOOL_COMPOSE_PATH: '/c',
    PUSH_BASE_URL: 'http://host.invalid:1',
    PUSH_KEY_PATH: '/k',
  };

  it('reads the three settings', () => {
    expect(spoolImagePushEnv(full)).toEqual({
      composePath: '/c',
      baseUrl: 'http://host.invalid:1',
      keyPath: '/k',
    });
  });

  it.each(Object.keys(full))('refuses when %s is missing or empty', (name) => {
    expect(() => spoolImagePushEnv({ ...full, [name]: undefined })).toThrow(
      SpoolImagePushConfigError
    );
    expect(() => spoolImagePushEnv({ ...full, [name]: '' })).toThrow(`${name} is not set`);
  });
});

describe('pinnedSpoolDigest', () => {
  it('reads the digest from a quoted, a double-quoted and a bare image line', () => {
    expect(pinnedSpoolDigest(compose(`image: '${PINNED_REF}'`))).toBe(PINNED);
    expect(pinnedSpoolDigest(compose(`image: "${PINNED_REF}"`))).toBe(PINNED);
    expect(pinnedSpoolDigest(compose(`image: ${PINNED_REF}`))).toBe(PINNED);
  });

  it('reads the committed golden Compose file the demo host is pinned to', () => {
    const text = readFileSync(join(GOLDEN, 'mail-spool-compose.demo1.yml'), 'utf-8');
    expect(pinnedSpoolDigest(text)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('reads the digest when a plain tag sits beside it, and trusts only the digest', () => {
    const sha = 'a2c3a9b391fddd535c63487c38d1df8b4dde1879';
    expect(pinnedSpoolDigest(compose(`image: '${SPOOL_IMAGE_REF}:${sha}@${PINNED}'`))).toBe(PINNED);
    expect(pinnedSpoolDigest(compose(`image: "${SPOOL_IMAGE_REF}:v1.2_x-3@${PINNED}"`))).toBe(
      PINNED
    );
    expect(pinnedSpoolDigest(compose(`image: ${SPOOL_IMAGE_REF}:latest@${PINNED}`))).toBe(PINNED);
  });

  it.each([
    ['a tag in place of a digest', `image: '${SPOOL_IMAGE_REF}:latest'`],
    ['a tag with no digest after it', `image: '${SPOOL_IMAGE_REF}:v1@'`],
    ['an empty tag', `image: '${SPOOL_IMAGE_REF}:@${PINNED}'`],
    ['a tag that starts with a dot', `image: '${SPOOL_IMAGE_REF}:.v1@${PINNED}'`],
    ['a tag that starts with a dash', `image: '${SPOOL_IMAGE_REF}:-v1@${PINNED}'`],
    ['a tag with a slash', `image: '${SPOOL_IMAGE_REF}:a/b@${PINNED}'`],
    ['a tag with a colon', `image: '${SPOOL_IMAGE_REF}:a:b@${PINNED}'`],
    ['a tag with an at sign', `image: '${SPOOL_IMAGE_REF}:a@b@${PINNED}'`],
    ['a tag with a space', `image: '${SPOOL_IMAGE_REF}:a b@${PINNED}'`],
    [
      'a tag longer than 128 characters',
      `image: '${SPOOL_IMAGE_REF}:${'t'.repeat(129)}@${PINNED}'`,
    ],
    ['a tag beside a short digest', `image: '${SPOOL_IMAGE_REF}:v1@sha256:${'c'.repeat(63)}'`],
    ['a tag on another repository', `image: 'ghcr.io/branchleft/ghost-tenant:v1@${PINNED}'`],
    ['another repository', `image: 'ghcr.io/branchleft/ghost-tenant@${PINNED}'`],
    ['another registry', `image: 'docker.io/branchleft/mailgun-shim@${PINNED}'`],
    ['a short digest', `image: '${SPOOL_IMAGE_REF}@sha256:${'c'.repeat(63)}'`],
    ['an upper-case digest', `image: '${SPOOL_IMAGE_REF}@sha256:${'C'.repeat(64)}'`],
    ['a mismatched quote', `image: '${PINNED_REF}"`],
  ])('refuses %s', (_name, line) => {
    expect(() => pinnedSpoolDigest(compose(line))).toThrow(
      /not ghcr\.io\/branchleft\/mailgun-shim/
    );
  });

  it('refuses a file with no image line', () => {
    expect(() => pinnedSpoolDigest('name: x\n')).toThrow(/exactly one image line, it holds 0/);
  });

  it('refuses a file with two image lines, even when both name the pin', () => {
    const two = `${compose(`image: '${PINNED_REF}'`)}  other:\n    image: '${PINNED_REF}'\n`;
    expect(() => pinnedSpoolDigest(two)).toThrow(/exactly one image line, it holds 2/);
  });
});

describe('pushDemoSpoolImage', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  afterAll(() => {
    cleanupSabotageTmp();
  });

  async function setup(
    imageLine = `image: '${PINNED_REF}'`
  ): Promise<{ keyPath: string; composePath: string }> {
    broker = await startTestBroker();
    const dir = await makeTempDir('control-plane-spool-image-push-');
    const keyPath = join(dir, 'key');
    await writeFile(keyPath, broker.keyPair.privateKeyRaw);
    const composePath = join(dir, 'compose.yml');
    await writeFile(composePath, compose(imageLine));
    return { keyPath, composePath };
  }

  it('verifies the mailgun-shim attestation of the pinned digest, pushes, and returns the pinned ref', async () => {
    const bytes = Buffer.from('mail spool docker save bytes');
    const { keyPath, composePath } = await setup();
    const { deps, calls } = fakeDeps(bytes);

    const out = await pushDemoSpoolImage(
      { composePath, baseUrl: broker!.baseUrl, keyPath },
      deps,
      Math.floor(broker!.nowMs() / 1000)
    );

    expect(calls[0]).toBe(
      `verify ${PINNED_REF} branchLeft/ghost-platform/.github/workflows/mailgun-shim-image.yml`
    );
    expect(calls[1]).toBe(`pull ${PINNED_REF}`);
    expect(calls[2]).toBe(`save ${PINNED_REF}`);
    expect(out.push.ok).toBe(true);
    expect(out.tarDigest).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`);
    expect(out.imageRef).toBe(PINNED_REF);
    expect(broker!.imageLoader.calls).toHaveLength(1);
  });

  it('returns no ref when the host refuses the push', async () => {
    const { keyPath, composePath } = await setup();
    const { deps } = fakeDeps(Buffer.from('mail spool docker save bytes'));

    const out = await pushDemoSpoolImage(
      { composePath, baseUrl: broker!.baseUrl, keyPath },
      deps,
      // A request signed far outside the replay window is refused by the host.
      Math.floor(broker!.nowMs() / 1000) - 100000
    );

    expect(out.push.ok).toBe(false);
    expect(out.imageRef).toBeUndefined();
  });

  it('refuses an unattested image before any pull', async () => {
    const { keyPath, composePath } = await setup();
    const { deps, calls } = fakeDeps(Buffer.from('x'));
    const unattested: ImageProvenanceDeps = { ...deps, verifyAttestation: async () => false };

    await expect(
      pushDemoSpoolImage({ composePath, baseUrl: broker!.baseUrl, keyPath }, unattested)
    ).rejects.toThrow(/unattested/);
    expect(calls).toHaveLength(0);
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  describe('a digest other than the pin is refused', () => {
    it('refuses an image the engine pulled under another digest: nothing is saved or sent', async () => {
      const { keyPath, composePath } = await setup();
      const { deps, calls } = fakeDeps(Buffer.from('x'), OTHER);

      await expect(
        pushDemoSpoolImage({ composePath, baseUrl: broker!.baseUrl, keyPath }, deps)
      ).rejects.toThrow(/pulled image is not the declared manifest digest/);
      expect(calls.some((c) => c.startsWith('save'))).toBe(false);
      expect(broker!.imageLoader.calls).toHaveLength(0);
    });

    it('refuses a pin that is not the spool image: nothing is verified, pulled or sent', async () => {
      const { keyPath, composePath } = await setup(`image: '${SPOOL_IMAGE_REF}:latest'`);
      const { deps, calls } = fakeDeps(Buffer.from('x'));

      await expect(
        pushDemoSpoolImage({ composePath, baseUrl: broker!.baseUrl, keyPath }, deps)
      ).rejects.toThrow(/not ghcr\.io\/branchleft\/mailgun-shim/);
      expect(calls).toHaveLength(0);
      expect(broker!.imageLoader.calls).toHaveLength(0);
    });

    it('sabotage: with the pulled-digest check removed the same case is let through', async () => {
      const { composePath } = await setup();
      const { deps } = fakeDeps(Buffer.from('x'), OTHER);
      const sabotaged = await importSabotaged<typeof import('../../src/controlPlaneImagePush.js')>(
        'controlPlaneImagePush.ts',
        (source) => source.replace('!digests.includes(ref)', 'false')
      );
      const { pushOciImage } = sabotaged;

      const out = await pushOciImage({
        imageRef: SPOOL_IMAGE_REF,
        manifestDigest: PINNED,
        signerWorkflow: 'w',
        baseUrl: broker!.baseUrl,
        privateKeyRaw: Buffer.alloc(32, 7),
        tarPath: join(dirname(composePath), 'sab.tar'),
        deps,
        nowSeconds: Math.floor(broker!.nowMs() / 1000),
      });
      // The mismatch reached the host: this is what the real check stops.
      expect(out.tarDigest).toMatch(/^sha256:/);
    });

    it('sabotage: with the pin check removed a tagged image is let through to the attestation step', async () => {
      const { keyPath, composePath } = await setup(`image: '${SPOOL_IMAGE_REF}:latest'`);
      const { deps, calls } = fakeDeps(Buffer.from('x'));
      const sabotaged = await importSabotaged<
        typeof import('../../src/controlPlaneSpoolImagePush.js')
      >('controlPlaneSpoolImagePush.ts', (source) =>
        source.replace(
          'const manifestDigest = pinnedSpoolDigest(await readFile(config.composePath, ' +
            "'utf-8'));",
          `const manifestDigest = '${PINNED}';`
        )
      );

      await sabotaged.pushDemoSpoolImage({ composePath, baseUrl: broker!.baseUrl, keyPath }, deps);
      expect(calls.length).toBeGreaterThan(0);
    });
  });

  describe('the tag beside the digest', () => {
    it('sabotage: with the tag shape loosened, a tag with a slash is read as a pin', async () => {
      const sabotaged = await importSabotaged<
        typeof import('../../src/controlPlaneSpoolImagePush.js')
      >('controlPlaneSpoolImagePush.ts', (source) =>
        source.replace(/const TAG = \/[^\n]*\/;/, 'const TAG = /^.+$/;')
      );
      const slashed = compose(`image: '${SPOOL_IMAGE_REF}:a/b@${PINNED}'`);
      expect(() => pinnedSpoolDigest(slashed)).toThrow(/not ghcr\.io/);
      expect(sabotaged.pinnedSpoolDigest(slashed)).toBe(PINNED);
    });
  });
});
