import { mkdtempSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState, OWNER_ORG_NAME } from '../src/desired.js';
import { ConfigError } from '../src/errors.js';
import { managementClient, ZitadelApiError } from '../src/management.js';
import type { FetchLike } from '../src/management.js';
import {
  fileJourneyPasswordStore,
  generateJourneyPassword,
  JOURNEY_PASSWORD_LENGTH,
} from '../src/journey.js';
import type { JourneyPasswordStore } from '../src/journey.js';
import { reconcile } from '../src/reconcile.js';
import { FakeZitadel, FakeJourneyStore, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const JOURNEY = {
  username: 'journey-test',
  givenName: 'Journey',
  familyName: 'Test',
  email: 'journey-test@example.test',
};

const withJourney = (journeyTestUser: unknown = JOURNEY) =>
  desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS, journeyTestUser }));

let dirs: string[] = [];
afterEach(() => {
  dirs = [];
  vi.restoreAllMocks();
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'journey-'));
  dirs.push(dir);
  return join(dir, 'test-password');
}

describe('generateJourneyPassword', () => {
  it('is printable ASCII with no spaces, of the fixed length', () => {
    const password = generateJourneyPassword();
    expect(password).toHaveLength(JOURNEY_PASSWORD_LENGTH);
    expect(password).toMatch(/^[\x21-\x7e]+$/);
  });

  it('holds an upper-case letter, a lower-case letter, a digit and a symbol', () => {
    for (let i = 0; i < 25; i += 1) {
      const password = generateJourneyPassword();
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[^A-Za-z0-9]/);
    }
  });

  it('differs between calls', () => {
    expect(generateJourneyPassword()).not.toBe(generateJourneyPassword());
  });
});

describe('fileJourneyPasswordStore', () => {
  it('writes the password read-only (mode 0400) and replaces an earlier file without a temporary left behind', () => {
    const path = tempPath();
    const store = fileJourneyPasswordStore(path);
    expect(store.present()).toBe(false);
    store.write('first-Password-1!');
    expect(store.present()).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readFileSync(path, 'utf8')).toBe('first-Password-1!');
    store.write('second-Password-2!');
    expect(readFileSync(path, 'utf8')).toBe('second-Password-2!');
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readdirSync(join(path, '..'))).toEqual(['test-password']);
  });

  it('refuses a path whose directory does not exist, naming the path and not the password', () => {
    const store = fileJourneyPasswordStore('/nonexistent-dir-4808/test-password');
    let message = '';
    try {
      store.write('Sekrit-Password-9!');
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain('/nonexistent-dir-4808/test-password');
    expect(message).not.toContain('Sekrit-Password-9!');
  });
});

describe('journey test user in reconcile', () => {
  it('declares the user in the owner organisation and nowhere else', () => {
    const state = withJourney();
    expect(state.journeyTestUser).toEqual({ ...JOURNEY, orgName: OWNER_ORG_NAME });
  });

  it('leaves the desired state without a journey user when the configuration has none', () => {
    expect(
      desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS })).journeyTestUser
    ).toBeUndefined();
  });

  it('first run creates the user and writes the password file read-only', async () => {
    const fake = new FakeZitadel();
    const store = new FakeJourneyStore();
    const result = await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    expect(result.actions.find((a) => a.kind === 'user')).toEqual({
      kind: 'user',
      name: JOURNEY.username,
      status: 'created',
    });
    expect(fake.users.get(JOURNEY.username)?.email).toBe(JOURNEY.email);
    expect(store.writes).toBe(1);
    expect(store.value).toBe(fake.passwordsSet[0]);
    expect(result.drift).toBe(false);
  });

  it('a second run reports unchanged, rotates nothing and leaves the file byte-identical', async () => {
    const path = tempPath();
    const fake = new FakeZitadel();
    await reconcile(fake, withJourney(), { journeyPasswordStore: fileJourneyPasswordStore(path) });
    const before = readFileSync(path);
    const passwordsBefore = fake.passwordsSet.length;
    const second = await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path),
    });
    expect(second.actions.find((a) => a.kind === 'user')?.status).toBe('unchanged');
    expect(fake.passwordsSet.length).toBe(passwordsBefore);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(second.drift).toBe(false);
  });

  it('stops the run as drift when the existing test user has a different email, and writes nothing', async () => {
    const fake = new FakeZitadel();
    const store = new FakeJourneyStore();
    await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    fake.users.set(JOURNEY.username, {
      ...fake.users.get(JOURNEY.username)!,
      email: 'other@example.test',
    });
    const writesBefore = store.writes;
    const result = await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.kind === 'user')?.status).toBe('drift');
    expect(store.writes).toBe(writesBefore);
    expect(fake.users.get(JOURNEY.username)?.email).toBe('other@example.test');
  });

  it('stops the run as drift when the user exists but its password file is gone, since the password cannot be recovered', async () => {
    const fake = new FakeZitadel();
    const store = new FakeJourneyStore();
    await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    store.value = undefined;
    const result = await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.kind === 'user')?.status).toBe('drift');
    expect(fake.passwordsSet.length).toBe(1);
  });

  it('stops the run as drift when a non-human object holds the test username', async () => {
    const fake = new FakeZitadel();
    fake.users.set(JOURNEY.username, {
      id: 'machine-1',
      userName: JOURNEY.username,
      isHuman: false,
      state: 'USER_STATE_ACTIVE',
      email: null,
      givenName: '',
      familyName: '',
    });
    const store = new FakeJourneyStore();
    const result = await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    expect(result.drift).toBe(true);
    expect(store.writes).toBe(0);
  });

  it('refuses a configured user with no password file path, and a path with no configured user', async () => {
    await expect(reconcile(new FakeZitadel(), withJourney())).rejects.toBeInstanceOf(ConfigError);
    const store: JourneyPasswordStore = new FakeJourneyStore();
    await expect(
      reconcile(
        new FakeZitadel(),
        desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: [] })),
        {
          journeyPasswordStore: store,
        }
      )
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it('never prints, logs or returns the password, on either run or in an error', async () => {
    const writes: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void writes.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation(
      (...a: unknown[]) => void writes.push(a.join(' '))
    );
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    const fake = new FakeZitadel();
    const store = new FakeJourneyStore();
    const first = await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    const password = fake.passwordsSet[0]!;
    expect(password).toBeTruthy();
    expect(writes.join('\n')).not.toContain(password);
    expect(JSON.stringify(first)).not.toContain(password);
  });

  it('an API refusal on user creation names the status and path only, never the password', async () => {
    const calls: { body: string }[] = [];
    const fetch: FetchLike = async (_url, init) => {
      calls.push({ body: init.body });
      return {
        ok: false,
        status: 409,
        json: async () => ({ message: 'already exists', echo: init.body }),
      };
    };
    const client = managementClient({ baseUrl: 'http://zitadel.test', token: () => 'T', fetch });
    const sent = await client
      .createHumanUser('org-1', withJourney().journeyTestUser!, 'Sekrit-Password-9!')
      .catch((e: unknown) => e);
    expect(sent).toBeInstanceOf(ZitadelApiError);
    expect((sent as Error).message).not.toContain('Sekrit-Password-9!');
    expect(calls[0]?.body).toContain('Sekrit-Password-9!');
  });
});

describe('journeyTestUser configuration', () => {
  const problemsFor = (journeyTestUser: unknown): readonly string[] => {
    try {
      validateConfig({ hostnames: HOSTNAMES, tenants: [], journeyTestUser });
    } catch (error) {
      if (error instanceof ConfigError) return error.problems;
      throw error;
    }
    return [];
  };

  it('accepts one human with a stable username, names and an address', () => {
    expect(
      validateConfig({ hostnames: HOSTNAMES, tenants: [], journeyTestUser: JOURNEY })
        .journeyTestUser
    ).toEqual(JOURNEY);
  });

  it('refuses a password or secret setting in the configuration, which is written to a file instead', () => {
    expect(problemsFor({ ...JOURNEY, password: 'x' }).join('\n')).toContain(
      'journeyTestUser.password is not accepted'
    );
    expect(problemsFor({ ...JOURNEY, passwordFile: '/x' }).join('\n')).toContain(
      'journeyTestUser.passwordFile is not accepted'
    );
  });

  it('refuses a username that is not a stable lower-case name, and a malformed address', () => {
    expect(problemsFor({ ...JOURNEY, username: 'Journey Test' }).join('\n')).toContain(
      'journeyTestUser.username'
    );
    expect(problemsFor({ ...JOURNEY, email: 'not-an-address' }).join('\n')).toContain(
      'journeyTestUser.email must be a single address'
    );
  });
});
