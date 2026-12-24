import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openPortalPool } from '../../src/dbConfig.js';
import { PortalDbReader } from '../../src/dbReaders.js';
import { ServiceConfigError, readServiceConfig } from '../../src/service/config.js';
import { createService } from '../../src/service/service.js';
import {
  DatabaseTenantSource,
  MAX_TENANTS,
  TenantSourceError,
  isServed,
  openDatabaseTenantSource,
} from '../../src/service/tenantSource.js';
import { NO_DOCUMENTS_PENDING } from '../../mock/noDocumentsGate.js';
import { FakePool, databaseError } from '../support/fakePool.js';

const base = {
  PROVISIONING_OWNER_CREDENTIAL_FILE: '/run/owner',
  PROVISIONING_TENANT_KEY_FILE: '/run/tenant-key',
  PROVISIONING_STATE_DIR: '/state',
};
const database = {
  ...base,
  PROVISIONING_TENANT_SOURCE: 'database',
  PROVISIONING_REGISTER_DB_HOST: 'db.example.test',
  PROVISIONING_REGISTER_DB_NAME: 'portal',
  PROVISIONING_REGISTER_DB_USER: 'a_login',
  PROVISIONING_REGISTER_DB_PASSWORD_FILE: '/run/db-password',
  PROVISIONING_REGISTER_DB_TLS: 'system',
};

describe('the source of tenants is chosen by explicit configuration', () => {
  it('is the register of demos unless the database is asked for, and then needs it', () => {
    expect(() => readServiceConfig({ ...base })).toThrow('PROVISIONING_DEMOS_FILE is not set');
    const file = readServiceConfig({ ...base, PROVISIONING_DEMOS_FILE: '/run/demos.json' });
    expect(file.registerDatabase).toBeUndefined();
    expect(file.demosFile).toBe('/run/demos.json');
    // Database settings with the source unset change nothing: the file is still the source.
    const stray = readServiceConfig({
      ...database,
      PROVISIONING_TENANT_SOURCE: 'file',
      PROVISIONING_DEMOS_FILE: '/run/demos.json',
    });
    expect(stray.registerDatabase).toBeUndefined();
  });

  it('reads the database settings, with the demos file left out', () => {
    const config = readServiceConfig(database);
    expect(config.demosFile).toBeUndefined();
    expect(config.seedFile).toBeUndefined();
    expect(config.registerDatabase).toEqual({
      database: {
        host: 'db.example.test',
        port: 5432,
        name: 'portal',
        user: 'a_login',
        passwordFile: '/run/db-password',
        tls: {},
      },
      timeoutMs: 5000,
    });
  });

  it('keeps a demos file and its seed when one is named, without reading it', () => {
    const config = readServiceConfig({ ...database, PROVISIONING_DEMOS_FILE: '/run/demos.json' });
    expect([config.demosFile, config.seedFile]).toEqual(['/run/demos.json', '/run/seed.json']);
  });

  it('refuses a source that is neither, naming the variable and not its value', () => {
    expect(() => readServiceConfig({ ...database, PROVISIONING_TENANT_SOURCE: 'maybe' })).toThrow(
      new ServiceConfigError('PROVISIONING_TENANT_SOURCE must be file or database')
    );
  });

  it.each([
    'PROVISIONING_REGISTER_DB_HOST',
    'PROVISIONING_REGISTER_DB_NAME',
    'PROVISIONING_REGISTER_DB_USER',
    'PROVISIONING_REGISTER_DB_PASSWORD_FILE',
    'PROVISIONING_REGISTER_DB_TLS',
  ])('refuses database mode without %s, naming it', (name) => {
    const { [name]: _gone, ...rest } = database as Record<string, string>;
    expect(() => readServiceConfig(rest)).toThrow(`${name} is not set`);
  });

  it('refuses TLS that is not stated, a CA file with TLS off, and a time out of range', () => {
    expect(() => readServiceConfig({ ...database, PROVISIONING_REGISTER_DB_TLS: 'yes' })).toThrow(
      'TLS must be off or system'
    );
    expect(() =>
      readServiceConfig({
        ...database,
        PROVISIONING_REGISTER_DB_TLS: 'off',
        PROVISIONING_REGISTER_DB_HOST: '127.0.0.1',
        PROVISIONING_REGISTER_DB_TLS_CA_FILE: '/ca',
      })
    ).toThrow('TLS_CA_FILE');
    expect(() =>
      readServiceConfig({ ...database, PROVISIONING_REGISTER_DB_TIMEOUT_MS: '0' })
    ).toThrow('TIMEOUT_MS');
    expect(() =>
      readServiceConfig({ ...database, PROVISIONING_REGISTER_DB_TIMEOUT_MS: '99999' })
    ).toThrow('TIMEOUT_MS');
  });

  it('allows TLS off only for a loopback host, and passes a CA file through', () => {
    expect(() => readServiceConfig({ ...database, PROVISIONING_REGISTER_DB_TLS: 'off' })).toThrow(
      'loopback'
    );
    const ok = readServiceConfig({
      ...database,
      PROVISIONING_REGISTER_DB_TLS_CA_FILE: '/run/ca.pem',
    });
    expect(ok.registerDatabase?.database.tls).toEqual({ caFile: '/run/ca.pem' });
  });

  it('accepts TLS off for an absolute socket directory as the host', () => {
    const config = readServiceConfig({
      ...database,
      PROVISIONING_REGISTER_DB_HOST: '/run/api-socket',
      PROVISIONING_REGISTER_DB_TLS: 'off',
    });
    expect(config.registerDatabase?.database).toMatchObject({ host: '/run/api-socket' });
    expect(config.registerDatabase?.database.tls).toBeUndefined();
  });

  it('does not start on the file when the database was asked for, or on nothing', () => {
    const asked = readServiceConfig(database);
    expect(() => createService({ config: asked, documents: NO_DOCUMENTS_PENDING })).toThrow(
      'configured but was not given'
    );
    expect(() =>
      createService({
        config: {
          port: 0,
          host: '127.0.0.1',
          ownerCredentialFile: '/x',
          tenantKeyFile: '/y',
          stateDir: '/z',
        },
        documents: NO_DOCUMENTS_PENDING,
      })
    ).toThrow('PROVISIONING_DEMOS_FILE is not set');
  });
});

const ID = '11111111-1111-4111-8111-111111111111';
const read = (rows: Record<string, unknown>[] | Error, timeoutMs = 200): Promise<unknown> =>
  new DatabaseTenantSource(new PortalDbReader(new FakePool(() => rows)), { timeoutMs }).snapshot();
const DEMO_ID = '99999999-9999-4999-8999-999999999999';
const good = { tenant_id: ID, kind: 'REAL', host: 'app-t1', slot: 1, demo_id: DEMO_ID };

describe('what the register may say', () => {
  it('reads a real tenant, placed or not', async () => {
    const snap = (await read([
      good,
      { ...good, tenant_id: ID.replace(/1/g, '2'), host: null, slot: null, demo_id: null },
    ])) as {
      rows: { placed: boolean; demoId: string | null }[];
    };
    expect(snap.rows.map((r) => r.placed)).toEqual([true, false]);
    expect(snap.rows.map((r) => r.demoId)).toEqual([DEMO_ID, null]);
  });

  it.each([
    [
      'a tenant id that is not a canonical uuid',
      { ...good, tenant_id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
    ],
    ['a kind it does not know', { ...good, kind: 'real' }],
    ['a host that is not text', { ...good, host: 5 }],
    ['a slot that is not a whole number', { ...good, slot: 1.5 }],
    ['a slot that is text', { ...good, slot: '1' }],
    ['a trial that is not an id', { ...good, demo_id: 'a-demo' }],
    ['a row that does not say which trial', { ...good, demo_id: undefined }],
  ])('refuses %s', async (_name, row) => {
    await expect(read([row])).rejects.toMatchObject({ problem: 'malformed' });
  });

  it('refuses a register too big to take whole, rather than a part of it', async () => {
    const many = Array.from({ length: MAX_TENANTS + 1 }, (_, i) => ({
      ...good,
      tenant_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    }));
    await expect(read(many)).rejects.toMatchObject({ problem: 'too-many' });
  });

  it('names a database failure by code and carries none of the database’s words', async () => {
    const error = (await read(databaseError('08006', 'password for someone@example.test')).catch(
      (e: unknown) => e
    )) as TenantSourceError;
    expect(error).toBeInstanceOf(TenantSourceError);
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/someone|08006/);
    expect(error.problem).toBe('unreachable');
  });
});

describe('who is served', () => {
  const row = (kind: 'REAL' | 'DEMO', placed: boolean) => ({
    tenantId: ID,
    kind,
    placed,
    demoId: null,
  });
  it.each([
    ['no row', undefined, false, false],
    ['a demo slot', row('DEMO', true), false, false],
    ['a placed customer', row('REAL', true), false, true],
    ['a customer waiting for its place', row('REAL', false), false, true],
    ['a customer leaving, still placed', row('REAL', true), true, true],
    ['a customer that has left', row('REAL', false), true, false],
  ])('%s', (_name, one, departing, served) => {
    expect(isServed(one, departing)).toBe(served);
  });
});

describe('a database source that cannot be opened ends the start the way any bad setting does', () => {
  const settings = (passwordFile: string) => ({
    host: 'db.example.test',
    port: 5432,
    name: 'portal',
    user: 'a_login',
    passwordFile,
    tls: {},
  });
  const dir = mkdtempSync(join(tmpdir(), 'register-db-'));
  const file = (name: string, mode: number, text = 'a-password\n'): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    chmodSync(path, mode);
    return path;
  };

  it.each([
    ['readable by others', file('open', 0o644)],
    ['writable by others', file('writable', 0o620)],
    ['missing', join(dir, 'missing')],
    ['empty', file('empty', 0o600, '')],
  ])(
    'refuses a password file that is %s as a ServiceConfigError, naming no path or password',
    async (_name, path) => {
      const error = await openDatabaseTenantSource({
        database: settings(path),
        timeoutMs: 1000,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ServiceConfigError);
      expect((error as Error).message).not.toMatch(/register-db-|a-password/);
    }
  );

  it('opens with a usable file, and uses the pool it was given', async () => {
    const path = file('good', 0o600);
    let closed = false;
    const opened = await openDatabaseTenantSource(
      { database: settings(path), timeoutMs: 1000 },
      (config) =>
        openPortalPool(config, {
          loadDriver: () =>
            Promise.resolve({
              Pool: class {
                connect(): Promise<unknown> {
                  return Promise.resolve({});
                }
                end(): Promise<void> {
                  closed = true;
                  return Promise.resolve();
                }
                on(): unknown {
                  return undefined;
                }
              },
            }),
        })
    );
    expect(opened.source).toBeInstanceOf(DatabaseTenantSource);
    await opened.pool.close();
    expect(closed).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
