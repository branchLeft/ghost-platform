import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  canonicalApproval,
  loadSigningConfig,
  SIGNING_NAMESPACE,
  signApproval,
  type SignedApproval,
} from '../../src/service/approvalSignature.js';

const run = promisify(execFile);

const FIELDS: SignedApproval = {
  slug: 'demo-3',
  demo_id: 'demo-uuid-3',
  promotion_id: 'promo-2026-12-20a',
  consent_record_id: 'consent/2026-12-19#4',
  consent_recorded_at: '2026-12-20T09:00:00Z',
  approval_id: 'approval-88',
  approved_at: '2026-12-20T11:00:00Z',
  recipient: 'age1' + 'q'.repeat(58),
  expires_at: '2026-12-21T11:00:00Z',
};

describe('loadSigningConfig', () => {
  it('is off when the switch is not set', () => {
    expect(loadSigningConfig({})).toEqual({ enabled: false });
  });

  it('refuses by name when on without a key file', () => {
    expect(() => loadSigningConfig({ APPROVAL_SIGNING_ENABLED: 'on' })).toThrow(
      /APPROVAL_SIGNING_KEY_FILE.*approval-key-missing/,
    );
  });

  it('is on with a key file', () => {
    expect(
      loadSigningConfig({ APPROVAL_SIGNING_ENABLED: 'on', APPROVAL_SIGNING_KEY_FILE: '/k' }),
    ).toEqual({ enabled: true, keyPath: '/k' });
  });
});

describe('canonicalApproval', () => {
  it('sorts the fields by name, compact, with no attempt field', () => {
    const text = canonicalApproval(FIELDS);
    expect(text.startsWith('{"approval_id":"approval-88","approved_at"')).toBe(true);
    expect(text).not.toContain(' ');
    expect(text).not.toContain('attempt_id');
  });

  it('is the same whatever order the fields were given in', () => {
    const reversed = Object.fromEntries(Object.entries(FIELDS).reverse()) as SignedApproval;
    expect(canonicalApproval(reversed)).toBe(canonicalApproval(FIELDS));
  });

  it('changes when any byte of a field changes', () => {
    expect(canonicalApproval({ ...FIELDS, demo_id: 'demo-uuid-4' })).not.toBe(
      canonicalApproval(FIELDS),
    );
  });
});

describe('signApproval', () => {
  it('signs with an ssh-keygen Ed25519 key in the approval namespace', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'approval-key-test-'));
    try {
      const key = join(dir, 'key');
      await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', key]);
      const signature = await signApproval(FIELDS, key);
      expect(signature.startsWith('-----BEGIN SSH SIGNATURE-----')).toBe(true);
      const sigFile = join(dir, 'sig');
      await writeFile(sigFile, signature);
      const publicLine = (await readFile(`${key}.pub`, 'utf8')).trim();
      const signers = join(dir, 'allowed');
      await writeFile(signers, `portal-approval ${publicLine}\n`);
      const verify = run('ssh-keygen', [
        '-Y', 'verify', '-f', signers, '-I', 'portal-approval',
        '-n', SIGNING_NAMESPACE, '-s', sigFile,
      ]);
      verify.child.stdin?.end(canonicalApproval(FIELDS));
      await expect(verify).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails without naming the key when the key cannot be read', async () => {
    await expect(signApproval(FIELDS, '/nonexistent/key')).rejects.toThrow(
      /^approval signing failed$/,
    );
  });
});
