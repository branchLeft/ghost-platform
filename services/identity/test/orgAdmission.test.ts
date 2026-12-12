import { createSign, generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTokenVerifier } from '../src/verifier.js';
import type { Jwk } from '../src/verifier.js';
import { CLAIM_PROJECT_ROLES, CLAIM_RESOURCE_OWNER } from '../src/tokens.js';

// An application that asks, per token, whether an organisation is admitted:
// the portal asks its register. Every other check is the verifier's own and
// must stay as strict as with a fixed set.

const ISSUER = 'https://id.example.test';
const NOW = 1_800_000_000;

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const exported = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
const jwk: Jwk = { kty: 'RSA', n: exported.n, e: exported.e, kid: 'k1', use: 'sig', alg: 'RS256' };
const keys = async (): Promise<readonly Jwk[]> => [jwk];

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

const claimsFor = (org: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISSUER,
  aud: ['app', 'peer', 'project'],
  client_id: 'app',
  sub: 'user-1',
  exp: NOW + 600,
  [CLAIM_RESOURCE_OWNER]: org,
  [CLAIM_PROJECT_ROLES]: { 'tenant-admin': { [org]: 'a.example.test' } },
  ...over,
});

function sign(payload: unknown, key: KeyObject = privateKey): string {
  const header = b64({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' });
  const body = b64(payload);
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  return `${header}.${body}.${signer.sign(key).toString('base64url')}`;
}

type Ask = (orgId: string) => Promise<boolean>;

function asking(ask: Ask) {
  return createTokenVerifier({
    issuer: ISSUER,
    clientId: 'app',
    requiredRole: 'tenant-admin',
    allowedOrgIds: ask,
    fetchKeys: keys,
    clock: () => NOW,
  });
}

describe('a verifier that asks whether an organisation is admitted', () => {
  it('admits an organisation the answer admits, and asks about that organisation alone', async () => {
    const asked: string[] = [];
    const v = asking(async (org) => {
      asked.push(org);
      return org === 'org-new';
    });
    expect(await v.verify(sign(claimsFor('org-new')))).toEqual({
      ok: true,
      orgId: 'org-new',
      subject: 'user-1',
    });
    expect(asked).toEqual(['org-new']);
  });

  it('refuses an organisation the answer does not admit', async () => {
    const v = asking(async () => false);
    expect(await v.verify(sign(claimsFor('org-other')))).toEqual({
      ok: false,
      reason: 'organisation is not permitted here',
    });
  });

  it('reads the answer afresh for every token, so a change needs no restart', async () => {
    const admitted = new Set<string>();
    const v = asking(async (org) => admitted.has(org));
    const token = sign(claimsFor('org-new'));
    expect((await v.verify(token)).ok).toBe(false);
    admitted.add('org-new');
    expect((await v.verify(token)).ok).toBe(true);
    admitted.delete('org-new');
    expect((await v.verify(token)).ok).toBe(false);
  });

  it('refuses when the question fails, whether it throws or rejects; it never admits', async () => {
    const throwing = asking(() => {
      throw new Error('database is down');
    });
    const rejecting = asking(async () => {
      throw new Error('database is down');
    });
    for (const v of [throwing, rejecting]) {
      expect(await v.verify(sign(claimsFor('org-new')))).toEqual({
        ok: false,
        reason: 'token could not be verified',
      });
    }
  });

  it('admits only an answer that is exactly true', async () => {
    for (const answer of ['yes', 1, {}, undefined, null]) {
      const v = asking((async () => answer) as unknown as Ask);
      expect((await v.verify(sign(claimsFor('org-new')))).ok).toBe(false);
    }
  });

  it('is as strict as a fixed set about everything but the organisation', async () => {
    const calls: string[] = [];
    const v = asking(async (org) => {
      calls.push(org);
      return true;
    });
    const cases: Array<[string, unknown]> = [
      ['wrong issuer', sign(claimsFor('org-new', { iss: 'https://evil.example.test' }))],
      ['other client', sign(claimsFor('org-new', { client_id: 'peer' }))],
      ['not issued to this application', sign(claimsFor('org-new', { aud: ['peer'] }))],
      ['expired', sign(claimsFor('org-new', { exp: NOW - 120 }))],
      [
        'role not granted to the organisation',
        sign(claimsFor('org-new', { [CLAIM_PROJECT_ROLES]: { 'tenant-admin': { 'org-x': 'x' } } })),
      ],
      [
        'wrong role',
        sign(claimsFor('org-new', { [CLAIM_PROJECT_ROLES]: { owner: { 'org-new': 'x' } } })),
      ],
      ['no organisation', sign(claimsFor('org-new', { [CLAIM_RESOURCE_OWNER]: undefined }))],
      ['empty organisation', sign(claimsFor('', {}))],
    ];
    for (const [name, token] of cases) {
      const verdict = await v.verify(token as string);
      expect(verdict.ok, name).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it('does not ask for a token whose signature is not valid', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const calls: string[] = [];
    const v = asking(async (org) => {
      calls.push(org);
      return true;
    });
    expect(await v.verify(sign(claimsFor('org-new'), other))).toEqual({
      ok: false,
      reason: 'token signature is invalid',
    });
    expect(calls).toEqual([]);
  });

  it('still takes a fixed set, which admits only the organisations in it', async () => {
    const v = createTokenVerifier({
      issuer: ISSUER,
      clientId: 'app',
      requiredRole: 'tenant-admin',
      allowedOrgIds: new Set(['org-a']),
      fetchKeys: keys,
      clock: () => NOW,
    });
    expect((await v.verify(sign(claimsFor('org-a')))).ok).toBe(true);
    expect((await v.verify(sign(claimsFor('org-b')))).ok).toBe(false);
  });
});
