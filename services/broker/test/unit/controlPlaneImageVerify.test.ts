import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { realProvenanceDeps } from '../../src/controlPlaneImagePush.js';

const SIGNER = 'branchLeft/ghost-platform/.github/workflows/drain-sidecar-image.yml';
const REF = `ghcr.io/branchleft/drain-sidecar@sha256:${'a'.repeat(64)}`;

/** A stand-in verify script that writes `stderr` and exits with `code`. */
async function fakeVerifyScript(stderr: string, code: number): Promise<string> {
  const dir = await makeTempDir('verify-script-');
  const path = join(dir, 'verify.sh');
  const quoted = stderr.replace(/'/g, `'\\''`);
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${quoted}' >&2\nexit ${code}\n`);
  await chmod(path, 0o755);
  return path;
}

describe('realProvenanceDeps.verifyAttestation', () => {
  it('resolves true when the verify script exits 0', async () => {
    const script = await fakeVerifyScript('verified', 0);
    const deps = realProvenanceDeps({ verifyScript: script });
    await expect(deps.verifyAttestation(REF, SIGNER)).resolves.toBe(true);
  });

  it('resolves false only when the script says no attestation exists', async () => {
    const script = await fakeVerifyScript(
      `::error::no valid attestation for ${REF} from ${SIGNER} on refs/heads/main`,
      1
    );
    const deps = realProvenanceDeps({ verifyScript: script });
    await expect(deps.verifyAttestation(REF, SIGNER)).resolves.toBe(false);
  });

  it('rejects with the script output, not "unattested", when the script refuses for a missing token', async () => {
    const script = await fakeVerifyScript(
      '::error::refusing: verifying without --bundle-from-oci needs the GitHub API, so GH_TOKEN or GITHUB_TOKEN must hold a real token and neither is set',
      1
    );
    const deps = realProvenanceDeps({ verifyScript: script });
    const err: unknown = await deps.verifyAttestation(REF, SIGNER).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toMatch(/GH_TOKEN or GITHUB_TOKEN must hold a real token/);
    expect(message).not.toMatch(/unattested/);
  });

  it('rejects, not false, when the verify script cannot be run at all', async () => {
    const deps = realProvenanceDeps({ verifyScript: '/nonexistent/verify-image-attestation.sh' });
    await expect(deps.verifyAttestation(REF, SIGNER)).rejects.toThrow(/refused/);
  });
});
