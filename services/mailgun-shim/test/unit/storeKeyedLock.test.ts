import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateApiKey } from '../../src/cli.js';
import { createSqliteStore, TenantRegistrationRefused, type ShimStore } from '../../src/store.js';

// Every slow hash in this file goes through these two wrappers, which call the hook first.
const probe = vi.hoisted(() => ({
  onHash: undefined as (() => void) | undefined,
  hashes: 0,
}));

vi.mock('../../src/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/crypto.js')>();
  return {
    ...actual,
    hashApiKey: (...args: Parameters<typeof actual.hashApiKey>) => {
      probe.hashes += 1;
      probe.onHash?.();
      return actual.hashApiKey(...args);
    },
    keyMatchesSync: (...args: Parameters<typeof actual.keyMatchesSync>) => {
      probe.hashes += 1;
      probe.onHash?.();
      return actual.keyMatchesSync(...args);
    },
  };
});

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'keyedlock-'));
  file = join(dir, 'shim.sqlite');
  probe.hashes = 0;
  probe.onHash = undefined;
});

afterEach(() => {
  probe.onHash = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** True when another connection cannot take the write lock this moment. Zero timeout: it never waits. */
function writeLockHeld(): boolean {
  const other = new Database(file, { timeout: 0 });
  try {
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
    return false;
  } catch {
    return true;
  } finally {
    other.close();
  }
}

function seedSites(store: ShimStore, count: number): Array<{ domain: string; key: string }> {
  const sites: Array<{ domain: string; key: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const domain = `site-${i}.example.com`;
    const key = generateApiKey();
    store.registerTenant(domain, key, `sender-${i}.example.com`);
    sites.push({ domain, key });
  }
  return sites;
}

describe('registerTenantKeyed does its slow hashes before the write lock', () => {
  it('runs no hash while the lock is held, with several sites stored (a new key)', () => {
    const store = createSqliteStore(file);
    seedSites(store, 5);
    let hashesWhileLocked = 0;
    probe.hashes = 0;
    probe.onHash = () => {
      if (writeLockHeld()) hashesWhileLocked += 1;
    };

    const outcome = store.registerTenantKeyed({
      domain: 'new-site.example.com',
      apiKey: generateApiKey(),
      senderDomain: 'new-sender.example.com',
      senderLocalPart: null,
      rotate: false,
    });

    expect(outcome).toBe('written');
    expect(probe.hashes).toBeGreaterThan(5);
    expect(hashesWhileLocked).toBe(0);
    store.close();
  });

  it('runs no hash while the lock is held on a repeat', () => {
    const store = createSqliteStore(file);
    const sites = seedSites(store, 5);
    probe.hashes = 0;
    let hashesWhileLocked = 0;
    probe.onHash = () => {
      if (writeLockHeld()) hashesWhileLocked += 1;
    };

    const outcome = store.registerTenantKeyed({
      domain: sites[0]!.domain,
      apiKey: sites[0]!.key,
      senderDomain: 'sender-0.example.com',
      senderLocalPart: null,
      rotate: false,
    });

    expect(outcome).toBe('unchanged');
    expect(probe.hashes).toBeGreaterThan(0);
    expect(hashesWhileLocked).toBe(0);
    store.close();
  });
});

describe('registerTenantKeyed judges a row changed between the read and the transaction on its new content', () => {
  it('refuses when a row changed meanwhile now holds the new key', () => {
    const store = createSqliteStore(file);
    const sites = seedSites(store, 3);
    const newKey = generateApiKey();
    const other = createSqliteStore(file);
    let calls = 0;

    let refusal: unknown;
    try {
      store.registerTenantKeyed(
        {
          domain: 'new-site.example.com',
          apiKey: newKey,
          senderDomain: 'new-sender.example.com',
          senderLocalPart: null,
          rotate: false,
        },
        () => {
          calls += 1;
          if (calls === 1) other.registerTenant(sites[1]!.domain, newKey, 'sender-1.example.com');
        }
      );
    } catch (err) {
      refusal = err;
    }

    expect(refusal).toBeInstanceOf(TenantRegistrationRefused);
    expect((refusal as TenantRegistrationRefused).other).toBe(sites[1]!.domain);
    expect(store.tenantExists('new-site.example.com')).toBe(false);
    other.close();
    store.close();
  });

  it('leaves the row alone when the same new name was registered meanwhile with another key', async () => {
    const store = createSqliteStore(file);
    seedSites(store, 2);
    const firstKey = generateApiKey();
    const lateKey = generateApiKey();
    const other = createSqliteStore(file);
    let calls = 0;

    const outcome = store.registerTenantKeyed(
      {
        domain: 'new-site.example.com',
        apiKey: lateKey,
        senderDomain: 'new-sender.example.com',
        senderLocalPart: null,
        rotate: false,
      },
      () => {
        calls += 1;
        if (calls === 1) {
          other.registerTenant('new-site.example.com', firstKey, 'new-sender.example.com');
        }
      }
    );

    expect(outcome).toBe('different');
    expect(calls).toBe(2);
    expect(await store.verifyTenant('new-site.example.com', firstKey)).not.toBeNull();
    expect(await store.verifyTenant('new-site.example.com', lateKey)).toBeNull();
    other.close();
    store.close();
  });

  it('writes when a row changed meanwhile to another key, checking that key again', async () => {
    const store = createSqliteStore(file);
    const sites = seedSites(store, 3);
    const newKey = generateApiKey();
    const changedKey = generateApiKey();
    const other = createSqliteStore(file);
    let calls = 0;

    const outcome = store.registerTenantKeyed(
      {
        domain: 'new-site.example.com',
        apiKey: newKey,
        senderDomain: 'new-sender.example.com',
        senderLocalPart: null,
        rotate: false,
      },
      () => {
        calls += 1;
        if (calls === 1) other.registerTenant(sites[1]!.domain, changedKey, 'sender-1.example.com');
      }
    );

    expect(outcome).toBe('written');
    expect(calls).toBe(2);
    expect(await store.verifyTenant('new-site.example.com', newKey)).not.toBeNull();
    expect(await store.verifyTenant(sites[1]!.domain, changedKey)).not.toBeNull();
    other.close();
    store.close();
  });

  it('does not say unchanged for a repeat whose key another writer rotated meanwhile', async () => {
    const store = createSqliteStore(file);
    const sites = seedSites(store, 2);
    const oldKey = sites[0]!.key;
    const rotatedKey = generateApiKey();
    const other = createSqliteStore(file);
    let calls = 0;

    const outcome = store.registerTenantKeyed(
      {
        domain: sites[0]!.domain,
        apiKey: oldKey,
        senderDomain: 'sender-0.example.com',
        senderLocalPart: null,
        rotate: false,
      },
      () => {
        calls += 1;
        if (calls === 1) {
          other.registerTenantKeyed({
            domain: sites[0]!.domain,
            apiKey: rotatedKey,
            senderDomain: 'sender-0.example.com',
            senderLocalPart: null,
            rotate: true,
          });
        }
      }
    );

    expect(outcome).toBe('different');
    expect(calls).toBe(2);
    expect(await store.verifyTenant(sites[0]!.domain, rotatedKey)).not.toBeNull();
    expect(await store.verifyTenant(sites[0]!.domain, oldKey)).toBeNull();
    other.close();
    store.close();
  });
});
