import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  ProvisionRefused,
  loadConfig,
  poolFor,
  redact,
  runProvision,
  sqlState,
  type ProvisionConfig,
} from '../provision/provisionPortal.js';
import {
  addedGrantStatements,
  catchUpGrantStatements,
  createPrincipal,
  grantStatements,
  ident,
  rotatePassword,
} from '../provision/provision.js';
import {
  ROW_SECURITY,
  grantsAt,
  manifest,
  principalNames,
  rowSecurityEnabled,
} from '../provision/manifest.js';
import type { Principal } from '../provision/manifest.js';
import { scramVerifier } from '../provision/scram.js';

// The command's inputs, its redaction and its connections, without a server.

const TENANT_PW = 'tenant-secret-9f2c41';
const OWNER_PW = 'owner-secret-77ab03';
const PROVISIONER_PW = 'provisioner-secret-5d19e8';
const PROSPECT_PW = 'prospect-secret-c41a7d';
const CONTROLLER_PW = 'controller-secret-8e60b5';
const DOCUMENTS_READER_PW = 'documents-reader-secret-2d71f4';
const PROVISIONING_API_PW = 'provisioning-api-secret-6c3a19';
const MIGRATOR_PW = 'migrator-secret-3b8e72';
const ADMIN_PW = 'admin-secret-c0ffee';

function files(entries: Record<string, string>): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'portal-provision-'));
  const env: Record<string, string> = {};
  for (const [name, content] of Object.entries(entries)) {
    const path = join(dir, name);
    writeFileSync(path, content);
    env[name] = path;
  }
  return { dir, env };
}

const GOOD = {
  PORTAL_ADMIN_URL_FILE: `postgres://admin:${ADMIN_PW}@db.invalid:5432/postgres\n`,
  PORTAL_TENANT_PASSWORD_FILE: `${TENANT_PW}\n`,
  PORTAL_OWNER_PASSWORD_FILE: `${OWNER_PW}\n`,
  PORTAL_PROVISIONER_PASSWORD_FILE: `${PROVISIONER_PW}\n`,
  PORTAL_PROSPECT_PASSWORD_FILE: `${PROSPECT_PW}\n`,
  PORTAL_CONTROLLER_PASSWORD_FILE: `${CONTROLLER_PW}\n`,
  PORTAL_DOCUMENTS_READER_PASSWORD_FILE: `${DOCUMENTS_READER_PW}\n`,
  PORTAL_PROVISIONING_API_PASSWORD_FILE: `${PROVISIONING_API_PW}\n`,
  PORTAL_MIGRATOR_PASSWORD_FILE: `${MIGRATOR_PW}\n`,
};

describe('loadConfig', () => {
  it('reads the connection and the six passwords from files, trimming one newline', () => {
    const { dir, env } = files(GOOD);
    const config = loadConfig(env, []);
    rmSync(dir, { recursive: true });
    expect(config.adminUrl).toBe(`postgres://admin:${ADMIN_PW}@db.invalid:5432/postgres`);
    expect(config.tenantPassword).toBe(TENANT_PW);
    expect(config.ownerPassword).toBe(OWNER_PW);
    expect(config.provisionerPassword).toBe(PROVISIONER_PW);
    expect(config.prospectPassword).toBe(PROSPECT_PW);
    expect(config.controllerPassword).toBe(CONTROLLER_PW);
    expect(config.documentsReaderPassword).toBe(DOCUMENTS_READER_PW);
    expect(config.provisioningApiPassword).toBe(PROVISIONING_API_PW);
    expect(config.provisioningApiLogin).toBe('portal_provisioning_api_login');
    expect(config.migratorPassword).toBe(MIGRATOR_PW);
    expect(config.migratorLogin).toBe('portal_migrator_login');
    expect(config.database).toBe('portal');
    expect(config.tenantLogin).toBe('portal_tenant_login');
    expect(config.ownerLogin).toBe('portal_owner_login');
    expect(config.provisionerLogin).toBe('portal_provisioner_login');
    expect(config.prospectLogin).toBe('portal_prospect_login');
    expect(config.controllerLogin).toBe('portal_controller_login');
    expect(config.documentsReaderLogin).toBe('portal_documents_reader_login');
  });

  it('takes the database and login names from the environment when given', () => {
    const { dir, env } = files(GOOD);
    const config = loadConfig(
      {
        ...env,
        PORTAL_DATABASE_NAME: 'p2',
        PORTAL_TENANT_LOGIN: 't2',
        PORTAL_OWNER_LOGIN: 'o2',
        PORTAL_PROVISIONER_LOGIN: 'p3',
        PORTAL_PROSPECT_LOGIN: 'q5',
        PORTAL_CONTROLLER_LOGIN: 'c6',
        PORTAL_DOCUMENTS_READER_LOGIN: 'd7',
        PORTAL_PROVISIONING_API_LOGIN: 'a8',
        PORTAL_MIGRATOR_LOGIN: 'm4',
      },
      []
    );
    rmSync(dir, { recursive: true });
    expect([
      config.database,
      config.tenantLogin,
      config.ownerLogin,
      config.provisionerLogin,
      config.prospectLogin,
      config.controllerLogin,
      config.documentsReaderLogin,
      config.provisioningApiLogin,
      config.migratorLogin,
    ]).toEqual(['p2', 't2', 'o2', 'p3', 'q5', 'c6', 'd7', 'a8', 'm4']);
  });

  it.each([
    'PORTAL_ADMIN_URL_FILE',
    'PORTAL_TENANT_PASSWORD_FILE',
    'PORTAL_OWNER_PASSWORD_FILE',
    'PORTAL_PROVISIONER_PASSWORD_FILE',
    'PORTAL_CONTROLLER_PASSWORD_FILE',
    'PORTAL_MIGRATOR_PASSWORD_FILE',
  ])('refuses with a clear error when %s is missing', (name) => {
    const { dir, env } = files(GOOD);
    delete env[name];
    expect(() => loadConfig(env, [])).toThrow(new RegExp(`${name} must name a file`));
    rmSync(dir, { recursive: true });
  });

  it('needs no provisioning API password file: the delivery keeps that login its own password, so the full run asks for no typed secret', () => {
    const { dir, env } = files(GOOD);
    delete env['PORTAL_PROVISIONING_API_PASSWORD_FILE'];
    const config = loadConfig(env, []);
    expect(config.provisioningApiPassword).toBe('');
    expect(config.controllerPassword).toBe(CONTROLLER_PW);
    env['PORTAL_PROVISIONING_API_PASSWORD_FILE'] = '';
    expect(loadConfig(env, []).provisioningApiPassword).toBe('');
    rmSync(dir, { recursive: true });
  });

  it('refuses the provisioning API password in the environment itself, and a name shared with another login', () => {
    const { dir, env } = files(GOOD);
    expect(() => loadConfig({ ...env, PORTAL_PROVISIONING_API_PASSWORD: 'x' }, [])).toThrow(
      /PORTAL_PROVISIONING_API_PASSWORD is not read: use PORTAL_PROVISIONING_API_PASSWORD_FILE/
    );
    expect(() =>
      loadConfig({ ...env, PORTAL_PROVISIONING_API_LOGIN: 'portal_controller_login' }, [])
    ).toThrow(/logins must differ/);
    rmSync(dir, { recursive: true });
  });

  it('needs no documents reader password file: the delivery keeps that login its own password, so the full run asks for no typed secret', () => {
    const { dir, env } = files(GOOD);
    delete env['PORTAL_DOCUMENTS_READER_PASSWORD_FILE'];
    const config = loadConfig(env, []);
    expect(config.documentsReaderPassword).toBe('');
    expect(config.tenantPassword).toBe(TENANT_PW);
    env['PORTAL_DOCUMENTS_READER_PASSWORD_FILE'] = '';
    expect(loadConfig(env, []).documentsReaderPassword).toBe('');
    rmSync(dir, { recursive: true });
  });

  it('needs no prospect password file: the login has no user yet, so the full run asks for no typed secret', () => {
    const { dir, env } = files(GOOD);
    delete env['PORTAL_PROSPECT_PASSWORD_FILE'];
    const config = loadConfig(env, []);
    expect(config.prospectPassword).toBe('');
    expect(config.tenantPassword).toBe(TENANT_PW);
    env['PORTAL_PROSPECT_PASSWORD_FILE'] = '';
    expect(loadConfig(env, []).prospectPassword).toBe('');
    rmSync(dir, { recursive: true });
  });

  it('still refuses a prospect password file that is named but unreadable or empty', () => {
    const { dir, env } = files({ ...GOOD, PORTAL_PROSPECT_PASSWORD_FILE: '\n' });
    expect(() => loadConfig(env, [])).toThrow(/PORTAL_PROSPECT_PASSWORD_FILE: .* is empty/);
    env['PORTAL_PROSPECT_PASSWORD_FILE'] = join(dir, 'absent');
    expect(() => loadConfig(env, [])).toThrow(
      /PORTAL_PROSPECT_PASSWORD_FILE: cannot read the file at/
    );
    rmSync(dir, { recursive: true });
  });

  it('refuses an unreadable file by naming the path, not any content', () => {
    const { dir, env } = files(GOOD);
    env['PORTAL_TENANT_PASSWORD_FILE'] = join(dir, 'absent');
    expect(() => loadConfig(env, [])).toThrow(
      /PORTAL_TENANT_PASSWORD_FILE: cannot read the file at/
    );
    rmSync(dir, { recursive: true });
  });

  it('refuses an empty file', () => {
    const { dir, env } = files({ ...GOOD, PORTAL_OWNER_PASSWORD_FILE: '\n' });
    expect(() => loadConfig(env, [])).toThrow(/PORTAL_OWNER_PASSWORD_FILE: .* is empty/);
    rmSync(dir, { recursive: true });
  });

  it('refuses a file that is not a connection URL, without quoting it', () => {
    const { dir, env } = files({ ...GOOD, PORTAL_ADMIN_URL_FILE: `not-a-url ${ADMIN_PW}` });
    let message = '';
    try {
      loadConfig(env, []);
    } catch (error) {
      message = (error as Error).message;
    }
    rmSync(dir, { recursive: true });
    expect(message).toMatch(/does not hold a connection URL/);
    expect(message).not.toContain(ADMIN_PW);
  });

  it.each([
    'PORTAL_ADMIN_URL',
    'PORTAL_TENANT_PASSWORD',
    'PORTAL_OWNER_PASSWORD',
    'PORTAL_PROVISIONER_PASSWORD',
    'PORTAL_PROSPECT_PASSWORD',
    'PORTAL_MIGRATOR_PASSWORD',
    'PORTAL_MIGRATOR_URL',
  ])('refuses a secret placed in %s itself', (name) => {
    const { dir, env } = files(GOOD);
    let message = '';
    try {
      loadConfig({ ...env, [name]: 'inline-secret-value' }, []);
    } catch (error) {
      message = (error as Error).message;
    }
    rmSync(dir, { recursive: true });
    expect(message).toContain(`use ${name}_FILE`);
    expect(message).not.toContain('inline-secret-value');
  });

  it('refuses any argument, since argv is visible in the process list', () => {
    const { dir, env } = files(GOOD);
    expect(() => loadConfig(env, ['--password=hunter2'])).toThrow(/takes no arguments/);
    rmSync(dir, { recursive: true });
  });
});

describe('redact', () => {
  const config: Partial<ProvisionConfig> = {
    adminUrl: 'postgres://admin:p%40ss@host:5432/postgres',
    tenantPassword: 'tenant pw/1',
    ownerPassword: OWNER_PW,
    provisionerPassword: PROVISIONER_PW,
    prospectPassword: PROSPECT_PW,
    provisioningApiPassword: PROVISIONING_API_PW,
  };

  it('removes the URL, its password decoded and encoded, and every login password', () => {
    const text = `a ${config.adminUrl} b p%40ss c p@ss d tenant pw/1 e tenant%20pw%2F1 f ${OWNER_PW} g ${PROVISIONER_PW} h ${PROSPECT_PW} i ${PROVISIONING_API_PW} j ${encodeURIComponent(PROVISIONING_API_PW)}`;
    const out = redact(text, config);
    for (const secret of [
      'p%40ss',
      'p@ss',
      'tenant pw/1',
      'tenant%20pw%2F1',
      OWNER_PW,
      PROVISIONER_PW,
      PROSPECT_PW,
      PROVISIONING_API_PW,
      'admin:',
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('[redacted]');
  });

  it('removes a login password in every URL form, including the one URL writes itself', () => {
    const password = 'a b{c}|d^e$f&g+h,i%j#k';
    const cfg: Partial<ProvisionConfig> = {
      adminUrl: 'postgres://admin:x@host/postgres',
      tenantPassword: password,
      ownerPassword: 'owner|pw ok',
    };
    const url = new URL('postgres://login@host/portal');
    url.password = password;
    const encoded = [url.password, encodeURIComponent(password), escape(password)];
    const lower = encoded.map((e) => e.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()));
    const text = [url.toString(), ...encoded, ...lower, password, 'owner%7Cpw%20ok'].join(' ');
    const out = redact(text, cfg);
    for (const secret of [password, 'owner%7Cpw%20ok', ...encoded, ...lower]) {
      expect(out).not.toContain(secret);
    }
  });

  it('leaves text alone when there is nothing to hide', () => {
    expect(redact('plain', {})).toBe('plain');
    expect(redact('plain', { adminUrl: 'not a url' })).toBe('plain');
  });
});

describe('runProvision with no usable input', () => {
  it('exits 1 with a clear error on stderr and nothing on stdout', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runProvision({}, [], { out: (l) => out.push(l), err: (l) => err.push(l) });
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toMatch(/provision failed: PORTAL_ADMIN_URL_FILE must name a file/);
  });

  it('echoes no secret when the database cannot be reached', async () => {
    const { dir, env } = files({
      ...GOOD,
      PORTAL_ADMIN_URL_FILE: `postgres://admin:${ADMIN_PW}@127.0.0.1:1/postgres`,
    });
    const lines: string[] = [];
    const code = await runProvision(env, [], {
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
    });
    rmSync(dir, { recursive: true });
    expect(code).toBe(1);
    const all = lines.join('\n');
    expect(all).toMatch(/provision failed: /);
    for (const secret of [ADMIN_PW, TENANT_PW, OWNER_PW]) expect(all).not.toContain(secret);
  });

  it('redacts a secret that a driver error quotes', async () => {
    const { dir, env } = files(GOOD);
    const err: string[] = [];
    const code = await runProvision(
      env,
      [],
      { out: () => undefined, err: (l) => err.push(l) },
      () => {
        throw new Error(`boom ${ADMIN_PW}`);
      }
    );
    rmSync(dir, { recursive: true });
    expect(code).toBe(1);
    expect(err.join('\n')).not.toContain(ADMIN_PW);
  });
});

describe('login passwords never reach the SQL text', () => {
  const nasty = "pa$$word'; DROP ROLE x; --";

  it('sends a verifier, not the password, when it creates or rotates a login', async () => {
    const seen: string[] = [];
    const fake = { query: (text: string) => Promise.resolve(void seen.push(text)) } as never;
    const names = principalNames(
      'a_login',
      'b_login',
      'c_login',
      'd_login',
      'e_login',
      'f_login',
      'x_login',
      'm_login'
    );
    await createPrincipal(fake, names, 'tenantLogin', nasty);
    await rotatePassword(fake, 'b_login', nasty);
    expect(seen.length).toBe(2);
    for (const text of seen) {
      expect(text).not.toContain(nasty);
      expect(text).not.toContain('pa$$word');
      expect(text).toContain("PASSWORD 'SCRAM-SHA-256$4096:");
    }
    expect(seen[0]).toMatch(/^CREATE ROLE "a_login" LOGIN NOINHERIT NOSUPERUSER .* NOBYPASSRLS /);
  });

  it('creates a role with no password, the owner role alone with BYPASSRLS, the provisioner and the prospect without', async () => {
    const seen: string[] = [];
    const fake = { query: (text: string) => Promise.resolve(void seen.push(text)) } as never;
    const names = principalNames(
      'a_login',
      'b_login',
      'c_login',
      'd_login',
      'e_login',
      'f_login',
      'x_login',
      'm_login'
    );
    await createPrincipal(fake, names, 'tenantRole');
    await createPrincipal(fake, names, 'ownerRole');
    await createPrincipal(fake, names, 'provisionerRole');
    await createPrincipal(fake, names, 'prospectRole');
    expect(seen).toEqual([
      'CREATE ROLE "portal_tenant" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
      'CREATE ROLE "portal_owner" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS',
      'CREATE ROLE "portal_provisioner" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
      'CREATE ROLE "portal_prospect" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
    ]);
  });

  it('refuses a password the server would normalise differently', () => {
    expect(() => scramVerifier('caf\u00e9')).toThrow('printable ASCII');
    expect(() => scramVerifier('')).toThrow('printable ASCII');
  });

  it('produces a different salt each time and the documented shape', () => {
    const a = scramVerifier('x');
    expect(a).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(scramVerifier('x')).not.toBe(a);
  });
});

describe('the connection never takes a password from outside its files', () => {
  it('gives the driver an explicit password function when the URL has none', async () => {
    const pool = poolFor('postgres://someone@127.0.0.1:1/db');
    const option = (pool as unknown as { options: { password: unknown } }).options.password;
    await pool.end();
    expect(typeof option).toBe('function');
    expect(await (option as () => Promise<string>)()).toBe('');
  });

  it('decodes the password the URL carries', async () => {
    const pool = poolFor(`postgres://someone:p%40ss@127.0.0.1:1/db`);
    const option = (pool as unknown as { options: { password: unknown } }).options.password;
    await pool.end();
    expect(typeof option === 'function' ? await (option as () => Promise<string>)() : option).toBe(
      'p@ss'
    );
  });

  it('keeps its password function when PGPASSWORD and a decoy .pgpass are present', async () => {
    const home = mkdtempSync(join(tmpdir(), 'portal-pgpass-'));
    const decoy = join(home, '.pgpass');
    writeFileSync(decoy, '*:*:*:*:decoy-pgpass-password\n', { mode: 0o600 });
    const saved = { ...process.env };
    process.env['PGPASSWORD'] = 'wrong-env-password';
    process.env['PGPASSFILE'] = decoy;
    process.env['HOME'] = home;
    try {
      const pool = poolFor('postgres://someone@127.0.0.1:1/db');
      const client = new pg.Client(pool.options);
      await pool.end();
      expect(typeof client.password).toBe('function');
      expect(await (client.password as unknown as () => Promise<string>)()).toBe('');
    } finally {
      process.env = saved;
      rmSync(home, { recursive: true });
    }
  });

  it('takes host, user, database and port from the URL alone', () => {
    const saved = { ...process.env };
    process.env['PGHOST'] = 'env-host';
    process.env['PGUSER'] = 'env-user';
    process.env['PGDATABASE'] = 'env-db';
    process.env['PGPORT'] = '9';
    try {
      const pool = poolFor('postgres://u%40x:p@127.0.0.1/some%20db');
      const options = (pool as unknown as { options: Record<string, unknown> }).options;
      void pool.end();
      expect([options['host'], options['user'], options['database'], options['port']]).toEqual([
        '127.0.0.1',
        'u@x',
        'some db',
        5432,
      ]);
    } finally {
      process.env = saved;
    }
  });

  it('refuses an sslmode it does not understand and turns TLS on for the others', async () => {
    expect(() => poolFor('postgres://u@127.0.0.1/db?sslmode=allow')).toThrow('not supported');
    const tls = poolFor('postgres://u@127.0.0.1/db?sslmode=verify-full');
    const plain = poolFor('postgres://u@127.0.0.1/db');
    const ssl = (p: pg.Pool): unknown =>
      (p as unknown as { options: { ssl: unknown } }).options.ssl;
    expect([ssl(tls), ssl(plain)]).toEqual([true, false]);
    await Promise.all([tls.end(), plain.end()]);
  });

  it('refuses a URL that leaves the host or user to the environment', () => {
    expect(() => poolFor('postgres://127.0.0.1:1/db')).toThrow('must name its host and user');
    expect(() => poolFor('postgres://:pw@127.0.0.1/db')).toThrow('must name its host and user');
  });
});

describe('sqlState', () => {
  it('reads the code through the ORM wrapper and ignores anything else', () => {
    expect(sqlState({ code: '42501' })).toBe('42501');
    expect(sqlState({ message: 'wrapped', cause: { code: '28000' } })).toBe('28000');
    expect(sqlState({ code: 'ECONNREFUSED' })).toBeUndefined();
    expect(sqlState('text')).toBeUndefined();
    expect(sqlState(null)).toBeUndefined();
  });
});

describe('loadConfig names', () => {
  it.each([
    ['PORTAL_DATABASE_NAME', 'a"b'],
    ['PORTAL_TENANT_LOGIN', 'Upper'],
    ['PORTAL_OWNER_LOGIN', 'x; drop'],
    ['PORTAL_PROVISIONER_LOGIN', 'Mixed'],
    ['PORTAL_PROSPECT_LOGIN', 'Mixed'],
    ['PORTAL_MIGRATOR_LOGIN', 'Mixed'],
  ])('refuses %s=%s before anything touches a server', (name, value) => {
    const { dir, env } = files(GOOD);
    expect(() => loadConfig({ ...env, [name]: value }, [])).toThrow(
      `${name} must be a plain lower-case identifier`
    );
    rmSync(dir, { recursive: true });
  });

  it.each([
    ['PORTAL_TENANT_LOGIN', 'PORTAL_OWNER_LOGIN'],
    ['PORTAL_OWNER_LOGIN', 'PORTAL_PROVISIONER_LOGIN'],
    ['PORTAL_TENANT_LOGIN', 'PORTAL_PROVISIONER_LOGIN'],
    ['PORTAL_TENANT_LOGIN', 'PORTAL_MIGRATOR_LOGIN'],
    ['PORTAL_OWNER_LOGIN', 'PORTAL_MIGRATOR_LOGIN'],
    ['PORTAL_PROVISIONER_LOGIN', 'PORTAL_MIGRATOR_LOGIN'],
    ['PORTAL_PROSPECT_LOGIN', 'PORTAL_TENANT_LOGIN'],
    ['PORTAL_PROSPECT_LOGIN', 'PORTAL_OWNER_LOGIN'],
    ['PORTAL_PROSPECT_LOGIN', 'PORTAL_PROVISIONER_LOGIN'],
    ['PORTAL_PROSPECT_LOGIN', 'PORTAL_MIGRATOR_LOGIN'],
  ])('refuses one login for two roles: %s and %s', (first, second) => {
    const { dir, env } = files(GOOD);
    expect(() => loadConfig({ ...env, [first]: 'same', [second]: 'same' }, [])).toThrow(
      'must differ'
    );
    rmSync(dir, { recursive: true });
  });

  it('refuses a password the verifier cannot carry', () => {
    const { dir, env } = files({ ...GOOD, PORTAL_TENANT_PASSWORD_FILE: 'caf\u00e9' });
    expect(() => loadConfig(env, [])).toThrow('printable ASCII');
    rmSync(dir, { recursive: true });
  });
});

describe('the statements the command writes', () => {
  const names = principalNames(
    't_login',
    'o_login',
    'v_login',
    'q_login',
    'r_login',
    'd_login',
    'x_login',
    'm_login'
  );

  it('revokes PUBLIC from a new database and grants CONNECT to the seven role logins', () => {
    const database = manifest(17, 'portal').find((o) => o.kind === 'database')!;
    expect(grantStatements(database, names, 17)).toEqual([
      'REVOKE ALL ON DATABASE "portal" FROM PUBLIC',
      'GRANT CONNECT ON DATABASE "portal" TO "t_login"',
      'GRANT CONNECT ON DATABASE "portal" TO "o_login"',
      'GRANT CONNECT ON DATABASE "portal" TO "v_login"',
      'GRANT CONNECT ON DATABASE "portal" TO "q_login"',
      'GRANT CONNECT ON DATABASE "portal" TO "r_login"',
      'GRANT CONNECT ON DATABASE "portal" TO "d_login"',
      'GRANT CONNECT ON DATABASE "portal" TO "x_login"',
    ]);
  });

  it('the catch-up gives a new principal exactly the manifest grants, as plain GRANTs', () => {
    const fn = manifest(14, 'portal').find((o) => o.identity === 'public.bound_address()')!;
    const applied = [fn.since];
    expect(
      catchUpGrantStatements(fn, applied, new Set<Principal>(['prospectRole']), names)
    ).toEqual(['GRANT EXECUTE ON FUNCTION public.bound_address() TO "portal_prospect"']);
    expect(catchUpGrantStatements(fn, applied, new Set<Principal>(['tenantRole']), names)).toEqual(
      []
    );
  });

  it('the catch-up grants nothing on a function a later migration dropped', () => {
    const fn = manifest(14, 'portal').find((o) => o.identity === 'portal.expire_signups()')!;
    const owner = new Set<Principal>(['ownerRole']);
    expect(catchUpGrantStatements(fn, [fn.since], owner, names)).toEqual([
      'GRANT EXECUTE ON FUNCTION portal.expire_signups() TO "portal_owner"',
    ]);
    expect(catchUpGrantStatements(fn, [fn.since, fn.until!], owner, names)).toEqual([]);
  });

  it('the catch-up never emits ALL, WITH GRANT OPTION or PUBLIC, for any object or tag', () => {
    const everyTag = [...new Set(manifest(14, 'portal').map((o) => o.since))];
    const everyone = new Set(Object.keys(names) as Principal[]);
    for (const object of manifest(14, 'portal')) {
      for (const statement of catchUpGrantStatements(object, everyTag, everyone, names)) {
        expect(statement).toMatch(/^GRANT /);
        expect(statement).not.toMatch(/\bALL\b|WITH GRANT OPTION|PUBLIC/);
      }
    }
  });

  it('revokes CREATE on schema public before PostgreSQL 15 only', () => {
    const before = manifest(14, 'portal').find((o) => o.identity === 'public')!;
    const after = manifest(17, 'portal').find((o) => o.identity === 'public')!;
    expect(grantStatements(before, names, 14)).toEqual([
      'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
      'GRANT USAGE ON SCHEMA public TO "portal_tenant"',
    ]);
    expect(grantStatements(after, names, 17)).toEqual([
      'GRANT USAGE ON SCHEMA public TO "portal_tenant"',
    ]);
  });

  it("revokes PUBLIC's EXECUTE from a new function", () => {
    const fn = manifest(14, 'portal').find((o) => o.identity === 'public.bound_tenant()')!;
    expect(grantStatements(fn, names, 14)).toEqual([
      'REVOKE ALL ON FUNCTION public.bound_tenant() FROM PUBLIC',
      'GRANT EXECUTE ON FUNCTION public.bound_tenant() TO "portal_tenant"',
    ]);
  });

  it('gives the bound-address function to the front door role alone', () => {
    const fn = manifest(14, 'portal').find((o) => o.identity === 'public.bound_address()')!;
    expect(grantStatements(fn, names, 14)).toEqual([
      'REVOKE ALL ON FUNCTION public.bound_address() FROM PUBLIC',
      'GRANT EXECUTE ON FUNCTION public.bound_address() TO "portal_prospect"',
    ]);
  });

  it("grants what a later migration added only for that migration, and never at the object's own", () => {
    const table = manifest(14, 'portal').find((o) => o.identity === 'portal.demo_request')!;
    const status = '0012_demo_request_status_read';
    expect(addedGrantStatements(table, status, names)).toEqual([
      'GRANT SELECT ("demo_id", "publication_name", "submitted_at") ON TABLE portal.demo_request TO "portal_prospect"',
    ]);
    expect(addedGrantStatements(table, '0010_demo_request', names)).toEqual([]);
    expect(grantStatements(table, names, 14)).not.toContain(
      'GRANT SELECT ("demo_id", "publication_name", "submitted_at") ON TABLE portal.demo_request TO "portal_prospect"'
    );
    // The front door is never given the whole table: only the status columns.
    expect(addedGrantStatements(table, status, names).join('\n')).not.toContain(
      'GRANT SELECT ON TABLE portal.demo_request TO "portal_prospect"'
    );
    const plain = manifest(14, 'portal').find((o) => o.identity === 'portal.tenant_register')!;
    expect(addedGrantStatements(plain, status, names)).toEqual([]);
    // PUBLIC is never granted by name.
    const withPublic = {
      ...table,
      added: [{ since: status, grants: [{ grantee: 'PUBLIC' as const, privileges: ['SELECT'] }] }],
    };
    expect(addedGrantStatements(withPublic, status, names)).toEqual([]);
  });

  it('renders a column grant as column-level privileges, in the same statement shape', () => {
    const table = {
      ...manifest(14, 'portal').find((o) => o.identity === 'portal.tenant_register')!,
      grants: [
        { grantee: 'ownerRole' as const, privileges: ['SELECT'] },
        { grantee: 'ownerRole' as const, privileges: ['INSERT', 'UPDATE'], columns: ['a', 'b_c'] },
      ],
      added: [
        {
          since: 'later',
          grants: [{ grantee: 'tenantRole' as const, privileges: ['SELECT'], columns: ['a'] }],
        },
      ],
    };
    expect(grantStatements(table, names, 14)).toEqual([
      'GRANT SELECT ON TABLE portal.tenant_register TO "portal_owner"',
      'GRANT INSERT ("a", "b_c"), UPDATE ("a", "b_c") ON TABLE portal.tenant_register TO "portal_owner"',
    ]);
    expect(addedGrantStatements(table, 'later', names)).toEqual([
      'GRANT SELECT ("a") ON TABLE portal.tenant_register TO "portal_tenant"',
    ]);
  });

  it('refuses a column grant on anything but a table, with no column, or of a privilege no column holds', () => {
    const table = manifest(14, 'portal').find((o) => o.identity === 'portal.tenant_register')!;
    const withGrant = (grant: { privileges: string[]; columns: string[] }): typeof table => ({
      ...table,
      grants: [{ grantee: 'ownerRole', ...grant }],
    });
    expect(() =>
      grantStatements(
        { ...withGrant({ privileges: ['USAGE'], columns: ['a'] }), kind: 'schema' },
        names,
        14
      )
    ).toThrow("a column grant is a table's alone");
    expect(() =>
      grantStatements(withGrant({ privileges: ['INSERT'], columns: [] }), names, 14)
    ).toThrow('names no column');
    expect(() =>
      grantStatements(withGrant({ privileges: ['DELETE'], columns: ['a'] }), names, 14)
    ).toThrow('not a column privilege: DELETE');
    expect(() =>
      grantStatements(withGrant({ privileges: ['INSERT'], columns: ['a"; DROP'] }), names, 14)
    ).toThrow('not a plain identifier');
  });

  it('gives the provisioner INSERT by column, leaving out each stamp the database sets', () => {
    const all = manifest(14, 'portal').flatMap((o) => grantStatements(o, names, 14));
    const provisioner = all.filter((s) => s.endsWith('TO "portal_provisioner"'));
    expect(provisioner).toEqual([
      'GRANT USAGE ON SCHEMA portal TO "portal_provisioner"',
      'GRANT SELECT ("fact_id", "kind", "request_id", "hostname", "recorded_at") ON TABLE portal.controller_fact TO "portal_provisioner"',
      'GRANT SELECT ("hold_id", "demo_id", "kind") ON TABLE portal.demo_upgrade_hold TO "portal_provisioner"',
      'GRANT SELECT ("request_id", "demo_id") ON TABLE portal.move_approval TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_state_event TO "portal_provisioner"',
      'GRANT INSERT ("demo_id", "sequence", "previous_sequence", "from_state", "to_state", "lease_issued_at", "lease_ends_at", "extension_days") ON TABLE portal.demo_state_event TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.hostname_register TO "portal_provisioner"',
      'GRANT INSERT ("demo_id", "label") ON TABLE portal.hostname_register TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.hostname_retirement TO "portal_provisioner"',
      'GRANT INSERT ("label") ON TABLE portal.hostname_retirement TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_slot_binding TO "portal_provisioner"',
      'GRANT INSERT ("demo_id", "slot") ON TABLE portal.demo_slot_binding TO "portal_provisioner"',
      'GRANT DELETE ON TABLE portal.demo_slot_binding TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_request TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_extension_request TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_end_request TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_stop_request TO "portal_provisioner"',
      'GRANT SELECT ON TABLE portal.demo_open_term TO "portal_provisioner"',
      'GRANT SELECT, INSERT, DELETE ON TABLE portal.demo_reminder TO "portal_provisioner"',
      'GRANT SELECT, INSERT, DELETE ON TABLE portal.demo_ended_mail TO "portal_provisioner"',
    ]);
    for (const stamp of ['recorded_at', 'allocated_at', 'retired_at']) {
      // No INSERT names a stamp; the worker's SELECT of the marks' time is a read.
      expect(all.filter((s) => s.startsWith('GRANT INSERT') && s.includes(`"${stamp}"`))).toEqual(
        []
      );
    }
  });

  it('expects an added grant and row security only once the migration that makes them is applied', () => {
    const table = manifest(14, 'portal').find((o) => o.identity === 'portal.demo_request')!;
    const status = '0012_demo_request_status_read';
    const held = grantsAt(table, ['0010_demo_request']);
    const done = grantsAt(table, ['0010_demo_request', status]);
    expect(held.find((g) => g.grantee === 'prospectRole')!.privileges).toEqual(['INSERT']);
    expect(done.filter((g) => g.grantee === 'prospectRole').flatMap((g) => g.privileges)).toEqual([
      'INSERT',
      'SELECT',
    ]);
    const want = ROW_SECURITY['portal.demo_request']!;
    expect(rowSecurityEnabled(want, ['0010_demo_request'])).toBe(false);
    expect(rowSecurityEnabled(want, ['0010_demo_request', status])).toBe(true);
    expect(rowSecurityEnabled({ enabled: false, forced: false }, [status])).toBe(false);
    expect(rowSecurityEnabled({ enabled: true, forced: false }, [])).toBe(true);
  });

  it('grants DELETE only on the two custom-domain tables and the slot binding, and no UPDATE on the register', () => {
    const all = manifest(14, 'portal').flatMap((o) => grantStatements(o, names, 14));
    // A tenant disconnects a domain by deleting its own rows; the provisioner
    // deletes a slot binding only once its demo is PURGED (the reaper). Nothing else is deleted.
    expect(all.filter((s) => s.includes('DELETE'))).toEqual([
      'GRANT DELETE, INSERT, SELECT ON TABLE portal.custom_domain_request TO "portal_tenant"',
      'GRANT DELETE, INSERT, SELECT ON TABLE portal.connected_domain TO "portal_tenant"',
      'GRANT DELETE ON TABLE portal.demo_slot_binding TO "portal_provisioner"',
      'GRANT SELECT, INSERT, DELETE ON TABLE portal.demo_reminder TO "portal_provisioner"',
      'GRANT SELECT, INSERT, DELETE ON TABLE portal.demo_ended_mail TO "portal_provisioner"',
    ]);
    expect(all.filter((s) => s.includes('UPDATE'))).toEqual([
      'GRANT INSERT, SELECT, UPDATE ON TABLE portal.health_reading TO "portal_owner"',
      'GRANT UPDATE ("state") ON TABLE portal.move_approval TO "portal_owner"',
      'GRANT INSERT, SELECT, UPDATE ON TABLE portal.support_access_reading TO "portal_owner"',
      'GRANT SELECT, UPDATE ON TABLE portal.support_access_request TO "portal_owner"',
      'GRANT INSERT, SELECT, UPDATE ON TABLE portal.tenant_billing TO "portal_owner"',
      'GRANT SELECT, UPDATE ON TABLE portal.tenant_erasure_request TO "portal_owner"',
      'GRANT INSERT, SELECT, UPDATE ON TABLE portal.moderation_setting TO "portal_tenant"',
    ]);
  });

  it('leaves out a grantee the caller excludes, and refuses an identity that is not plain', () => {
    const table = manifest(14, 'portal').find((o) => o.identity === 'portal.tenant_register')!;
    expect(grantStatements(table, names, 14, (p) => p !== 'tenantRole')).toEqual([
      'GRANT INSERT, SELECT ON TABLE portal.tenant_register TO "portal_owner"',
    ]);
    const texts = (count: number): string =>
      `portal.x(${Array<string>(count).fill('pg_catalog.text').join(',')})`;
    for (const identity of [
      'portal.x; DROP',
      texts(3),
      texts(7),
      'portal.x(pg_catalog.int4)',
      'portal.x(pg_catalog.text[])',
      'portal.x(pg_catalog.uuid[][])',
      'portal.x(pg_catalog.uuid[1])',
      'portal.x[]',
    ]) {
      expect(() => grantStatements({ ...table, identity }, names, 14)).toThrow(
        'not a plain manifest identity'
      );
    }
    for (const identity of [
      'portal.x()',
      texts(1),
      texts(2),
      texts(4),
      texts(6),
      'portal.x(pg_catalog.uuid)',
      'portal.x(pg_catalog.uuid[])',
    ]) {
      expect(() => grantStatements({ ...table, identity }, names, 14)).not.toThrow();
    }
    expect(() => ident('Upper')).toThrow('not a plain identifier');
  });

  it('a refusal names how many differences it found and that nothing changed', () => {
    const error = new ProvisionRefused(['extra M06: a', 'missing M04: b']);
    expect(error.message).toBe('refused: 2 difference(s) from the manifest; nothing was changed');
    expect(error.lines).toEqual(['extra M06: a', 'missing M04: b']);
  });
});

describe('loadConfig for --migrate-only', () => {
  const MIGRATOR_URL = `postgres://portal_migrator_login:${MIGRATOR_PW}@db.invalid:5432/portal`;
  const MIGRATE = { PORTAL_MIGRATOR_URL_FILE: `${MIGRATOR_URL}\n` };

  it('reads the migrator URL alone: no administrator file and no password file', () => {
    const { dir, env } = files(MIGRATE);
    const config = loadConfig(env, [], undefined, true);
    rmSync(dir, { recursive: true });
    expect(config.migratorUrl).toBe(MIGRATOR_URL);
    expect(config.migratorPassword).toBe(MIGRATOR_PW);
    expect(config.migratorLogin).toBe('portal_migrator_login');
    expect(config.adminUrl).toBe('');
    expect([
      config.tenantPassword,
      config.ownerPassword,
      config.provisionerPassword,
      config.prospectPassword,
    ]).toEqual(['', '', '', '']);
  });

  it('never opens a file but the migrator URL', () => {
    const opened: string[] = [];
    const read = (path: string): string => {
      opened.push(path);
      if (path !== 'migrator-url') throw new Error(`read a file it should not: ${path}`);
      return MIGRATOR_URL;
    };
    const config = loadConfig(
      {
        PORTAL_MIGRATOR_URL_FILE: 'migrator-url',
        PORTAL_ADMIN_URL_FILE: 'admin',
        PORTAL_TENANT_PASSWORD_FILE: 'tenant',
      },
      [],
      read,
      true
    );
    expect(opened).toEqual(['migrator-url']);
    expect(config.adminUrl).toBe('');
  });

  it('fails closed, saying so, when only the administrator file is given', () => {
    const { dir, env } = files({ PORTAL_ADMIN_URL_FILE: GOOD.PORTAL_ADMIN_URL_FILE });
    expect(() => loadConfig(env, [], undefined, true)).toThrow(
      /PORTAL_MIGRATOR_URL_FILE must name a file.*does not read PORTAL_ADMIN_URL_FILE/
    );
    rmSync(dir, { recursive: true });
  });

  it('refuses a URL that is not the migrator login, or carries no password', () => {
    const other = files({
      PORTAL_MIGRATOR_URL_FILE: `postgres://postgres:${ADMIN_PW}@db.invalid/portal`,
    });
    let message = '';
    try {
      loadConfig(other.env, [], undefined, true);
    } catch (error) {
      message = (error as Error).message;
    }
    rmSync(other.dir, { recursive: true });
    expect(message).toMatch(/must name the migrator login portal_migrator_login/);
    expect(message).not.toContain(ADMIN_PW);
    const bare = files({
      PORTAL_MIGRATOR_URL_FILE: 'postgres://portal_migrator_login@db.invalid/p',
    });
    expect(() => loadConfig(bare.env, [], undefined, true)).toThrow(/carries no password/);
    rmSync(bare.dir, { recursive: true });
    const junk = files({ PORTAL_MIGRATOR_URL_FILE: `nope ${MIGRATOR_PW}` });
    expect(() => loadConfig(junk.env, [], undefined, true)).toThrow(
      /does not hold a connection URL/
    );
    rmSync(junk.dir, { recursive: true });
  });

  it('removes the migrator password and URL from any message', () => {
    const config: Partial<ProvisionConfig> = {
      migratorUrl: 'postgres://m:p%40ss@host/portal',
      migratorPassword: 'p@ss',
    };
    const out = redact('x p@ss y p%40ss z postgres://m:p%40ss@host/portal', config);
    expect(out).not.toContain('p@ss');
    expect(out).not.toContain('p%40ss');
  });
});

describe('the migrator login', () => {
  it('is created with the login attributes and no role to inherit', async () => {
    const seen: string[] = [];
    const fake = { query: (text: string) => Promise.resolve(void seen.push(text)) } as never;
    const names = principalNames(
      'a_login',
      'b_login',
      'c_login',
      'd_login',
      'e_login',
      'f_login',
      'x_login',
      'm_login'
    );
    await createPrincipal(fake, names, 'migratorLogin', MIGRATOR_PW);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(
      /^CREATE ROLE "m_login" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'SCRAM-SHA-256\$4096:/
    );
    expect(seen[0]).not.toContain(MIGRATOR_PW);
  });

  it('is granted no role and no CONNECT: the database is its own', () => {
    const names = principalNames(
      't_login',
      'o_login',
      'v_login',
      'q_login',
      'r_login',
      'd_login',
      'x_login',
      'm_login'
    );
    const all = manifest(14, 'portal').flatMap((o) => grantStatements(o, names, 14));
    expect(all.filter((s) => s.includes('"m_login"'))).toEqual([]);
  });
});
