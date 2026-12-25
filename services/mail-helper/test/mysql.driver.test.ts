import { describe, expect, it } from 'vitest';
import { MysqlSendDb, SETTINGS_SQL, connectMysql } from '../src/store.js';
import { closedPort } from './harness.js';

// Runs only where the real driver is installed: CI sets MAIL_HELPER_REAL_DRIVER=1 for this package.
// Locally the suite is skipped. In CI it FAILS if mysql2 is missing from the lockfile install.
describe.runIf(process.env.MAIL_HELPER_REAL_DRIVER === '1')(
  'the real mysql2 driver (CI only)',
  () => {
    it('loads the pinned driver module', async () => {
      const specifier = 'mysql2/promise';
      const mysql = (await import(specifier)) as { createConnection: unknown };
      expect(typeof mysql.createConnection).toBe('function');
    });

    it('refuses a closed port with a class name and none of the driver text', async () => {
      const port = await closedPort();
      const db = new MysqlSendDb(
        {
          host: '127.0.0.1',
          port,
          user: 'ghost_site',
          password: 'PASSWORD-TEST-ONLY',
          database: 'ghost_site',
          connectTimeout: 2000,
        },
        connectMysql
      );
      const err = (await db.query(SETTINGS_SQL, []).catch((e: unknown) => e)) as {
        errorClass?: string;
        message?: string;
      };
      expect(err.errorClass).toBe('database_connect_failed');
      expect(String(err.message)).not.toContain('127.0.0.1');
      await db.close();
    });
  }
);
