import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocumentsReaderDb } from '../src/documentsReader/index.js';
import { OwnerDb } from '../src/owner/index.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import { TENANT_A, TENANT_B, createFixture, type Fixture } from './helpers.js';

const DAY = 86_400_000;
// The database stamps a version's publication time from its own clock, so the
// timeline is built from the real time now; reads pass a clock of their own.
const BASE = Date.now();
const day = (n: number): Date => new Date(BASE + n * DAY);

const NOW = day(10);
const UNREGISTERED = '99999999-9999-4999-8999-999999999999';

let fixture: Fixture;
let owner: OwnerDb;
let reader: DocumentsReaderDb;
let tenant: TenantDb;
const scopeA = bindTenant(TENANT_A);

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  // The reading runs on the documents reader's own login, never the owner's.
  reader = new DocumentsReaderDb(fixture.documentsReader);
  tenant = new TenantDb(fixture.tenant);
});

afterAll(async () => {
  await fixture.close();
});

describe('the documents reader reading of what a tenant has yet to accept', () => {
  it('is empty while no document is in force: there is nothing to accept', async () => {
    expect(await reader.pendingAcceptances(TENANT_A, NOW)).toEqual([]);
  });

  it('names each current document a tenant has not accepted, and never one it has', async () => {
    await owner.publishDocument({
      kind: 'terms',
      title: 'TERMS_TITLE',
      body: 'TERMS_BODY_V1',
      effectiveAt: day(-40),
    });
    await owner.publishDocument({
      kind: 'usage',
      title: 'USAGE_TITLE',
      body: 'USAGE_BODY_V1',
      effectiveAt: day(-40),
    });
    expect(
      (await reader.pendingAcceptances(TENANT_A, NOW)).map((d) => [d.kind, d.version])
    ).toEqual([
      ['terms', 1],
      ['usage', 1],
    ]);

    await tenant.acceptDocument(scopeA, { kind: 'terms', version: 1, acceptedBy: 'SUBJECT' }, NOW);
    expect((await reader.pendingAcceptances(TENANT_A, NOW)).map((d) => d.kind)).toEqual(['usage']);
    // Another tenant's acceptance is its own: B has accepted nothing.
    expect((await reader.pendingAcceptances(TENANT_B, NOW)).map((d) => d.kind)).toEqual([
      'terms',
      'usage',
    ]);

    await tenant.acceptDocument(scopeA, { kind: 'usage', version: 1, acceptedBy: 'SUBJECT' }, NOW);
    expect(await reader.pendingAcceptances(TENANT_A, NOW)).toEqual([]);
  });

  it('agrees with the tenant gate: the reading and the tenant view are one rule', async () => {
    for (const scope of [scopeA, bindTenant(TENANT_B)]) {
      const own = await tenant.pendingAcceptances(scope, NOW);
      const tenantId = scope.tenantId;
      const read = await reader.pendingAcceptances(tenantId, NOW);
      expect(read.map((d) => [d.kind, d.version])).toEqual(own.map((d) => [d.kind, d.version]));
    }
  });

  it('asks again for a new version in force, and not before it is', async () => {
    await owner.publishDocument({
      kind: 'terms',
      title: 'TERMS_TITLE_V2',
      body: 'TERMS_BODY_V2',
      effectiveAt: day(20),
    });
    expect(await reader.pendingAcceptances(TENANT_A, NOW)).toEqual([]);
    const later = await reader.pendingAcceptances(TENANT_A, day(21));
    expect(later.map((d) => [d.kind, d.version])).toEqual([['terms', 2]]);
  });

  it('never lets a tenant that is not registered through while a document is in force', async () => {
    const pending = await reader.pendingAcceptances(UNREGISTERED, NOW);
    expect(pending.map((d) => d.kind)).toEqual(['terms', 'usage']);
  });

  it('refuses an id that is not a tenant id before a statement runs', async () => {
    await expect(reader.pendingAcceptances('not-a-uuid', NOW)).rejects.toThrow();
  });
});
