import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  type ImageProvenanceDeps,
  ImageRefusedError,
  pushOciImage,
  realProvenanceDeps,
} from '../../src/controlPlaneImagePush.js';

const SIGNER = 'branchLeft/ghost-platform/.github/workflows/drain-sidecar-image.yml';
const IMAGE = 'ghcr.io/branchleft/drain-sidecar';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const REF = `${IMAGE}@${DIGEST}`;
const OTHER_REF = `${IMAGE}@sha256:${'b'.repeat(64)}`;
const NO_ATTESTATION = `no valid attestation for ${REF} from ${SIGNER} on refs/heads/main`;

interface FakeOutput {
  readonly stderr?: string;
  readonly stdout?: string;
  readonly code: number;
}

/** A stand-in verify script that writes the given output verbatim and exits with `code`. */
async function fakeVerifyScript({ stderr = '', stdout = '', code }: FakeOutput): Promise<string> {
  const dir = await makeTempDir('verify-script-');
  await writeFile(join(dir, 'stderr.txt'), stderr);
  await writeFile(join(dir, 'stdout.txt'), stdout);
  const path = join(dir, 'verify.sh');
  await writeFile(
    path,
    `#!/bin/sh\ncat "${dir}/stdout.txt"\ncat "${dir}/stderr.txt" >&2\nexit ${code}\n`
  );
  await chmod(path, 0o755);
  return path;
}

async function outcome(fake: FakeOutput): Promise<boolean | Error> {
  const deps = realProvenanceDeps({ verifyScript: await fakeVerifyScript(fake) });
  return deps.verifyAttestation(REF, SIGNER).then(
    (accepted) => accepted,
    (e: unknown) => e as Error
  );
}

describe('realProvenanceDeps.verifyAttestation', () => {
  it('resolves true only when the verify script exits 0', async () => {
    expect(await outcome({ stdout: `verified: ${REF}\n`, code: 0 })).toBe(true);
  });

  it.each([
    ['the ::error:: annotation', `::error::${NO_ATTESTATION}\n`],
    ['the plain error: line', `error: ${NO_ATTESTATION}\n`],
    [
      'the line after gh output',
      `Loaded digest ${DIGEST}\nX verification failed\n::error::${NO_ATTESTATION}\n`,
    ],
    ['the line with CRLF endings', `::error::${NO_ATTESTATION}\r\n`],
  ])('resolves false for %s, the script saying no attestation exists', async (_name, stderr) => {
    expect(await outcome({ stderr, code: 1 })).toBe(false);
  });

  it('rejects with the script output, not "unattested", for a missing token', async () => {
    const result = await outcome({
      stderr:
        '::error::refusing: verifying without --bundle-from-oci needs the GitHub API, so GH_TOKEN or GITHUB_TOKEN must hold a real token and neither is set\n',
      code: 1,
    });
    expect(result).toBeInstanceOf(ImageRefusedError);
    const message = (result as Error).message;
    expect(message).toMatch(/GH_TOKEN or GITHUB_TOKEN must hold a real token/);
    expect(message).not.toMatch(/unattested/);
  });

  it('rejects, not false, when the verify script cannot be run at all', async () => {
    const deps = realProvenanceDeps({ verifyScript: '/nonexistent/verify-image-attestation.sh' });
    await expect(deps.verifyAttestation(REF, SIGNER)).rejects.toThrow(/refused/);
  });

  it('rejects, not false, when the script exits non-zero with no output', async () => {
    expect(await outcome({ code: 1 })).toBeInstanceOf(ImageRefusedError);
  });

  it('rejects for a usage refusal (exit 2)', async () => {
    expect(
      await outcome({ stderr: 'usage: verify.sh <ref> <repo> <signer>\n', code: 2 })
    ).toBeInstanceOf(ImageRefusedError);
  });

  // The match is the whole last stderr line for this ref and signer. Each case below
  // changes one thing about it and must reject, never resolve true and never resolve false.
  it.each([
    ['the phrase inside another message', `::error::refusing: ${NO_ATTESTATION} (not really)\n`],
    ['the line with text before it', `note: ::error::${NO_ATTESTATION}\n`],
    ['the line with text after it', `::error::${NO_ATTESTATION} and more\n`],
    [
      'the line followed by another line',
      `::error::${NO_ATTESTATION}\n::error::refusing: no token\n`,
    ],
    [
      'the line about another digest',
      `::error::no valid attestation for ${OTHER_REF} from ${SIGNER} on refs/heads/main\n`,
    ],
    [
      'the line about another signer',
      `::error::no valid attestation for ${REF} from ${SIGNER}.x on refs/heads/main\n`,
    ],
    [
      'the line about another ref',
      `::error::no valid attestation for ${REF} from ${SIGNER} on refs/heads/dev\n`,
    ],
    ['a bare phrase', 'no valid attestation for \n'],
  ])('rejects for %s', async (_name, stderr) => {
    const result = await outcome({ stderr, code: 1 });
    expect(result).toBeInstanceOf(ImageRefusedError);
    expect((result as Error).message).not.toMatch(/unattested/);
  });

  it('does not take the no-attestation line from stdout', async () => {
    expect(await outcome({ stdout: `::error::${NO_ATTESTATION}\n`, code: 1 })).toBeInstanceOf(
      ImageRefusedError
    );
  });

  it('never resolves true for a non-zero exit, whatever the output says', async () => {
    const result = await outcome({ stdout: `verified: ${REF} was attested\n`, code: 1 });
    expect(result).toBeInstanceOf(ImageRefusedError);
  });
});

describe('pushOciImage with the real verify wiring', () => {
  /** Real verifyAttestation over a fake script; every later step records that it ran. */
  async function attempt(fake: FakeOutput): Promise<{ error: unknown; calls: string[] }> {
    const calls: string[] = [];
    const real = realProvenanceDeps({ verifyScript: await fakeVerifyScript(fake) });
    const deps: ImageProvenanceDeps = {
      verifyAttestation: real.verifyAttestation,
      pull: async () => void calls.push('pull'),
      repoDigests: async (ref) => {
        calls.push('repoDigests');
        return [ref];
      },
      save: async () => void calls.push('save'),
    };
    const dir = await makeTempDir('push-oci-');
    const error: unknown = await pushOciImage({
      imageRef: IMAGE,
      manifestDigest: DIGEST,
      signerWorkflow: SIGNER,
      baseUrl: 'http://127.0.0.1:1',
      privateKeyRaw: Buffer.alloc(32),
      tarPath: join(dir, 'image.tar'),
      deps,
    }).then(
      () => undefined,
      (e: unknown) => e
    );
    return { error, calls };
  }

  it.each([
    ['an unattested digest', { stderr: `::error::${NO_ATTESTATION}\n`, code: 1 }, /unattested/],
    [
      'a missing token',
      { stderr: '::error::refusing: GH_TOKEN is not set\n', code: 1 },
      /GH_TOKEN is not set/,
    ],
    [
      'a spoofed line',
      { stderr: `x ::error::${NO_ATTESTATION}\n`, code: 1 },
      /verify script refused/,
    ],
    ['a silent failure', { code: 1 }, /verify script refused/],
  ] satisfies [string, FakeOutput, RegExp][])(
    'stops before any pull, save or push on %s',
    async (_name, fake, message) => {
      const { error, calls } = await attempt(fake);
      expect(error).toBeInstanceOf(ImageRefusedError);
      expect((error as Error).message).toMatch(message);
      expect(calls).toEqual([]);
    }
  );

  it('goes on to the pull only when the script exits 0', async () => {
    const { calls } = await attempt({ stdout: `verified: ${REF}\n`, code: 0 });
    expect(calls.slice(0, 2)).toEqual(['pull', 'repoDigests']);
  });
});
