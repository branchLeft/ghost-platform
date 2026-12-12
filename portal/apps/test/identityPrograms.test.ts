import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  OrganisationRefusedError,
  type AttachOutcome,
} from 'ghost-platform-portal-data/identity-attacher';
import { recordResults, type AttachSink } from '../src/identity/attachRecord.js';
import { writeAwaitingList } from '../src/identity/awaitingList.js';
import * as filesModule from '../src/identity/files.js';
import {
  FAILURE_CODES,
  ResultsFormatError,
  parseResults,
  serialiseAwaiting,
  writeWhole,
} from '../src/identity/files.js';
import * as recordModule from '../src/identity/attachRecord.js';
import { parseAwaitingAccounts } from '../src/identity/listedAccounts.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The two programs between the portal database and the identity command, and the two files they
// share with it. Every value here is a made-up placeholder.

const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const A3 = '33333333-3333-4333-8333-333333333333';
const KEY = 'a'.repeat(64);

const attached = (accountId: string, organisationId: string) => ({
  accountId,
  outcome: 'attached',
  organisationId,
});
const failed = (accountId: string, code: string) => ({ accountId, outcome: 'failed', code });
const file = (results: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, results, ...extra });

describe('the work list file', () => {
  it('is one JSON object, version 1, with the three fields of each entry and nothing else', () => {
    const text = serialiseAwaiting([{ accountId: A1, siteName: 'site-one', signupKey: KEY }]);
    expect(JSON.parse(text)).toEqual({
      version: 1,
      awaiting: [{ accountId: A1, siteName: 'site-one', signupKey: KEY }],
    });
    expect(text.endsWith('\n')).toBe(true);
  });

  it('is written for an empty list too, so the command never reads a stale one', () => {
    expect(JSON.parse(serialiseAwaiting([]))).toEqual({ version: 1, awaiting: [] });
  });

  it('refuses an entry that is not in the agreed format, and a list longer than a batch', () => {
    for (const bad of [
      { accountId: 'x', siteName: 'site-one', signupKey: KEY },
      { accountId: A1, siteName: 'Site One', signupKey: KEY },
      { accountId: A1, siteName: 'site-one', signupKey: 'A'.repeat(64) },
      { accountId: A1, siteName: 'site-one', signupKey: 'a'.repeat(63) },
    ]) {
      expect(() => serialiseAwaiting([bad])).toThrow(RangeError);
    }
    const entry = { accountId: A1, siteName: 'site-one', signupKey: KEY };
    expect(() => serialiseAwaiting(Array.from({ length: 101 }, () => entry))).toThrow(RangeError);
    expect(serialiseAwaiting(Array.from({ length: 100 }, () => entry))).toContain(A1);
  });

  it('is read back by the account ids it names, and a file that is not the list names none', () => {
    const text = serialiseAwaiting([
      { accountId: A1, siteName: 'site-one', signupKey: KEY },
      { accountId: A2, siteName: 'site-two', signupKey: KEY },
    ]);
    expect([...parseAwaitingAccounts(text)].sort()).toEqual([A1, A2]);
    expect(parseAwaitingAccounts('not json').size).toBe(0);
    expect(parseAwaitingAccounts('{"version":2,"awaiting":[]}').size).toBe(0);
    expect(parseAwaitingAccounts('null').size).toBe(0);
  });
});

describe('the results file', () => {
  it('reads attached and failed entries in order, with every fixed code accepted', () => {
    expect(
      parseResults(
        file([attached(A1, 'org-one'), failed(A2, 'NO_MATCH'), attached(A3, '123456789012345678')])
      )
    ).toEqual([
      { accountId: A1, outcome: 'attached', organisationId: 'org-one' },
      { accountId: A2, outcome: 'failed', code: 'NO_MATCH' },
      { accountId: A3, outcome: 'attached', organisationId: '123456789012345678' },
    ]);
    expect(FAILURE_CODES).toHaveLength(13);
    for (const code of FAILURE_CODES) {
      expect(parseResults(file([failed(A1, code)]))).toHaveLength(1);
    }
    expect(parseResults(file([]))).toEqual([]);
  });

  it.each([
    ['not JSON', 'not json'],
    ['a JSON list', '[]'],
    ['version 2', JSON.stringify({ version: 2, results: [] })],
    ['no version', JSON.stringify({ results: [] })],
    ['an extra top-level key', file([], { note: 'x' })],
    ['results that is not a list', JSON.stringify({ version: 1, results: {} })],
    [
      '101 entries',
      file(
        Array.from({ length: 101 }, (_, i) => failed(A1.replace(/1/g, String(i % 9)), 'NO_MATCH'))
      ),
    ],
    ['a duplicate account', file([attached(A1, 'org-one'), failed(A1, 'NO_MATCH')])],
    [
      'an account id in capitals',
      file([attached('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', 'org-one')]),
    ],
    ['an account id that is no uuid', file([attached('account-one', 'org-one')])],
    ['an unknown outcome', file([{ accountId: A1, outcome: 'maybe' }])],
    ['an attached entry with a code', file([{ ...attached(A1, 'org-one'), code: 'NO_MATCH' }])],
    ['an attached entry with no organisation', file([{ accountId: A1, outcome: 'attached' }])],
    [
      'a failed entry with an organisation',
      file([{ ...failed(A1, 'NO_MATCH'), organisationId: 'org-one' }]),
    ],
    [
      'a failed entry with a message',
      file([{ ...failed(A1, 'NO_MATCH'), message: 'no such person' }]),
    ],
    ['a failed entry with a code that is not fixed', file([failed(A1, 'MYSTERY')])],
    ['a failed entry with no code', file([{ accountId: A1, outcome: 'failed' }])],
    ['a placeholder as the organisation', file([attached(A1, `pending:${KEY}`)])],
    ['none: as the organisation', file([attached(A1, 'none:')])],
    ['an empty organisation', file([attached(A1, '')])],
    ['an organisation with a space', file([attached(A1, 'org one')])],
    ['an organisation of 129 characters', file([attached(A1, 'o'.repeat(129))])],
    [
      'an organisation that is a number',
      file([{ accountId: A1, outcome: 'attached', organisationId: 5 }]),
    ],
  ])('refuses the whole file for %s', (_what, text) => {
    expect(() => parseResults(text)).toThrow(ResultsFormatError);
  });

  it('carries no value of the file in its refusal', () => {
    try {
      parseResults(file([attached(A1, 'org one secret')]));
    } catch (error) {
      expect((error as Error).message).not.toContain('secret');
      expect((error as Error).message).not.toContain(A1);
    }
  });
});

describe('writing a file whole', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('makes a file only its owner can read, in a folder only its owner can enter, and leaves no temporary', () => {
    const base = mkdtempSync(join(tmpdir(), 'identity-whole-'));
    dirs.push(base);
    const path = join(base, 'run', 'awaiting.json');
    writeWhole(path, 'first\n');
    expect(readFileSync(path, 'utf8')).toBe('first\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(base, 'run')).mode & 0o777).toBe(0o700);
    writeWhole(path, 'second\n');
    expect(readFileSync(path, 'utf8')).toBe('second\n');
    expect(readdirSync(join(base, 'run'))).toEqual(['awaiting.json']);
  });
});

describe('the list program', () => {
  it('writes the three fields of each waiting sign-up and nothing else, and logs only a count', async () => {
    const written: Array<{ path: string; text: string }> = [];
    const logs: string[] = [];
    const count = await writeAwaitingList(
      {
        awaiting: async () => [
          // A source that carried more than it should: the file still holds the three fields.
          {
            accountId: A1,
            siteName: 'site-one',
            signupKey: KEY,
            address: 'visitor@example.test',
          } as never,
        ],
      },
      '/run/identity/awaiting.json',
      (line) => logs.push(line),
      (path, text) => written.push({ path, text })
    );
    expect(count).toBe(1);
    expect(written).toHaveLength(1);
    expect(written[0]?.path).toBe('/run/identity/awaiting.json');
    expect(written[0]?.text).not.toContain('example.test');
    expect(JSON.parse(written[0]!.text)).toEqual({
      version: 1,
      awaiting: [{ accountId: A1, siteName: 'site-one', signupKey: KEY }],
    });
    expect(logs).toEqual(['identity: 1 sign-up(s) waiting for an organisation']);
  });

  it('writes an empty list when none waits', async () => {
    const written: string[] = [];
    await writeAwaitingList(
      { awaiting: async () => [] },
      '/run/identity/awaiting.json',
      () => undefined,
      (_path, text) => written.push(text)
    );
    expect(JSON.parse(written[0]!)).toEqual({ version: 1, awaiting: [] });
  });
});

describe('the record program', () => {
  function sink(answers: Record<string, AttachOutcome | Error> = {}): AttachSink & {
    calls: Array<[string, string]>;
  } {
    const calls: Array<[string, string]> = [];
    return {
      calls,
      async attach(accountId, organisationId) {
        calls.push([accountId, organisationId]);
        const answer = answers[accountId] ?? 'recorded';
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
  }

  it('records each attached entry once and logs the account and a fixed word, never the organisation', async () => {
    const database = sink();
    const logs: string[] = [];
    const result = await recordResults(
      database,
      file([attached(A1, 'org-secret-one'), attached(A2, 'org-secret-two')]),
      (line) => logs.push(line)
    );
    expect(database.calls).toEqual([
      [A1, 'org-secret-one'],
      [A2, 'org-secret-two'],
    ]);
    expect(result.ok).toBe(true);
    expect(result.summary).toMatchObject({ recorded: 2, drift: 0, refused: 0, failed: 0 });
    expect(logs).toEqual([`identity: ${A1} recorded`, `identity: ${A2} recorded`]);
    expect(logs.join('\n')).not.toContain('secret');
  });

  it('records nothing for a failed entry, logs its fixed code, and stays clean', async () => {
    const database = sink();
    const logs: string[] = [];
    const result = await recordResults(database, file([failed(A1, 'NO_MATCH')]), (line) =>
      logs.push(line)
    );
    expect(database.calls).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary.failed).toBe(1);
    expect(logs).toEqual([`identity: ${A1} failed: NO_MATCH`]);
  });

  it('is clean for a tenant that departed meanwhile, and not clean for drift or a refusal', async () => {
    const departed = await recordResults(
      sink({ [A1]: 'not_attachable' }),
      file([attached(A1, 'org-one')]),
      () => undefined
    );
    expect(departed.ok).toBe(true);
    expect(departed.summary.notAttachable).toBe(1);

    const drift = await recordResults(
      sink({ [A1]: 'drift' }),
      file([attached(A1, 'org-one')]),
      () => undefined
    );
    expect(drift.ok).toBe(false);
    expect(drift.summary.drift).toBe(1);

    const logs: string[] = [];
    const refused = await recordResults(
      sink({ [A1]: new OrganisationRefusedError('taken') }),
      file([attached(A1, 'org-one'), attached(A2, 'org-two')]),
      (line) => logs.push(line)
    );
    expect(refused.ok).toBe(false);
    expect(refused.summary).toMatchObject({ refused: 1, recorded: 1 });
    expect(logs[0]).toBe(`identity: ${A1} refused: taken`);
  });

  it('lets any other database error end the run, so it is not recorded as anything', async () => {
    await expect(
      recordResults(
        sink({ [A1]: new Error('connection lost') }),
        file([attached(A1, 'org-one')]),
        () => undefined
      )
    ).rejects.toThrow('connection lost');
  });

  it('refuses a malformed file whole: nothing is sent to the database', async () => {
    const database = sink();
    const logs: string[] = [];
    const result = await recordResults(
      database,
      file([attached(A1, 'org-one'), attached(A1, 'org-two')]),
      (line) => logs.push(line)
    );
    expect(database.calls).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.summary.malformed).toBe(true);
    expect(logs).toEqual(['identity: results refused whole: entry 1 repeats an account']);
  });

  it('refuses an account the work list did not name, and sends it nowhere', async () => {
    const database = sink();
    const logs: string[] = [];
    const result = await recordResults(
      database,
      file([attached(A1, 'org-one'), attached(A2, 'org-two')]),
      (line) => logs.push(line),
      new Set([A1])
    );
    expect(database.calls).toEqual([[A1, 'org-one']]);
    expect(result.ok).toBe(false);
    expect(logs).toContain(`identity: ${A2} refused: not in the work list`);
  });
});

describe('neither program holds the identity credential', () => {
  const folder = new URL('../src/identity/', import.meta.url);
  const sources = readdirSync(folder)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({ name, text: readFileSync(new URL(name, folder), 'utf8') }));

  it('imports nothing of the identity service and reads no identity token or secret', () => {
    expect(sources.length).toBeGreaterThan(0);
    for (const { name, text } of sources) {
      expect(text, name).not.toMatch(/ghost-platform-identity['"/]/);
      expect(text, name).not.toMatch(/ZITADEL|_TOKEN|_SECRET|_PAT|ADMIN_URL/);
    }
  });

  it('reads the database only from the attacher login file, and never the console or owner file', () => {
    for (const { name, text } of sources) {
      expect(text, name).not.toMatch(/CONSOLE_DATABASE_URL_FILE|OWNER_DATABASE/);
      expect(text, name).not.toContain('ghost-platform-portal-data/owner');
    }
  });
});

describe('sabotage: the programs', () => {
  afterEach(() => clearMutants());

  type Files = typeof filesModule;
  type Recorder = typeof recordModule;
  const DUPLICATE =
    'if (seen.has(accountId)) throw new ResultsFormatError(`entry ${index} repeats an account`);';
  const ORGANISATION =
    "if (typeof organisationId !== 'string' || !ORGANISATION_ID.test(organisationId)) {";
  const CODE =
    "if (typeof code !== 'string' || !(FAILURE_CODES as readonly string[]).includes(code)) {";
  const KEYS_ATTACHED =
    "exactKeys(item, ['accountId', 'outcome', 'organisationId'], `entry ${index} keys`);";
  const LISTED = 'if (listed !== undefined && !listed.has(entry.accountId)) {';
  const FAILED_STOP = "if (entry.outcome === 'failed') {";

  it('with the duplicate check removed, one account may be recorded twice: the duplicate test would be red', async () => {
    const mutant = await importSabotaged<Files>(
      'identity-files-duplicate',
      DUPLICATE,
      '',
      'identity/files.ts'
    );
    expect(() =>
      mutant.parseResults(file([attached(A1, 'org-one'), attached(A1, 'org-two')]))
    ).not.toThrow();
    expect(() =>
      filesModule.parseResults(file([attached(A1, 'org-one'), attached(A1, 'org-two')]))
    ).toThrow();
  });

  it('with the organisation check removed, a placeholder is accepted as an organisation: the organisation test would be red', async () => {
    const mutant = await importSabotaged<Files>(
      'identity-files-organisation',
      ORGANISATION,
      "if (typeof organisationId !== 'string') {",
      'identity/files.ts'
    );
    expect(() => mutant.parseResults(file([attached(A1, `pending:${KEY}`)]))).not.toThrow();
  });

  it('with the code check removed, a message passes as a code: the code test would be red', async () => {
    const mutant = await importSabotaged<Files>(
      'identity-files-code',
      CODE,
      "if (typeof code !== 'string') {",
      'identity/files.ts'
    );
    expect(() =>
      mutant.parseResults(file([failed(A1, 'no such person, a@b.example')]))
    ).not.toThrow();
  });

  it('with the key check on attached entries removed, an extra field passes: the keys test would be red', async () => {
    const mutant = await importSabotaged<Files>(
      'identity-files-keys',
      KEYS_ATTACHED,
      '',
      'identity/files.ts'
    );
    expect(() =>
      mutant.parseResults(file([{ ...attached(A1, 'org-one'), message: 'a@b.example' }]))
    ).not.toThrow();
  });

  it('with the work-list bound removed, an account the list never named is sent to the database: the bound test would be red', async () => {
    const mutant = await importSabotaged<Recorder>(
      'identity-record-listed',
      LISTED,
      'if (false) {',
      'identity/attachRecord.ts'
    );
    const calls: string[] = [];
    await mutant.recordResults(
      {
        attach: async (accountId) => {
          calls.push(accountId);
          return 'recorded';
        },
      },
      file([attached(A2, 'org-two')]),
      () => undefined,
      new Set([A1])
    );
    expect(calls).toEqual([A2]);
  });

  it('with the failed-entry stop removed, a failed entry is sent to the database: the failed test would be red', async () => {
    const mutant = await importSabotaged<Recorder>(
      'identity-record-failed',
      FAILED_STOP,
      'if (false) {',
      'identity/attachRecord.ts'
    );
    const calls: string[] = [];
    await mutant
      .recordResults(
        {
          attach: async (accountId) => {
            calls.push(accountId);
            return 'recorded';
          },
        },
        file([failed(A1, 'NO_MATCH')]),
        () => undefined
      )
      .catch(() => undefined);
    expect(calls).toEqual([A1]);
  });
});
