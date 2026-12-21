import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

/** ssh-keygen -Y verify, the way the demo host checks it: principal, namespace and the signed bytes. */
function verifies(signature: string, bytes: string): boolean {
  const sig = join(dir, `sig-${Math.random().toString(36).slice(2)}`);
  writeFileSync(sig, signature);
  try {
    execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', signersPath, '-I', SIGNING_PRINCIPAL, '-n', SIGNING_NAMESPACE, '-s', sig],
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
      approvalSigning: {
        keyPath,
        siteNameOf: async (tenantId) => {
          reads.push(tenantId);
          return 'harbour-news';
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

    const approval = (answer.json as { approval: { approval_id: string; approved_at: string } })
      .approval;
    const expires = new Date(Date.parse(approval.approved_at) + 24 * 3600 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const bytes = canonicalApproval({
      approval_id: approval.approval_id,
      approved_at: approval.approved_at,
      demo_id: DEMO_A,
      expires_at: expires,
      promotion_id: requestId,
      slug: 'harbour-news',
    });
    const signature = running.service.store.liveApprovalSignature(requestId);
    expect(signature).toBeDefined();
    expect(verifies(signature ?? '', bytes)).toBe(true);
  });

  it('refuses by name, and records nothing, when the tenant has no site name', async () => {
    const running = await rig.start({
      approvalSigning: { keyPath, siteNameOf: async () => undefined },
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
        siteNameOf: () => Promise.reject(new Error('register unreachable')),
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
      approvalSigning: { keyPath, siteNameOf: async () => 'harbour-news' },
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
