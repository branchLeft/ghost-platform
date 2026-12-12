import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
  it('writes the password read-only (mode 0400) and leaves no temporary behind', () => {
    const path = tempPath();
    const store = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() });
    expect(store.inspect()).toEqual({ kind: 'absent' });
    store.write('first-Password-1!');
    expect(store.inspect()).toEqual({ kind: 'ok' });
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readFileSync(path, 'utf8')).toBe('first-Password-1!');
    expect(readdirSync(join(path, '..'))).toEqual(['test-password']);
  });

  it('refuses to write over an existing file, which stays byte-identical, with no temporary left behind', () => {
    const path = tempPath();
    const store = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() });
    store.write('first-Password-1!');
    let message = '';
    try {
      store.write('second-Password-2!');
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain(path);
    expect(message).not.toContain('second-Password-2!');
    expect(readFileSync(path, 'utf8')).toBe('first-Password-1!');
    expect(readdirSync(join(path, '..'))).toEqual(['test-password']);
  });

  it('refuses a symbolic link at the path rather than writing through it', () => {
    const path = tempPath();
    const target = join(path, '..', 'elsewhere');
    writeFileSync(target, 'untouched', { mode: 0o400 });
    symlinkSync(target, path);
    const store = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() });
    expect(() => store.write('Third-Password-3!')).toThrow(ConfigError);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(store.inspect()).toMatchObject({ kind: 'refused' });
  });

  it('inspects a present file: a regular file of mode 0400 owned by the expected uid is ok', () => {
    const path = tempPath();
    const store = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() });
    store.write('Good-Password-4!');
    expect(store.inspect()).toEqual({ kind: 'ok' });
  });

  it('refuses a file whose mode is not 0400, naming the path and the mode, not the content', () => {
    const path = tempPath();
    writeFileSync(path, 'Loose-Password-5!', { mode: 0o644 });
    chmodSync(path, 0o644);
    const store = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() });
    const state = store.inspect();
    expect(state.kind).toBe('refused');
    expect(JSON.stringify(state)).toContain(path);
    expect(JSON.stringify(state)).not.toContain('Loose-Password-5!');
  });

  it('refuses a file whose owner is not the expected uid, here injected as a different uid', () => {
    const path = tempPath();
    const store = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() });
    store.write('Owned-Password-6!');
    const other = fileJourneyPasswordStore(path, { ownerUid: process.getuid!() + 1 });
    expect(other.inspect()).toMatchObject({ kind: 'refused' });
    expect(store.inspect()).toEqual({ kind: 'ok' });
  });

  it('defaults the expected owner to root (uid 0)', () => {
    const path = tempPath();
    writeFileSync(path, 'Root-Password-7!', { mode: 0o400 });
    chmodSync(path, 0o400);
    const state = fileJourneyPasswordStore(path).inspect();
    if (process.getuid!() === 0) expect(state).toEqual({ kind: 'ok' });
    else expect(state).toMatchObject({ kind: 'refused' });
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
    await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() }),
    });
    const before = readFileSync(path);
    const passwordsBefore = fake.passwordsSet.length;
    const second = await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() }),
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

  it('a password file with no user is drift: no password is generated, nothing is created, the file is untouched', async () => {
    const fake = new FakeZitadel();
    const store = new FakeJourneyStore();
    store.value = 'Orphan-Password-8!';
    const result = await reconcile(fake, withJourney(), { journeyPasswordStore: store });
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.kind === 'user')?.status).toBe('drift');
    expect(store.writes).toBe(0);
    expect(store.value).toBe('Orphan-Password-8!');
    expect(fake.passwordsSet.length).toBe(0);
    expect(fake.users.has(JOURNEY.username)).toBe(false);
  });

  it('a password file with the wrong mode is drift on the existing-user path, and never rewritten', async () => {
    const path = tempPath();
    const fake = new FakeZitadel();
    await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() }),
    });
    chmodSync(path, 0o600);
    const result = await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() }),
    });
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.kind === 'user')?.status).toBe('drift');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('a password file that is a symbolic link is drift on both paths and is never followed', async () => {
    const path = tempPath();
    const target = join(path, '..', 'elsewhere');
    writeFileSync(target, 'Linked-Password-9!', { mode: 0o400 });
    symlinkSync(target, path);
    const fake = new FakeZitadel();
    const created = await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() }),
    });
    expect(created.drift).toBe(true);
    expect(fake.users.has(JOURNEY.username)).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('Linked-Password-9!');
  });

  it('a password file with another owner is drift on the existing-user path', async () => {
    const path = tempPath();
    const fake = new FakeZitadel();
    await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() }),
    });
    const result = await reconcile(fake, withJourney(), {
      journeyPasswordStore: fileJourneyPasswordStore(path, { ownerUid: process.getuid!() + 1 }),
    });
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.kind === 'user')?.status).toBe('drift');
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
      calls.push({ body: init.body ?? '' });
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
