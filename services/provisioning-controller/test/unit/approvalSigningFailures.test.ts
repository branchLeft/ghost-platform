import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ServiceOptions } from '../../src/service/service.js';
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
import { CONSENT } from './consentRecord.js';

/*
 * The real service with approval signing on, when a value to sign cannot be read or the signature
 * cannot be made. Every case leaves the request pending with no approval and no signature. No key
 * is made here: the one "key" is a file of text that is not a key.
 */

type Sources = NonNullable<ServiceOptions['approvalSigning']>['sources'];

const SLUG = 'harbour-news';
const JSON_HEADER = { 'content-type': 'application/json' };
const APPROVE_BODY = JSON.stringify({ signup_address: 'signup-address@example.test' });

let dir = '';
let notAKey = '';
let rig: Rig;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'approval-signing-failures-'));
  notAKey = join(dir, 'not-a-key');
  writeFileSync(notAKey, 'this file holds no private key\n', { mode: 0o600 });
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

/** A pending request for tenant A on a service signing with `keyPath`, and the answer to its approval. */
async function approveWith(
  sources: Sources,
  keyPath: string
): Promise<{
  readonly running: RunningService;
  readonly requestId: string;
  readonly status: number;
  readonly json: unknown;
  readonly text: string;
}> {
  const running = await rig.start({ approvalSigning: { keyPath, sources } });
  const made = await raw(running.baseUrl, 'POST', `/tenants/${TENANT_A}/promotion-requests`, {
    headers: { ...JSON_HEADER, 'x-tenant-credential': TENANT_A_CREDENTIAL },
    body: JSON.stringify({ tier: 'essentials', consent: CONSENT }),
  });
  expect(made.status).toBe(201);
  const requestId = (made.json as { request_id: string }).request_id;
  const answer = await raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
    headers: { ...JSON_HEADER, 'x-owner-credential': OWNER_CREDENTIAL },
    body: APPROVE_BODY,
  });
  return {
    running,
    requestId,
    status: answer.status,
    json: answer.json,
    text: JSON.stringify(answer.json),
  };
}

function expectNothingRecorded(running: RunningService, requestId: string): void {
  expect(running.service.store.getRequest(requestId)).toMatchObject({
    state: 'pending',
    approval: null,
  });
  expect(running.service.store.liveApprovalSignature(requestId)).toBeUndefined();
}

describe('an approval whose demo id cannot be signed', () => {
  it('is refused by name, and records nothing, when the demo id source cannot be read', async () => {
    const answer = await approveWith(
      {
        siteNameOf: async () => SLUG,
        demoIdOf: () => Promise.reject(new Error('demo host unreachable')),
      },
      notAKey
    );
    expect([answer.status, answer.json]).toEqual([409, { code: 'demo-id-unavailable' }]);
    expectNothingRecorded(answer.running, answer.requestId);
  });

  it.each([
    ['upper case', DEMO_A.toUpperCase()],
    ['not a UUID', 'demo-1'],
    ['empty', ''],
    ['a UUID with text after it', `${DEMO_A}\n`],
  ])('is refused by name, and records nothing, when the id read is %s', async (_what, demoId) => {
    const answer = await approveWith(
      { siteNameOf: async () => SLUG, demoIdOf: async () => demoId },
      notAKey
    );
    expect([answer.status, answer.json]).toEqual([409, { code: 'demo-id-unavailable' }]);
    expectNothingRecorded(answer.running, answer.requestId);
  });
});

describe('an approval whose site name cannot be signed', () => {
  it.each([
    ['upper case', 'Harbour-News'],
    ['too short', 'ab'],
    ['27 characters', `a${'b'.repeat(26)}`],
    ['ending in a hyphen', 'harbour-'],
    ['holding a dot', 'harbour.news'],
  ])('is refused by name, and records nothing, when the name read is %s', async (_what, slug) => {
    const answer = await approveWith(
      { siteNameOf: async () => slug, demoIdOf: async () => DEMO_A },
      notAKey
    );
    expect([answer.status, answer.json]).toEqual([409, { code: 'slug-unavailable' }]);
    expectNothingRecorded(answer.running, answer.requestId);
  });
});

describe('an approval whose signature cannot be made', () => {
  for (const [what, keyPath] of [
    ['holds no key', (): string => notAKey],
    ['does not exist', (): string => join(dir, 'absent-key')],
  ] as const) {
    it(`fails closed when the key file ${what}: a 500, nothing recorded, and no path in the answer`, async () => {
      const answer = await approveWith(
        { siteNameOf: async () => SLUG, demoIdOf: async () => DEMO_A },
        keyPath()
      );
      expect(answer.status).toBe(500);
      expect(answer.text).not.toContain(dir);
      expect(answer.text).not.toContain('key');
      expectNothingRecorded(answer.running, answer.requestId);
    });
  }
});
