import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalApproval, type SignedApproval } from '../../src/service/approvalSignature.js';

// The golden file is the portal signer's real output (a throwaway key, since deleted). The demo
// host's test checks the same file by this hash, in shared-infra (export_bundler). A change to the
// file, or to what the signer signs, fails here and there.
const GOLDEN = fileURLToPath(new URL('./fixtures/portal_approval_golden.json', import.meta.url));
const GOLDEN_SHA256 = 'b13a4ade32ed655578ece082fa8be3224a2c99b5a2a060d75a09776c259a49a2';

describe('the golden portal approval', () => {
  const bytes = readFileSync(GOLDEN);
  const golden = JSON.parse(bytes.toString('utf8')) as {
    fields: SignedApproval;
    canonical: string;
    signature: string;
  };

  it('is the file the demo host checks, by hash', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(GOLDEN_SHA256);
  });

  it('signs the bytes the demo host builds from the same fields', () => {
    expect(canonicalApproval(golden.fields)).toBe(golden.canonical);
  });
});
