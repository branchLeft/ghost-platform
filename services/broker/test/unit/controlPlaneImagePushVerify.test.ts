import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { ImageRefusedError, realProvenanceDeps } from '../../src/controlPlaneImagePush.js';

const SIGNER = 'branchLeft/ghost-platform/.github/workflows/drain-sidecar-image.yml';
const REF = `ghcr.io/branchleft/drain-sidecar@sha256:${'a'.repeat(64)}`;

/** A stand-in verify script that prints one stderr line and exits with `exitCode`. */
async function fakeVerifyScript(stderrLine: string, exitCode: number): Promise<string> {
  const dir = await makeTempDir('verify-script-');
  const path = join(dir, 'verify-image-attestation.sh');
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${stderrLine}' >&2\nexit ${exitCode}\n`);
  await chmod(path, 0o755);
  return path;
}

describe('realProvenanceDeps.verifyAttestation (refusal classes)', () => {
  it('a missing-token refusal from the verify script rejects; it is not read as unattested', async () => {
    const verifyScript = await fakeVerifyScript('error: GH_TOKEN is not set; cannot query attestations', 1);
    const deps = realProvenanceDeps({ verifyScript });

    const outcome = deps.verifyAttestation(REF, SIGNER);
    await expect(outcome).rejects.toBeInstanceOf(ImageRefusedError);
    await expect(outcome).rejects.toThrow(/GH_TOKEN is not set/);
  });

  it("the verify script's own no-attestation refusal resolves false", async () => {
    const verifyScript = await fakeVerifyScript(
      `error: no valid attestation for ${REF} from ${SIGNER} on refs/heads/main`,
      1
    );
    const deps = realProvenanceDeps({ verifyScript });

    await expect(deps.verifyAttestation(REF, SIGNER)).resolves.toBe(false);
  });
});
