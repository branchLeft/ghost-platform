import { describe, expect, it } from 'vitest';
import {
  DatabaseUnavailable,
  STAFF_SQL,
  SETTINGS_SQL,
  isStaffAddress,
  readMailSettings,
} from '../src/store.js';
import { FakeDb } from './harness.js';

describe('readMailSettings', () => {
  it('reads the three Mailgun settings, and null for any that is absent or empty', async () => {
    const db = new FakeDb({
      settings: { mailgun_api_key: 'key-TEST-ONLY', mailgun_domain: 'mg.example.test' },
    });
    expect(await readMailSettings(db)).toEqual({
      apiKey: 'key-TEST-ONLY',
      domain: 'mg.example.test',
      baseUrl: null,
    });
    expect(db.seen).toContain(SETTINGS_SQL);
  });

  it('treats an empty value as absent', async () => {
    const db = new FakeDb({ settings: { mailgun_api_key: '' } });
    expect((await readMailSettings(db)).apiKey).toBeNull();
  });

  it('raises DatabaseUnavailable when the database cannot be read', async () => {
    const db = new FakeDb({ settings: {}, down: true });
    await expect(readMailSettings(db)).rejects.toBeInstanceOf(DatabaseUnavailable);
  });
});

describe('isStaffAddress', () => {
  it('matches a users row in lower case, and any users row counts as staff', async () => {
    const db = new FakeDb({ users: ['staff.one@site-owner.test'] });
    expect(await isStaffAddress(db, 'staff.one@site-owner.test')).toBe(true);
    expect(await isStaffAddress(db, 'reader@example.test')).toBe(false);
    expect(db.seen).toContain(STAFF_SQL);
  });

  it('sees a row changed between two sends, because it reads on every call', async () => {
    const db = new FakeDb({ users: [] });
    expect(await isStaffAddress(db, 'new.staff@site-owner.test')).toBe(false);
    db.users.push('new.staff@site-owner.test');
    expect(await isStaffAddress(db, 'new.staff@site-owner.test')).toBe(true);
  });

  it('raises DatabaseUnavailable when the database cannot be read', async () => {
    const db = new FakeDb({ users: [], down: true });
    await expect(isStaffAddress(db, 'a@site.test')).rejects.toBeInstanceOf(DatabaseUnavailable);
  });
});
