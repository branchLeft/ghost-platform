import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFixture, type Fixture } from './helpers.js';
import { functionText, withFunctionChanged } from './sqlSabotage.js';

// The helper every function sabotage uses. What it must never do is leave the database with
// another function than the one it found, whatever migration that one came from.

const EXPIRY = 'portal.expire_signups(uuid[])';

let fx: Fixture;
beforeAll(async () => {
  fx = await createFixture();
}, 60000);
afterAll(async () => {
  await fx.close();
});

describe('a changed function is put back as it was', () => {
  it('runs the change, then holds the text the server had before', async () => {
    const before = await functionText(fx.admin, EXPIRY);
    const during = await withFunctionChanged(
      fx.admin,
      EXPIRY,
      [['IF p_approved IS NULL OR EXISTS', 'IF false OR EXISTS', 1]],
      () => functionText(fx.admin, EXPIRY)
    );
    expect(during).not.toBe(before);
    expect(await functionText(fx.admin, EXPIRY)).toBe(before);
  });

  it('puts it back when the scenario fails', async () => {
    const before = await functionText(fx.admin, EXPIRY);
    await expect(
      withFunctionChanged(
        fx.admin,
        EXPIRY,
        [['IF p_approved IS NULL OR EXISTS', 'IF false OR EXISTS', 1]],
        () => Promise.reject(new Error('the scenario failed'))
      )
    ).rejects.toThrow('the scenario failed');
    expect(await functionText(fx.admin, EXPIRY)).toBe(before);
  });

  it('keeps a rule that a later migration added', async () => {
    const committed = await functionText(fx.admin, EXPIRY);
    const later = committed.replace(/\nBEGIN\n/, '\nBEGIN\n  -- a rule a later migration added\n');
    expect(later).not.toBe(committed);
    await fx.admin.query(later);
    try {
      await withFunctionChanged(
        fx.admin,
        EXPIRY,
        [['IF p_approved IS NULL OR EXISTS', 'IF false OR EXISTS', 1]],
        () => Promise.resolve()
      );
      expect(await functionText(fx.admin, EXPIRY)).toContain('a rule a later migration added');
    } finally {
      await fx.admin.query(committed);
    }
  });

  it('refuses a change that matches nothing, and a function that is not there', async () => {
    const nothing = (): Promise<void> => Promise.resolve();
    await expect(
      withFunctionChanged(fx.admin, EXPIRY, [['no such text', '', 1]], nothing)
    ).rejects.toThrow('must occur exactly 1 time(s)');
    await expect(
      withFunctionChanged(fx.admin, 'portal.no_such_function()', [], nothing)
    ).rejects.toThrow('the database holds no function portal.no_such_function()');
  });
});
