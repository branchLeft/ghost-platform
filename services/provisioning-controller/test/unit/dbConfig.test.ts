import { chmod } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PortalDatabaseError,
  TrustedFileError,
  openPortalPool,
  parseDatabaseConfig,
  readTrustedText,
  type DatabaseConfig,
} from '../../src/index.js';
import { Workdir } from '../support/workdir.js';

let work: Workdir;
beforeEach(async () => {
  work = await Workdir.create();
});
afterEach(async () => {
  await work.remove();
});

const GOOD = {
  host: 'db.example.invalid',
  port: 5433,
  name: 'portal',
  user: 'controller_login',
  passwordFile: '/SECRET_DIR_PLACEHOLDER/login',
  tls: {},
};

const problemsOf = (raw: unknown): string[] => {
  const problems: string[] = [];
  parseDatabaseConfig(raw, problems);
  return problems;
};

describe('parseDatabaseConfig', () => {
  it('accepts a section naming everything, with verified TLS against the system authorities', () => {
    const problems: string[] = [];
    expect(parseDatabaseConfig(GOOD, problems)).toEqual({ ...GOOD, tls: {} });
    expect(problems).toEqual([]);
  });

  it('defaults the port only, and takes a named authority file', () => {
    const { port: _port, ...rest } = GOOD;
    expect(parseDatabaseConfig({ ...rest, tls: { caFile: '/CA_PLACEHOLDER/ca.pem' } }, [])).toEqual(
      { ...rest, port: 5432, tls: { caFile: '/CA_PLACEHOLDER/ca.pem' } }
    );
  });

  it('accepts no TLS for a loopback host or a socket directory alone', () => {
    const hosts = ['127.0.0.1', '::1', 'localhost', '/var/lib/branchleft/control-plane-db-socket'];
    for (const host of hosts) {
      const problems: string[] = [];
      const parsed = parseDatabaseConfig({ ...GOOD, host, tls: 'off' }, problems);
      expect(problems).toEqual([]);
      expect(parsed).toMatchObject({ host, tls: undefined });
    }
    const only = 'database.tls "off" is only for a loopback host or a socket directory';
    expect(problemsOf({ ...GOOD, tls: 'off' })).toEqual([only]);
    expect(problemsOf({ ...GOOD, host: 5, tls: 'off' })).toContain(only);
    // A relative path, a name that merely contains a slash and a path with a space are no socket directory.
    for (const host of ['run/db', 'db.example/x', '/run/with space']) {
      expect(problemsOf({ ...GOOD, host, tls: 'off' })).toContain(only);
    }
  });

  it('names each thing wrong with it', () => {
    expect(problemsOf('db')).toEqual(['database is not an object']);
    expect(problemsOf([])).toEqual(['database is not an object']);
    expect(problemsOf({ ...GOOD, extra: 1 })).toEqual(['database has unknown keys: extra']);
    expect(problemsOf({ ...GOOD, host: '', name: 'has space', user: 7 })).toEqual([
      'database.host is not plain text',
      'database.name is not plain text',
      'database.user is not plain text',
    ]);
    expect(problemsOf({ ...GOOD, port: 0 })).toEqual(['database.port is not a port number']);
    expect(problemsOf({ ...GOOD, port: '5432' })).toEqual(['database.port is not a port number']);
    expect(problemsOf({ ...GOOD, passwordFile: 'relative' })).toEqual([
      'database.passwordFile is not an absolute path',
    ]);
    expect(problemsOf({ ...GOOD, tls: undefined })).toEqual([
      'database.tls is required: "off" for a loopback host or a socket directory, or an object',
    ]);
    expect(problemsOf({ ...GOOD, tls: { verify: false } })).toEqual([
      'database.tls has unknown keys: verify',
    ]);
    expect(problemsOf({ ...GOOD, tls: { caFile: 'ca.pem' } })).toEqual([
      'database.tls.caFile is not an absolute path',
    ]);
  });
});

describe('readTrustedText', () => {
  it('refuses a secret another user could read, and a plain file only when others could write it', async () => {
    const file = await work.json('login', 'x', 0o644);
    await expect(readTrustedText(file, { secret: true })).rejects.toThrow(
      'other users can read it'
    );
    expect(await readTrustedText(file, { secret: false })).toBe('"x"');
    await chmod(file, 0o666);
    await expect(readTrustedText(file, { secret: false })).rejects.toThrow(TrustedFileError);
  });
});

/** A stand-in for the `pg` driver that keeps the options it was built with. */
class FakeDriver {
  static built: Record<string, unknown>[] = [];
  static ended = 0;
  static listeners = 0;
  readonly Pool = class {
    constructor(options: Record<string, unknown>) {
      FakeDriver.built.push(options);
    }
    async connect(): Promise<unknown> {
      return {};
    }
    async end(): Promise<void> {
      FakeDriver.ended += 1;
    }
    on(_event: 'error', listener: () => void): void {
      FakeDriver.listeners += 1;
      listener();
    }
  };
}

const config = (over: Partial<DatabaseConfig>): DatabaseConfig => ({
  host: GOOD.host,
  port: 5433,
  name: 'portal',
  user: 'controller_login',
  passwordFile: '/unused',
  tls: {},
  ...over,
});

describe('openPortalPool', () => {
  beforeEach(() => {
    FakeDriver.built = [];
    FakeDriver.ended = 0;
    FakeDriver.listeners = 0;
  });

  it('builds a bounded pool from the file’s password, verifying TLS, and ends it on close', async () => {
    const passwordFile = await work.json('login', 'x');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(passwordFile, 'PASSWORD_PLACEHOLDER\n', { mode: 0o600 });
    const opened = await openPortalPool(config({ passwordFile }), {
      loadDriver: async () => new FakeDriver(),
    });
    expect(FakeDriver.built).toEqual([
      {
        host: GOOD.host,
        port: 5433,
        database: 'portal',
        user: 'controller_login',
        password: 'PASSWORD_PLACEHOLDER',
        ssl: { rejectUnauthorized: true },
        max: 2,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 10_000,
        statement_timeout: 15_000,
        application_name: 'provisioning-controller',
      },
    ]);
    expect(FakeDriver.listeners).toBe(1);
    await opened.close();
    expect(FakeDriver.ended).toBe(1);
  });

  it('verifies against the named authority, and sends no TLS only when none was named', async () => {
    const passwordFile = await work.json('login', 'x');
    const caFile = await work.json('ca.pem', 'CA_PLACEHOLDER', 0o644);
    await openPortalPool(config({ passwordFile, tls: { caFile } }), {
      loadDriver: async () => new FakeDriver(),
    });
    await openPortalPool(config({ passwordFile, host: '127.0.0.1', tls: undefined }), {
      loadDriver: async () => new FakeDriver(),
    });
    expect(FakeDriver.built[0]?.['ssl']).toEqual({
      rejectUnauthorized: true,
      ca: '"CA_PLACEHOLDER"',
    });
    expect(FakeDriver.built[1]?.['ssl']).toBe(false);
  });

  it('uses the real driver by default, and connects to nothing until a read', async () => {
    const passwordFile = await work.json('login', 'x');
    const opened = await openPortalPool(
      config({ passwordFile, host: '127.0.0.1', tls: undefined })
    );
    await opened.close();
  });

  it('refuses an empty password file, a password file others can read and a missing one, never echoing the password', async () => {
    const { writeFile } = await import('node:fs/promises');
    const empty = work.path('empty');
    await writeFile(empty, '\n', { mode: 0o600 });
    await expect(openPortalPool(config({ passwordFile: empty }))).rejects.toThrow(
      PortalDatabaseError
    );
    const open = work.path('open');
    await writeFile(open, 'PASSWORD_PLACEHOLDER', { mode: 0o644 });
    const failure = (await openPortalPool(config({ passwordFile: open })).catch(
      (e: unknown) => e
    )) as Error;
    expect(failure).toBeInstanceOf(TrustedFileError);
    expect(failure.message).not.toContain('PASSWORD_PLACEHOLDER');
    await expect(openPortalPool(config({ passwordFile: work.path('missing') }))).rejects.toThrow(
      TrustedFileError
    );
  });
});
