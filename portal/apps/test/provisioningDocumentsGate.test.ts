import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocumentsReaderDb } from 'ghost-platform-portal-data/documents-reader';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { TenantDb, bindTenant } from 'ghost-platform-portal-data/tenant';
import { createFixture, TENANT_A, TENANT_B, type Fixture } from '../../data/test/helpers.js';
import { ConfigError } from '../src/shell/config.js';
import {
  createDocumentsGate,
  GateNotConfiguredError,
  documentsGateOver,
  UnnamedDocumentError,
} from '../src/provisioning/documentsGate.js';

// The gate the provisioning API's approval waits on, over the portal's own
// reading of what a tenant has still to accept, in the real database.

const DAY = 86_400_000;
const BASE = Date.now();
const day = (n: number): Date => new Date(BASE + n * DAY);

let fixture: Fixture;
let owner: OwnerDb;
let reader: DocumentsReaderDb;
let tenant: TenantDb;

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  // The gate reads on the documents reader's own login; the owner's publishes the documents.
  reader = new DocumentsReaderDb(fixture.documentsReader);
  tenant = new TenantDb(fixture.tenant);
  for (const kind of ['terms', 'usage'] as const) {
    await owner.publishDocument({
      kind,
      title: `${kind.toUpperCase()}_TITLE`,
      body: `${kind.toUpperCase()}_BODY`,
      effectiveAt: day(-1),
    });
  }
});

afterAll(async () => {
  await fixture.close();
});

describe('the documents gate over the portal database', () => {
  it('names every document a tenant has not accepted', async () => {
    const gate = documentsGateOver(reader);
    expect(await gate.pending(TENANT_A)).toEqual(['terms', 'usage']);
  });

  it('stops naming a document once the tenant has accepted it, and is empty when it has accepted all', async () => {
    const gate = documentsGateOver(reader);
    const scope = bindTenant(TENANT_A);
    await tenant.acceptDocument(
      scope,
      { kind: 'terms', version: 1, acceptedBy: 'SUBJECT' },
      new Date()
    );
    expect(await gate.pending(TENANT_A)).toEqual(['usage']);
    await tenant.acceptDocument(
      scope,
      { kind: 'usage', version: 1, acceptedBy: 'SUBJECT' },
      new Date()
    );
    expect(await gate.pending(TENANT_A)).toEqual([]);
    // Acceptance is the tenant's own: B has accepted nothing.
    expect(await gate.pending(TENANT_B)).toEqual(['terms', 'usage']);
  });

  it('reads the clock it is given: a version not yet in force is not asked for', async () => {
    const early = documentsGateOver(reader, () => day(-30));
    expect(await early.pending(TENANT_B)).toEqual([]);
  });

  it('cannot read as the owner login: the gate reads as the documents reader role, which the owner login cannot assume', async () => {
    const gate = documentsGateOver(new DocumentsReaderDb(fixture.owner));
    await expect(gate.pending(TENANT_A)).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('rejects, rather than answering empty, when the reading fails', async () => {
    const gate = documentsGateOver({
      pendingAcceptances: () => Promise.reject(new Error('DATABASE_DOWN')),
    });
    await expect(gate.pending(TENANT_A)).rejects.toThrow('DATABASE_DOWN');
  });

  it('rejects a pending document of a kind a tenant does not accept', async () => {
    const gate = documentsGateOver({
      pendingAcceptances: () => Promise.resolve([{ kind: 'subprocessors' } as never]),
    });
    await expect(gate.pending(TENANT_A)).rejects.toBeInstanceOf(UnnamedDocumentError);
  });
});

describe('the gate the provisioning service loads', () => {
  it('is made without a connection file named, and refuses every promotion by name', async () => {
    for (const env of [{}, { PROVISIONING_DATABASE_URL_FILE: '' }]) {
      const gate = createDocumentsGate(env, () => {
        throw new Error('no file may be read');
      });
      const error: unknown = await gate.pending(TENANT_A).then(
        () => undefined,
        (rejection: unknown) => rejection
      );
      expect(error).toBeInstanceOf(GateNotConfiguredError);
      expect((error as { code: string }).code).toBe('documents-gate-not-configured');
    }
  });

  it('refuses to be made when the connection file it names cannot be read', () => {
    const unreadable = (): string => {
      throw new ConfigError('cannot read');
    };
    expect(() =>
      createDocumentsGate({ PROVISIONING_DATABASE_URL_FILE: '/run/none' }, unreadable)
    ).toThrow(ConfigError);
  });

  it('reads the connection from the file and never from the environment, and rejects when it cannot connect', async () => {
    const read = (path: string): string => {
      expect(path).toBe('/run/provisioning/database-url');
      // Nothing listens on port 1: the reading fails, and so the approval would be refused.
      return 'postgres://nobody@127.0.0.1:1/portal\n';
    };
    const gate = createDocumentsGate(
      { PROVISIONING_DATABASE_URL_FILE: '/run/provisioning/database-url' },
      read
    );
    await expect(gate.pending(TENANT_A)).rejects.toThrow();
  });
});
