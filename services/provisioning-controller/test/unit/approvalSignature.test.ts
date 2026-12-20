import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalApproval,
  loadSigningConfig,
  SIGNING_NAMESPACE,
  signApproval,
  type SignedApproval,
} from '../../src/service/approvalSignature.js';

const FIELDS: SignedApproval = {
  approval_id: 'approval-88',
  approved_at: '2026-12-20T10:00:00Z',
  demo_id: 'demo-uuid-3',
  expires_at: '2026-12-21T11:00:00Z',
  promotion_id: 'promo-2026-12-20a',
  slug: 'demo-3',
};

let dir = '';
let key = '';
let otherKey = '';

/** Verifies a signature the way the demo host does: ssh-keygen -Y verify, principal, namespace. */
function verifies(signature: string, fields: SignedApproval, signerKey: string = key): boolean {
  const signers = join(dir, `signers-${Math.random().toString(36).slice(2)}`);
  writeFileSync(
    signers,
    `portal-approval ${readFileSync(`${signerKey}.pub`, 'utf8').trim()}\n`,
  );
  const sig = join(dir, `sig-${Math.random().toString(36).slice(2)}`);
  writeFileSync(sig, signature);
  try {
    execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', signers, '-I', 'portal-approval', '-n', SIGNING_NAMESPACE, '-s', sig],
      { input: canonicalApproval(fields), stdio: ['pipe', 'ignore', 'ignore'] },
    );
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'approval-key-test-'));
  key = join(dir, 'key');
  otherKey = join(dir, 'other');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', key]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', otherKey]);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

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
  it('holds exactly the six fields, sorted, compact', () => {
    expect(canonicalApproval(FIELDS)).toBe(
      '{"approval_id":"approval-88","approved_at":"2026-12-20T10:00:00Z","demo_id":"demo-uuid-3","expires_at":"2026-12-21T11:00:00Z","promotion_id":"promo-2026-12-20a","slug":"demo-3"}',
    );
  });

  it('is the same whatever order the fields were given in', () => {
    const reversed = Object.fromEntries(Object.entries(FIELDS).reverse()) as SignedApproval;
    expect(canonicalApproval(reversed)).toBe(canonicalApproval(FIELDS));
  });
});

describe('signApproval', () => {
  it('makes an SSHSIG that the demo host verifies for these fields', () => {
    const signature = signApproval(FIELDS, key);
    expect(signature.startsWith('-----BEGIN SSH SIGNATURE-----')).toBe(true);
    expect(verifies(signature, FIELDS)).toBe(true);
  });

  it.each(['approval_id', 'approved_at', 'demo_id', 'expires_at', 'promotion_id', 'slug'] as const)(
    'fails when %s is changed after signing',
    (field) => {
      const signature = signApproval(FIELDS, key);
      const changed = { ...FIELDS, [field]: `${FIELDS[field]}x` };
      expect(verifies(signature, changed)).toBe(false);
    },
  );

  it('fails under another key', () => {
    expect(verifies(signApproval(FIELDS, otherKey), FIELDS, key)).toBe(false);
  });

  it('fails without naming the key when the key cannot be read', () => {
    expect(() => signApproval(FIELDS, '/nonexistent/key')).toThrow(/^approval signing failed$/);
  });
});
