import { mkdtempSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failureOf, runCli } from '../../src/siteImportMain.js';
import { SPOOL_DIR } from '../../src/siteImportSpool.js';
import { ResetRefusedError } from '../../src/siteImportReset.js';
import { SiteImportError } from '../../src/siteImportGuard.js';
import { newMarker } from '../../src/siteImportMarker.js';
import { fakeConnection, type Script } from '../helpers/fakeBuilder.js';

/** A site that is set up and unused: the owner has never signed in. */
const UNUSED: Script = {
  members: [{ n: 3 }],
  posts: [{ n: 2 }],
  'users as u': [{ seen: null }],
};

async function captured(
  argv: string[],
  script: Script = UNUSED
): Promise<{ out: string[]; calls: string[] }> {
  const { knex, calls } = fakeConnection(script);
  const out: string[] = [];
  await runCli(
    argv,
    () => knex,
    (text) => out.push(text)
  );
  return { out, calls };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('runCli --site-state', () => {
  it('writes the counts and the newest change as one line', async () => {
    const { out, calls } = await captured(['--site-state']);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0] ?? '')).toEqual({
      counts: { posts: 2, pages: 2, members: 3 },
      newest: null,
      hashes: {},
    });
    expect(calls).toContain('destroy');
  });
});

describe('runCli --site-private', () => {
  it('writes private while the owner has never signed in', async () => {
    expect((await captured(['--site-private'])).out).toEqual(['private\n']);
  });

  it('writes public once the owner has signed in', async () => {
    const script = { ...UNUSED, 'users as u': [{ seen: '2026-12-20 10:00:00' }] };
    expect((await captured(['--site-private'], script)).out).toEqual(['public\n']);
  });
});

describe('runCli --reset', () => {
  it('refuses by name when the site has no earlier import', async () => {
    // The default marker path does not exist on this machine, so there is no earlier import.
    const error = await rejection(
      runCli(['--reset', '--promotion', 'p1'], () => fakeConnection(UNUSED).knex)
    );
    expect(error).toBeInstanceOf(ResetRefusedError);
    expect((error as ResetRefusedError).reason).toBe('no-earlier-import');
  });

  it('empties an unused earlier import, and then reads the site back for freshness', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-import-reset-'));
    const marker = join(dir, 'site-import.marker');
    const baseline = { posts: [], tags: [], newsletters: [], labels: [], files: [] };
    writeFileSync(
      marker,
      JSON.stringify({
        ...newMarker({ promotion: 'p1' }, baseline),
        passed: { posts: 2, pages: 2, members: 3 },
      })
    );
    const { knex, calls } = fakeConnection(UNUSED);
    // The site still holds what the import left, so the read-back refuses the reset as not fresh.
    const error = await rejection(
      runCli(['--reset', '--promotion', 'p1', '--marker', marker], () => knex)
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('the site did not read back as fresh');
    expect(calls).toContain('transaction');
    expect(calls).toContain('destroy');
  });
});

describe('runCli import usage and refusals', () => {
  it('names the usage for a stray word', async () => {
    const error = await rejection(runCli(['--site-state', 'stray'], () => fakeConnection().knex));
    expect((error as Error).message).toMatch(/^usage:/);
  });

  it('refuses a bundle when the site has no migration key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-import-bundle-'));
    const bundle = join(dir, 'bundle.tar');
    writeFileSync(bundle, 'not read: the site refuses first');
    const error = await rejection(
      runCli(
        [
          '--site-url',
          'https://site.example.test',
          '--marker',
          join(dir, 'site-import.marker'),
          '--bundle',
          bundle,
          '--media-base',
          'https://site.example.test/content',
          '--demo-address',
          'site.example.test',
        ],
        () => fakeConnection(UNUSED).knex
      )
    );
    expect((error as Error).message).toBe('the migration key is not in the site');
  });

  it('refuses a migration key that has no secret, before any bundle is read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-import-secret-'));
    const bundle = join(dir, 'bundle.tar');
    writeFileSync(bundle, 'not read: the site refuses first');
    const script: Script = { ...UNUSED, 'api_keys as k': [{ id: 'key-1', secret: null }] };
    const error = await rejection(
      runCli(
        [
          '--site-url',
          'https://site.example.test',
          '--marker',
          join(dir, 'site-import.marker'),
          '--bundle',
          bundle,
          '--media-base',
          'https://site.example.test/content',
          '--demo-address',
          'site.example.test',
        ],
        () => fakeConnection(script).knex
      )
    );
    expect((error as Error).message).toBe('the migration key is not in the site');
  });

  it('streams a bundle that is not a file through the spool, and removes the copy when refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-import-stream-'));
    const error = await rejection(
      runCli(
        [
          '--site-url',
          'https://site.example.test',
          '--marker',
          join(dir, 'site-import.marker'),
          '--bundle',
          '/dev/null',
          '--media-base',
          'https://site.example.test/content',
          '--demo-address',
          'site.example.test',
        ],
        () => fakeConnection(UNUSED).knex
      )
    );
    expect((error as Error).message).toBe('the migration key is not in the site');
    const left = (await readdir(SPOOL_DIR)).filter((name) => name.startsWith(`${process.pid}-`));
    expect(left).toEqual([]);
  });
});

describe('failureOf', () => {
  it('names a refused reset, and exits 2', () => {
    expect(failureOf(new ResetRefusedError('site-published'))).toEqual({
      message: 'refused: site-published\n',
      exitCode: 2,
    });
  });

  it('names a guard refusal with its step and reason, and exits 1', () => {
    expect(failureOf(new SiteImportError('state', 'owner signed in'))).toEqual({
      message: 'site import refused at state: owner signed in\n',
      exitCode: 1,
    });
  });

  it('names an ordinary failure by its error name, never its message', () => {
    expect(failureOf(new TypeError('secret detail'))).toEqual({
      message: 'site import failed: TypeError\n',
      exitCode: 1,
    });
  });

  it('names a value that is not an error as an unknown failure', () => {
    expect(failureOf('boom')).toEqual({
      message: 'site import failed: unknown failure\n',
      exitCode: 1,
    });
  });
});

describe('runCli import inputs', () => {
  // A caller that omits the reader or the provisioned staff must be refused before any import
  // work starts, by name. The check exists so a missing input can never be read as "none".
  it('refuses an import whose caller omits --reader, by name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-import-inputs-'));
    const bundle = join(dir, 'bundle.tar');
    writeFileSync(bundle, 'not a real bundle');
    const { knex } = fakeConnection({ ...UNUSED, 'api_keys as k': [{ id: 'k1', secret: 's' }] });
    const error = await rejection(
      runCli(
        [
          '--site-url',
          'https://example.invalid',
          '--marker',
          join(dir, 'site-import.marker'),
          '--bundle',
          bundle,
          '--media-base',
          'https://example.invalid/media',
          '--demo-address',
          'demo@example.invalid',
          '--provisioned-staff',
          'owner@example.invalid',
        ],
        () => knex
      )
    );
    expect(String(error)).toContain('missing --reader');
  });
});
