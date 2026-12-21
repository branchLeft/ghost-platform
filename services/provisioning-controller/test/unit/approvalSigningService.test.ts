import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { raw } from '../support/mockHarness.js';
import {
  DEMO_A,
  OWNER_CREDENTIAL,
  TENANT_A,
  TENANT_A_CREDENTIAL,
  makeRig,
  type Rig,
  type RunningService,
} from '../support/serviceHarness.js';
import {
  canonicalApproval,
  SIGNING_NAMESPACE,
  SIGNING_PRINCIPAL,
} from '../../src/service/approvalSignature.js';
import { CONSENT } from './consentRecord.js';

/*
 * The real service (createService over the file register), with approval signing on and off.
 * Keys are made here for the test only: an Ed25519 key in a temporary directory, never a real one.
 */

let dir = '';
let keyPath = '';
let signersPath = '';
let rig: Rig;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'approval-signing-service-'));
  keyPath = join(dir, 'portal-approval-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', keyPath]);
  const pub = execFileSync('cat', [`${keyPath}.pub`], { encoding: 'utf8' }).trim();
  signersPath = join(dir, 'allowed-signers');
  writeFileSync(signersPath, `${SIGNING_PRINCIPAL} ${pub}\n`);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await rig.cleanup();
});

const t = (credential: string): Record<string, string> => ({ 'x-tenant-credential': credential });
const JSON_HEADER = { 'content-type': 'application/json' };
const oj = (): Record<string, string> => ({
  'x-owner-credential': OWNER_CREDENTIAL,
  ...JSON_HEADER,
});
const APPROVE_BODY = JSON.stringify({ signup_address: 'signup-address@example.test' });
const ask = JSON.stringify({ tier: 'essentials', consent: CONSENT });
// The demo's own id, as the demo host's slot record holds it (the host refuses any other).
const DEMO_OWN_ID = DEMO_A;
const SLUG = 'harbour-news';
const NOW = '2026-12-20T11:00:00Z';
// The host's own builder (export_entry.canonical_payload over PORTAL_FIELDS, run in Python) for
// these exact values, and its sha256. The approval ids are the harness's counter: the first id is
// the request's, the second the approval's.
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const APPROVAL_ID = '00000000-0000-4000-8000-000000000002';
const HOST_GOLDEN =
  '{"approval_id":"00000000-0000-4000-8000-000000000002","approved_at":"2026-12-20T11:00:00Z","demo_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expires_at":"2026-12-21T11:00:00Z","promotion_id":"00000000-0000-4000-8000-000000000001","slug":"harbour-news"}';
const HOST_SHA256 = '1453c563fb5d7c60fdf11cf7c856070419df47cd1c3a3926f640f4abf412a65b';

/** ssh-keygen -Y verify, the way the demo host checks it: principal, namespace and the signed bytes. */
function verifies(signature: string, bytes: string): boolean {
  const sig = join(dir, `sig-${Math.random().toString(36).slice(2)}`);
  writeFileSync(sig, signature);
  try {
    execFileSync(
      'ssh-keygen',
      [
        '-Y',
        'verify',
        '-f',
        signersPath,
        '-I',
        SIGNING_PRINCIPAL,
        '-n',
        SIGNING_NAMESPACE,
        '-s',
        sig,
      ],
      { input: bytes, stdio: ['pipe', 'ignore', 'ignore'] }
    );
    return true;
  } catch {
    return false;
  }
}

async function requestForA(running: RunningService): Promise<string> {
  const made = await raw(running.baseUrl, 'POST', `/tenants/${TENANT_A}/promotion-requests`, {
    headers: { ...JSON_HEADER, ...t(TENANT_A_CREDENTIAL) },
    body: ask,
  });
  expect(made.status).toBe(201);
  return (made.json as { request_id: string }).request_id;
}

describe('approval signing in the real service, on', () => {
  it('answers an approve, and the stored signature verifies over the five fields with the read name', async () => {
    const reads: string[] = [];
    const running = await rig.start({
      now: () => new Date(NOW),
      approvalSigning: {
        keyPath,
        sources: {
          siteNameOf: async (tenantId) => {
            reads.push(tenantId);
            return SLUG;
          },
          demoIdOf: async () => DEMO_OWN_ID,
        },
      },
    });
    const requestId = await requestForA(running);
    const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
      headers: oj(),
      body: APPROVE_BODY,
    });
    expect(answer.status).toBe(200);
    expect(reads).toEqual([TENANT_A]);
    expect(requestId).toBe(REQUEST_ID);
    expect((answer.json as { approval: { approval_id: string } }).approval.approval_id).toBe(
      APPROVAL_ID
    );

    // One real demo row, through the handler: the bytes are the host's bytes, and its signature verifies.
    const bytes = canonicalApproval({
      approval_id: APPROVAL_ID,
      approved_at: NOW,
      demo_id: DEMO_OWN_ID,
      expires_at: '2026-12-21T11:00:00Z',
      promotion_id: REQUEST_ID,
      slug: SLUG,
    });
    expect(bytes).toBe(HOST_GOLDEN);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(HOST_SHA256);
    const signature = running.service.store.liveApprovalSignature(requestId);
    expect(signature).toBeDefined();
    expect(verifies(signature ?? '', bytes)).toBe(true);
  });

  it('refuses by name, and records nothing, when the demo id is not known', async () => {
    const running = await rig.start({
      now: () => new Date(NOW),
      approvalSigning: {
        keyPath,
        sources: { siteNameOf: async () => SLUG, demoIdOf: async () => undefined },
      },
    });
    const requestId = await requestForA(running);
    const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
      headers: oj(),
      body: APPROVE_BODY,
    });
    expect([answer.status, answer.json]).toEqual([409, { code: 'demo-id-unavailable' }]);
    expect(running.service.store.getRequest(requestId)).toMatchObject({
      state: 'pending',
      approval: null,
    });
  });

  it('refuses by name, and records nothing, when the tenant has no site name', async () => {
    const running = await rig.start({
      approvalSigning: {
        keyPath,
        sources: { siteNameOf: async () => undefined, demoIdOf: async () => DEMO_OWN_ID },
      },
    });
    const requestId = await requestForA(running);
    const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
      headers: oj(),
      body: APPROVE_BODY,
    });
    expect([answer.status, answer.json]).toEqual([409, { code: 'slug-unavailable' }]);
    expect(running.service.store.getRequest(requestId)).toMatchObject({
      state: 'pending',
      approval: null,
    });
  });

  it('refuses by name, and records nothing, when the register cannot be read', async () => {
    const running = await rig.start({
      approvalSigning: {
        keyPath,
        sources: {
          siteNameOf: () => Promise.reject(new Error('register unreachable')),
          demoIdOf: async () => DEMO_OWN_ID,
        },
      },
    });
    const requestId = await requestForA(running);
    const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
      headers: oj(),
      body: APPROVE_BODY,
    });
    expect([answer.status, answer.json]).toEqual([409, { code: 'slug-unavailable' }]);
    expect(running.service.store.getRequest(requestId)).toMatchObject({ state: 'pending' });
  });

  it('signs the name it read: a different name does not verify with that signature', async () => {
    const running = await rig.start({
      approvalSigning: {
        keyPath,
        sources: { siteNameOf: async () => SLUG, demoIdOf: async () => DEMO_OWN_ID },
      },
    });
    const requestId = await requestForA(running);
    const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
      headers: oj(),
      body: APPROVE_BODY,
    });
    const approval = (answer.json as { approval: { approval_id: string; approved_at: string } })
      .approval;
    const expires = new Date(Date.parse(approval.approved_at) + 24 * 3600 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const signature = running.service.store.liveApprovalSignature(requestId) ?? '';
    const renamed = canonicalApproval({
      approval_id: approval.approval_id,
      approved_at: approval.approved_at,
      demo_id: DEMO_A,
      expires_at: expires,
      promotion_id: requestId,
      slug: 'other-news',
    });
    expect(verifies(signature, renamed)).toBe(false);
  });
});

describe('approval signing in the real service, off', () => {
  it('approves as the base does, reads no name and stores no signature', async () => {
    const running = await rig.start();
    const requestId = await requestForA(running);
    const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
      headers: oj(),
      body: APPROVE_BODY,
    });
    expect(answer.status).toBe(200);
    expect(running.service.store.liveApprovalSignature(requestId)).toBeUndefined();
  });
});
