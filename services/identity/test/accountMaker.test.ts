import { describe, expect, it } from 'vitest';
import { ProgramUserConflict } from '../src/accountMaker.js';
import * as committed from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { desiredState, PROGRAM_ROLE, PROGRAM_USER_NAME } from '../src/desired.js';
import type { AccountKeyOptions } from '../src/keyFile.js';
import { idPathOf, KEY_LIFETIME_MS, tempPathOf } from '../src/keyFile.js';
import { ZitadelApiError } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import type { ReconcileOptions } from '../src/reconcile.js';
import { MANAGED_MARK } from '../src/smtp.js';
import { FakeKeyFiles, FakeZitadel, HOSTNAMES, Ledger, TWO_TENANTS } from './fakes.js';

const KEY = '/keys/account-key';
const ID = idPathOf(KEY);
const TEMP = tempPathOf(KEY);
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2027-01-01T00:00:00Z');

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));

/** A clock the test moves. */
function keyOptions(files: FakeKeyFiles, clock: { now: Date }): AccountKeyOptions {
  return {
    path: KEY,
    files,
    now: () => clock.now,
  };
}

const withKey = (options: AccountKeyOptions): ReconcileOptions => ({ accountKey: options });

function userIdOf(fake: FakeZitadel): string {
  const user = fake.users.get(PROGRAM_USER_NAME);
  if (!user) throw new Error('no program user');
  return user.id;
}

/** The key file holds the one token the service holds, and the id file names it. */
function assertKeyMatchesService(fake: FakeZitadel, files: FakeKeyFiles): void {
  const held = fake.pats.get(userIdOf(fake)) ?? [];
  expect(held.length).toBe(1);
  const idText = files.files.get(ID)?.text.trim();
  expect(idText).toBe(held[0]!.id);
  expect(files.files.get(KEY)?.text).toBe(`${held[0]!.token}\n`);
}

function harness() {
  const clock = { now: NOW };
  const fake = new FakeZitadel();
  const files = new FakeKeyFiles();
  const options = keyOptions(files, clock);
  return { clock, fake, files, options };
}

describe('the program user, its role and its key', () => {
  it('makes the user, the role and a key on a first run, with its id beside it', async () => {
    const { fake, files, options, clock } = harness();
    const result = await reconcile(fake, desired(), {}, withKey(options));
    const named = result.actions.filter((a) => a.name.startsWith(PROGRAM_USER_NAME));
    expect(named.map((a) => [a.name, a.status])).toEqual([
      [PROGRAM_USER_NAME, 'created'],
      [`${PROGRAM_USER_NAME} role`, 'created'],
      [`${PROGRAM_USER_NAME} key`, 'created'],
    ]);
    expect(fake.members.get(userIdOf(fake))).toEqual([PROGRAM_ROLE]);
    assertKeyMatchesService(fake, files);
    expect(files.files.get(KEY)?.mode).toBe(0o600);
    expect(files.files.get(ID)?.mode).toBe(0o600);
    const pat = fake.pats.get(userIdOf(fake))![0]!;
    expect(pat.expirationDate).toBe(new Date(clock.now.getTime() + KEY_LIFETIME_MS).toISOString());
  });

  it('writes nothing on a second run', async () => {
    const { fake, files, options } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    const writes = fake.writes;
    const fileWrites = files.writes;
    const sameAsBefore = await reconcile(fake, desired(), {}, withKey(options));
    expect(
      sameAsBefore.actions
        .filter((a) => a.name.startsWith(PROGRAM_USER_NAME))
        .every((a) => a.status === 'unchanged')
    ).toBe(true);
    await reconcile(fake, desired(), {}, withKey(options));
    expect(fake.writes).toBe(writes);
    expect(files.writes).toBe(fileWrites);
  });

  /** Each way the key can need renewing: how the world is broken, and the reason named. */
  type Break = (fake: FakeZitadel, files: FakeKeyFiles, clock: { now: Date }) => void;
  const breaks: [string, Break, RegExp][] = [
    ['the key file is absent', (_f, files) => files.files.delete(KEY), /absent or empty/],
    [
      'the key file is empty',
      (_f, files) => files.files.set(KEY, { text: '', mode: 0o600 }),
      /absent or empty/,
    ],
    [
      'the id file names no token the service holds',
      (_f, files) => files.files.set(ID, { text: 'gone\n', mode: 0o600 }),
      /no token the key file goes with/,
    ],
    [
      'the key has 30 days left',
      (_f, _files, clock) => {
        clock.now = new Date(NOW.getTime() + 60 * DAY);
      },
      /30 days or less/,
    ],
    [
      'another token of the user is held',
      (fake) => {
        const id = userIdOf(fake);
        fake.pats.set(id, [
          ...(fake.pats.get(id) ?? []),
          { id: 'stray', expirationDate: '2030-01-01T00:00:00Z', token: 'secret-stray' },
        ]);
      },
      /other tokens of the user are held/,
    ],
  ];

  it.each(breaks)(
    'renews the key when %s, and then holds one token the key file goes with',
    async (_name, break_, reason) => {
      const { fake, files, options, clock } = harness();
      await reconcile(fake, desired(), {}, withKey(options));
      const oldToken = fake.pats.get(userIdOf(fake))![0]!.token;
      break_(fake, files, clock);
      const result = await reconcile(fake, desired(), {}, withKey(options));
      const key = result.actions.find((a) => a.name === `${PROGRAM_USER_NAME} key`);
      expect(key?.status).toBe('updated');
      expect(key?.detail).toMatch(reason);
      assertKeyMatchesService(fake, files);
      expect(files.files.get(KEY)?.text).not.toBe(`${oldToken}\n`);
    }
  );

  it('does not renew while more than 30 days are left', async () => {
    const { fake, files, options, clock } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    clock.now = new Date(NOW.getTime() + 59 * DAY);
    const writes = fake.writes;
    const result = await reconcile(fake, desired(), {}, withKey(options));
    expect(result.actions.find((a) => a.name === `${PROGRAM_USER_NAME} key`)?.status).toBe(
      'unchanged'
    );
    expect(fake.writes).toBe(writes);
    assertKeyMatchesService(fake, files);
  });

  it('stopped after any one step, the next run puts the key right and never removes the token the key file holds', async () => {
    const counted = new Ledger();
    const probe = new FakeZitadel();
    probe.ledger = counted;
    await reconcile(
      probe,
      desired(),
      {},
      withKey(keyOptions(new FakeKeyFiles(counted), { now: NOW }))
    );
    const total = counted.ops;
    expect(total).toBeGreaterThan(4);

    const violations: string[] = [];
    const leaks: string[] = [];
    for (let stopAfter = 0; stopAfter < total; stopAfter += 1) {
      const ledger = new Ledger();
      const fake = new FakeZitadel();
      fake.ledger = ledger;
      const files = new FakeKeyFiles(ledger);
      const clock = { now: NOW };
      const options = keyOptions(files, clock);
      const realDelete = fake.deletePat.bind(fake);
      fake.deletePat = async (org, user, tokenId) => {
        const removed = (fake.pats.get(user) ?? []).find((pat) => pat.id === tokenId);
        // The key file must not hold the token being removed at this moment.
        if (removed && files.files.get(KEY)?.text === `${removed.token}\n`) {
          violations.push(`removed the key's token after ${stopAfter} steps`);
        }
        return realDelete(org, user, tokenId);
      };

      ledger.limit = stopAfter;
      try {
        await reconcile(fake, desired(), {}, withKey(options));
      } catch (error) {
        leaks.push(String(error));
      }
      ledger.limit = Number.POSITIVE_INFINITY;
      await reconcile(fake, desired(), {}, withKey(options));
      assertKeyMatchesService(fake, files);
      const writes = fake.writes;
      const fileWrites = files.writes;
      await reconcile(fake, desired(), {}, withKey(options));
      expect(fake.writes, `second run after ${stopAfter} steps`).toBe(writes);
      expect(files.writes).toBe(fileWrites);
    }
    expect(violations).toEqual([]);
    expect(leaks.join('\n')).not.toMatch(/secret-/);
  });

  it('is refused, with nothing made, when a person holds the program name', async () => {
    const { fake, files, options } = harness();
    fake.users.set(PROGRAM_USER_NAME, {
      id: 'person-1',
      userName: PROGRAM_USER_NAME,
      isHuman: true,
      state: 'USER_STATE_ACTIVE',
      description: '',
      email: null,
      givenName: 'A',
      familyName: 'B',
    });
    await expect(reconcile(fake, desired(), {}, withKey(options))).rejects.toBeInstanceOf(
      ProgramUserConflict
    );
    expect(fake.members.size).toBe(0);
    expect(fake.pats.size).toBe(0);
    expect(files.files.size).toBe(0);
  });

  it('reports a role other than the one it holds as drift, and makes no key', async () => {
    const { fake, files, options } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    const id = userIdOf(fake);
    fake.members.set(id, [PROGRAM_ROLE, 'ORG_OWNER']);
    const fileWrites = files.writes;
    const pats = fake.pats.get(id)?.length ?? 0;
    const result = await reconcile(fake, desired(), {}, withKey(options));
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.name === `${PROGRAM_USER_NAME} role`)?.status).toBe(
      'drift'
    );
    expect(result.actions.find((a) => a.name === `${PROGRAM_USER_NAME} key`)?.status).toBe('drift');
    expect(fake.members.get(id)).toEqual([PROGRAM_ROLE, 'ORG_OWNER']);
    expect(files.writes).toBe(fileWrites);
    expect(fake.pats.get(id)?.length ?? 0).toBe(pats);
  });

  it('marks the machine user it makes with the managed mark', async () => {
    const { fake, options } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    expect(fake.users.get(PROGRAM_USER_NAME)?.description).toBe(MANAGED_MARK);
  });

  it('adopts nothing: an unmarked machine user is drift, and no role or key is made for it', async () => {
    const { fake, files, options } = harness();
    // The prospect organisation must exist before the user is looked for in it.
    await reconcile(fake, desired());
    fake.users.set(PROGRAM_USER_NAME, {
      id: 'machine-9',
      userName: PROGRAM_USER_NAME,
      isHuman: false,
      state: 'USER_STATE_ACTIVE',
      description: '',
      email: null,
      givenName: 'A',
      familyName: '',
    });
    const result = await reconcile(fake, desired(), {}, withKey(options));
    expect(result.drift).toBe(true);
    expect(result.actions.find((a) => a.name === PROGRAM_USER_NAME)?.status).toBe('drift');
    expect(result.actions.find((a) => a.name === `${PROGRAM_USER_NAME} key`)?.status).toBe('drift');
    expect(fake.members.has('machine-9')).toBe(false);
    expect(fake.pats.size).toBe(0);
    expect(files.writes).toBe(0);
  });

  it('treats a marked user that is not active as drift, and renews no key', async () => {
    const { fake, files, options, clock } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    const user = fake.users.get(PROGRAM_USER_NAME)!;
    fake.users.set(PROGRAM_USER_NAME, { ...user, state: 'USER_STATE_INACTIVE' });
    // Past the renewal point: an active user would be renewed now.
    clock.now = new Date(NOW.getTime() + 60 * DAY);
    const token = fake.pats.get(user.id)![0]!.token;
    const fileWrites = files.writes;
    const result = await reconcile(fake, desired(), {}, withKey(options));
    expect(result.actions.find((a) => a.name === PROGRAM_USER_NAME)?.status).toBe('drift');
    expect(result.actions.find((a) => a.name === `${PROGRAM_USER_NAME} key`)?.status).toBe('drift');
    expect(files.writes).toBe(fileWrites);
    expect(fake.pats.get(user.id)?.[0]?.token).toBe(token);
  });

  it('removes a leftover of the temporary name, from a killed run, on the next renewal', async () => {
    const { fake, files, options, clock } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    files.files.set(TEMP, { text: 'LEFTOVER\n', mode: 0o600 });
    clock.now = new Date(NOW.getTime() + 60 * DAY);
    await reconcile(fake, desired(), {}, withKey(options));
    expect(files.files.has(TEMP)).toBe(false);
    expect([...files.files.values()].some((file) => file.text.includes('LEFTOVER'))).toBe(false);
    assertKeyMatchesService(fake, files);
  });

  it('makes no token when the key file cannot be created', async () => {
    const { fake, files, options } = harness();
    files.refuseCreate = true;
    await expect(reconcile(fake, desired(), {}, withKey(options))).rejects.toThrow('denied');
    expect(fake.pats.size).toBe(0);
  });

  it('removes the token it made when the key file cannot be written, and keeps the old one', async () => {
    const { fake, files, options, clock } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    clock.now = new Date(NOW.getTime() + 60 * DAY);
    files.refuseWrite = true;
    await expect(reconcile(fake, desired(), {}, withKey(options))).rejects.toThrow('full');
    assertKeyMatchesService(fake, files);
  });

  /** Renews a key whose one stale token is answered by a removal that fails with `status`. */
  async function renewWithDeleteAnswered(status: number) {
    const { fake, files, options, clock } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    clock.now = new Date(NOW.getTime() + 60 * DAY);
    fake.deletePat = async (_org, user, tokenId) => {
      // A 404 means the token is already gone: the service no longer holds it.
      if (status === 404) {
        fake.pats.set(
          user,
          (fake.pats.get(user) ?? []).filter((pat) => pat.id !== tokenId)
        );
      }
      throw new ZitadelApiError(status, '/management/v1/users/x/pats/y');
    };
    return { fake, files, options };
  }

  it('treats a stale token already gone (404) as removed', async () => {
    const { fake, files, options } = await renewWithDeleteAnswered(404);
    await reconcile(fake, desired(), {}, withKey(options));
    assertKeyMatchesService(fake, files);
  });

  it('fails on a removal answered with any other error', async () => {
    const { fake, options } = await renewWithDeleteAnswered(500);
    await expect(reconcile(fake, desired(), {}, withKey(options))).rejects.toBeInstanceOf(
      ZitadelApiError
    );
  });

  it('stopped at any step of a renewal of an existing key, the key file still holds a token the service holds, and the next run repairs it', async () => {
    /** A first run makes the key; the clock then moves so that a renewal is due. */
    const setUp = async (ledger: Ledger) => {
      const fake = new FakeZitadel();
      fake.ledger = ledger;
      const files = new FakeKeyFiles(ledger);
      const clock = { now: NOW };
      const options = keyOptions(files, clock);
      await reconcile(fake, desired(), {}, withKey(options));
      clock.now = new Date(NOW.getTime() + 60 * DAY);
      ledger.ops = 0;
      return { fake, files, options };
    };
    const counted = new Ledger();
    const probe = await setUp(counted);
    await reconcile(probe.fake, desired(), {}, withKey(probe.options));
    const total = counted.ops;
    expect(total).toBeGreaterThan(4);

    const problems: string[] = [];
    for (let stopAfter = 0; stopAfter < total; stopAfter += 1) {
      const ledger = new Ledger();
      const { fake, files, options } = await setUp(ledger);
      ledger.limit = stopAfter;
      await reconcile(fake, desired(), {}, withKey(options)).catch(() => undefined);
      ledger.limit = Number.POSITIVE_INFINITY;
      const keyToken = files.files.get(KEY)?.text.trim() ?? '';
      const held = (fake.pats.get(userIdOf(fake)) ?? []).map((pat) => pat.token);
      if (!held.includes(keyToken))
        problems.push(`after ${stopAfter} steps the key's token is gone`);
      await reconcile(fake, desired(), {}, withKey(options));
      assertKeyMatchesService(fake, files);
      expect(files.files.has(TEMP), `temporary file after ${stopAfter} steps`).toBe(false);
    }
    expect(problems).toEqual([]);
  });

  it('makes no user, role or key when the key variable is absent', async () => {
    const fake = new FakeZitadel();
    const result = await reconcile(fake, desired());
    expect(fake.users.has(PROGRAM_USER_NAME)).toBe(false);
    expect(fake.pats.size).toBe(0);
    expect(result.actions.some((a) => a.name.startsWith(PROGRAM_USER_NAME))).toBe(false);
  });

  it('never puts the token in an action, the outputs or a message', async () => {
    const { fake, options } = harness();
    const result = await reconcile(fake, desired(), {}, withKey(options));
    const token = fake.pats.get(userIdOf(fake))![0]!.token;
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain('secret-');
  });
});

describe('--check with the key option', () => {
  it('writes nothing, and reads the id file but never the key', async () => {
    const { fake, files, options } = harness();
    await reconcile(fake, desired(), {}, withKey(options));
    const state = () =>
      JSON.stringify([[...files.files], [...fake.users], [...fake.members], [...fake.pats]]);
    const before = state();
    const writes = fake.writes;
    const fileWrites = files.writes;
    files.reads = [];
    const report = await committed.checkReconcile(fake, desired(), {}, withKey(options));
    expect(report.code).toBe(0);
    expect(report.text).toContain('as-wanted user account-maker key');
    expect(state()).toBe(before);
    expect(fake.writes).toBe(writes);
    expect(files.writes).toBe(fileWrites);
    expect(files.reads).toContain(ID);
    expect(files.reads).not.toContain(KEY);
    expect(report.text).not.toContain('secret-');
  });

  it('reports an unmarked machine user as drift, exit 3, and writes nothing', async () => {
    const { fake, files, options } = harness();
    await reconcile(fake, desired());
    fake.users.set(PROGRAM_USER_NAME, {
      id: 'machine-9',
      userName: PROGRAM_USER_NAME,
      isHuman: false,
      state: 'USER_STATE_ACTIVE',
      description: '',
      email: null,
      givenName: 'A',
      familyName: '',
    });
    const writes = fake.writes;
    const report = await committed.checkReconcile(fake, desired(), {}, withKey(options));
    expect(report.code).toBe(3);
    expect(report.text).toContain('differs user account-maker');
    expect(fake.writes).toBe(writes);
    expect(files.writes).toBe(0);
  });

  it('says what would be made on an empty instance, and exits 3', async () => {
    const { fake, files, options } = harness();
    const report = await committed.checkReconcile(fake, desired(), {}, withKey(options));
    expect(report.code).toBe(3);
    expect(report.text).toContain('would-create user account-maker');
    expect(report.text).toContain('would-create user account-maker role');
    expect(report.text).toContain('would-create user account-maker key');
    expect(files.writes).toBe(0);
    expect(files.files.size).toBe(0);
    expect(fake.users.has(PROGRAM_USER_NAME)).toBe(false);
  });

  it('reports a person holding the name as a difference, exit 3, with no detail', async () => {
    const { fake, options } = harness();
    // The prospect organisation must exist: a check reads the user inside it.
    await reconcile(fake, desired());
    fake.users.set(PROGRAM_USER_NAME, {
      id: 'person-1',
      userName: PROGRAM_USER_NAME,
      isHuman: true,
      state: 'USER_STATE_ACTIVE',
      description: '',
      email: null,
      givenName: 'A',
      familyName: 'B',
    });
    const report = await committed.checkReconcile(fake, desired(), {}, withKey(options));
    expect(report.code).toBe(3);
    expect(report.problem).toContain(PROGRAM_USER_NAME);
    expect(report.text).toBe('');
  });
});
