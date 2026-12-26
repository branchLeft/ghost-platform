import { describe, expect, it } from 'vitest';
import { checkBackupBeforeMove, type BackupCheckPort } from '../../src/backupBeforeMove.js';

const NOW = new Date('2026-12-26T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const port = (latest: Date | undefined | 'throw'): BackupCheckPort => ({
  latestBackupAt: async () => {
    if (latest === 'throw') throw new Error('adapter down');
    return latest;
  },
});
const gate = (p: BackupCheckPort | undefined, maxAgeMs = 24 * HOUR) =>
  checkBackupBeforeMove({ siteId: 'site-a', now: NOW, maxAgeMs, port: p });

describe('checkBackupBeforeMove', () => {
  it('refuses when no backup check adapter is configured', async () => {
    expect(await gate(undefined)).toEqual({ allowed: false, reason: 'no-backup-check-configured' });
  });

  it('allows a move when a backup is newer than the stated age', async () => {
    const latest = new Date(NOW.getTime() - HOUR);
    expect(await gate(port(latest))).toEqual({ allowed: true, latestBackupAt: latest });
  });

  it('allows a backup exactly at the age limit', async () => {
    const latest = new Date(NOW.getTime() - 24 * HOUR);
    expect((await gate(port(latest))).allowed).toBe(true);
  });

  it('refuses a backup older than the stated age', async () => {
    const r = await gate(port(new Date(NOW.getTime() - 25 * HOUR)));
    expect(r).toEqual({ allowed: false, reason: 'backup-too-old' });
  });

  it('refuses when the site has no backup on record', async () => {
    expect(await gate(port(undefined))).toEqual({ allowed: false, reason: 'no-backup-on-record' });
  });

  it('refuses a backup stamped after now', async () => {
    const r = await gate(port(new Date(NOW.getTime() + 1000)));
    expect(r).toEqual({ allowed: false, reason: 'backup-in-future' });
  });

  it('refuses when the port throws', async () => {
    expect(await gate(port('throw'))).toEqual({ allowed: false, reason: 'backup-check-failed' });
  });

  it('refuses an invalid date from the port', async () => {
    const r = await gate(port(new Date('not a date')));
    expect(r).toEqual({ allowed: false, reason: 'backup-check-failed' });
  });

  it('refuses a missing, zero or non-finite age limit', async () => {
    const latest = new Date(NOW.getTime() - HOUR);
    for (const maxAgeMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await gate(port(latest), maxAgeMs)).toEqual({
        allowed: false,
        reason: 'invalid-max-age',
      });
    }
  });

  it('asks the port about the named site', async () => {
    const seen: string[] = [];
    await checkBackupBeforeMove({
      siteId: 'site-b',
      now: NOW,
      maxAgeMs: HOUR,
      port: {
        latestBackupAt: async (id) => {
          seen.push(id);
          return undefined;
        },
      },
    });
    expect(seen).toEqual(['site-b']);
  });
});
