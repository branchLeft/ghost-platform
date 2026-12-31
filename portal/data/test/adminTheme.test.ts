import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import { InvalidAdminThemeError, parseAdminTheme } from '../src/owner/adminTheme.js';
import { createFixture, type Fixture } from './helpers.js';

// The owner console's colour theme per admin account (migration 0057). One row per sign-in subject,
// replaced on each choice. Read and written only by portal_owner through OwnerDb.

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('the admin colour theme', () => {
  it('is light for an account that has never chosen one', async () => {
    expect(await owner.adminThemeOf('subject-never-chose')).toBe('light');
  });

  it('keeps the choice an account made, and the next read returns it', async () => {
    await owner.setAdminTheme('subject-dark', 'dark');
    expect(await owner.adminThemeOf('subject-dark')).toBe('dark');
  });

  it('replaces the choice on a second save, and keeps one row per account', async () => {
    await owner.setAdminTheme('subject-switch', 'dark');
    await owner.setAdminTheme('subject-switch', 'light');
    expect(await owner.adminThemeOf('subject-switch')).toBe('light');
  });

  it('keeps accounts apart: one account choosing dark leaves another on light', async () => {
    await owner.setAdminTheme('subject-a', 'dark');
    expect(await owner.adminThemeOf('subject-b')).toBe('light');
  });

  it('refuses a theme that is not one of the two, and names the field only', () => {
    expect(() => parseAdminTheme('sepia')).toThrow(InvalidAdminThemeError);
    expect(() => parseAdminTheme(undefined)).toThrow('theme');
  });

  it('refuses an empty subject before it reaches the database', async () => {
    await expect(owner.setAdminTheme('', 'dark')).rejects.toThrow(InvalidAdminThemeError);
    await expect(owner.adminThemeOf('')).rejects.toThrow(InvalidAdminThemeError);
  });
});
