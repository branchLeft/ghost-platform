import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NewAccountRequest } from 'ghost-platform-portal-data/prospect';
import * as route from '../src/frontdoor/accountRoute.js';
import { ANSWER_MS, handleAccount, type AccountDeps } from '../src/frontdoor/accountRoute.js';
import type * as acceptance from '../src/shell/acceptance.js';
import { loadFrontDoorConfig, parseAccepted } from '../src/frontdoor/config.js';
import { ConfigError } from '../src/shell/config.js';
import words from './fixtures/approvedPageWords.json' with { type: 'json' };
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The page where a stranger asks for an account. The control cases: an address the
// setting does not accept is never stored, and nothing in the answer says so.

const LISTED = 'listed@example.test';
const STRANGER = 'stranger@example.test';
const post = (address: string, more: Record<string, string> = {}) => ({
  method: 'POST',
  fields: { address, given_name: 'GIVEN', family_name: 'FAMILY', ...more },
});

/** A port that records what it was given, and a pause that records how long it was asked for. */
function deps(accepts: AccountDeps['accepts']) {
  const asked: (NewAccountRequest | undefined)[] = [];
  const waited: number[] = [];
  return {
    asked,
    waited,
    accepts,
    limit: () => ({ giveBack: () => undefined }),
    ports: {
      requestAccount: (row: NewAccountRequest | undefined) => {
        asked.push(row);
        return Promise.resolve();
      },
    },
    wait: (milliseconds: number) => {
      waited.push(milliseconds);
      return Promise.resolve();
    },
  };
}

const LIST_FILE = '/FAKE_LIST';
const listed = (content: string) =>
  parseAccepted({ FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: LIST_FILE }, (path) =>
    path === LIST_FILE ? content : ''
  );
const nothingRead = (): string => {
  throw new Error('a file was read');
};

beforeAll(clearMutants);
afterAll(clearMutants);

describe('the account route', () => {
  it('shows the form, and stores nothing on a GET', async () => {
    const d = deps(() => true);
    const answer = await handleAccount({ method: 'GET', fields: {} }, d);
    expect(answer.status).toBe(200);
    expect(answer.body).toContain('<form method="post" action="/account">');
    expect(answer.body.match(/<input /g)).toHaveLength(3);
    expect((await handleAccount({ method: 'PUT', fields: {} }, d)).status).toBe(405);
    expect(d.asked).toEqual([]);
  });

  it('stores the address in lower case and the names, and nothing else a request carries', async () => {
    const d = deps((address) => address === LISTED);
    await handleAccount(post('Listed@Example.Test', { role: 'OWNER', requested_at: '1' }), d);
    expect(d.asked).toEqual([{ address: LISTED, givenName: 'GIVEN', familyName: 'FAMILY' }]);
  });

  it('answers the same, after the same pause, whether or not the address is accepted', async () => {
    const taken = deps(() => true);
    const refused = deps(() => false);
    const answer = await handleAccount(post(LISTED), taken);
    expect(await handleAccount(post(STRANGER), refused)).toEqual(answer);
    expect(answer.status).toBe(200);
    expect(refused.asked).toEqual([undefined]);
    expect([taken.waited, refused.waited]).toEqual([[ANSWER_MS], [ANSWER_MS]]);
  });

  it('holds the answer until the pause is over', async () => {
    let over = (): void => undefined;
    const pause = new Promise<void>((resolve) => (over = resolve));
    let answered = false;
    const answer = handleAccount(post(LISTED), { ...deps(() => true), wait: () => pause }).then(
      () => (answered = true)
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    over();
    await answer;
    expect(answered).toBe(true);
  });

  it('fails alike for both when the database does not answer', async () => {
    const ports = { requestAccount: () => Promise.reject(new Error('no database')) };
    for (const accepts of [() => true, () => false]) {
      await expect(handleAccount(post(LISTED), { ...deps(accepts), ports })).rejects.toThrow(
        'no database'
      );
    }
  });

  it('gives the form back with what was typed when an answer is refused, and asks nothing', async () => {
    const d = deps(() => true);
    const answer = await handleAccount(post('not an address', { given_name: '"><b>' }), d);
    expect(answer.status).toBe(422);
    expect(answer.body).toContain(words['account.bad-address']);
    expect(answer.body.match(/aria-invalid/g)).toHaveLength(1);
    expect(answer.body).toContain('value="&quot;&gt;&lt;b&gt;"');
    expect((await handleAccount({ method: 'POST', fields: {} }, d)).status).toBe(422);
    expect(d.asked).toEqual([]);
  });
});

describe('whose address may ask', () => {
  it('is nobody when the setting is absent or empty, and no file is read', () => {
    const closed = [{}, { FRONTDOOR_ACCOUNTS: '' }, { FRONTDOOR_ACCOUNT_LIST_FILE: LIST_FILE }];
    for (const env of closed) {
      expect(parseAccepted(env, nothingRead)(LISTED)).toBe(false);
    }
  });

  it('is exactly the addresses on the list', () => {
    const accepts = listed(`Listed@Example.Test\r\n\n  second@example.test  \n`);
    expect(accepts(LISTED)).toBe(true);
    expect(accepts('second@example.test')).toBe(true);
    for (const address of [STRANGER, 'example.test', '@example.test', `x${LISTED}`, `${LISTED}x`]) {
      expect(accepts(address)).toBe(false);
    }
    expect(listed('')(LISTED)).toBe(false);
    expect(listed('*\n')(LISTED)).toBe(false);
  });

  it('is everybody only when the setting says so in full', () => {
    expect(parseAccepted({ FRONTDOOR_ACCOUNTS: 'everyone' }, nothingRead)(STRANGER)).toBe(true);
    for (const value of ['*', 'all', 'true', 'Everyone', ' everyone', LISTED]) {
      const read = (): unknown => parseAccepted({ FRONTDOOR_ACCOUNTS: value }, nothingRead);
      expect(read).toThrow(ConfigError);
      expect(read).toThrow("FRONTDOOR_ACCOUNTS must be empty, 'listed' or 'everyone'");
    }
    expect(() => parseAccepted({ FRONTDOOR_ACCOUNTS: 'listed' }, nothingRead)).toThrow(
      'FRONTDOOR_ACCOUNT_LIST_FILE is not set'
    );
  });

  it('reaches the front door through its settings, and is nobody by default', () => {
    const files: Record<string, string> = {
      '/outputs': JSON.stringify({
        ownerOrgId: 'org-owner',
        projectId: 'project',
        tenantOrgIds: {},
        clientIds: { console: 'console', portal: 'portal', prospect: 'prospect' },
        prospectOrgId: 'org-prospect',
      }),
      '/database': 'postgres://login@db/portal\n',
      [LIST_FILE]: `${LISTED}\n`,
    };
    const env = {
      FRONTDOOR_PUBLIC_ORIGIN: 'https://start.example.test',
      FRONTDOOR_DEMO_ZONE: 'demo.example.test',
      FRONTDOOR_ISSUER_URL: 'https://id.example.test',
      FRONTDOOR_OUTPUTS_FILE: '/outputs',
      FRONTDOOR_DATABASE_URL_FILE: '/database',
      FRONTDOOR_TRUSTED_PROXIES: '192.0.2.250',
    };
    const read = (path: string): string => files[path] ?? '';
    expect(loadFrontDoorConfig(env, read).acceptsAccount(LISTED)).toBe(false);
    const withList = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: LIST_FILE };
    const { acceptsAccount } = loadFrontDoorConfig({ ...env, ...withList }, read);
    expect([acceptsAccount(LISTED), acceptsAccount(STRANGER)]).toEqual([true, false]);
    for (const proxies of [undefined, '', ' ']) {
      const unset = { ...env, FRONTDOOR_TRUSTED_PROXIES: proxies };
      expect(() => loadFrontDoorConfig(unset, read)).toThrow(
        'FRONTDOOR_TRUSTED_PROXIES is required'
      );
    }
  });
});

describe('sabotage: each control taken out', () => {
  const ROUTE = 'frontdoor/accountRoute.ts';

  it('without the check, an address that is not accepted is stored', async () => {
    const mutant = await importSabotaged<typeof route>(
      'account-no-check',
      'deps.accepts(row.address) ? row : undefined',
      'row',
      ROUTE
    );
    const d = deps(() => false);
    await mutant.handleAccount(post(STRANGER), d);
    expect(d.asked).toEqual([{ address: STRANGER, givenName: 'GIVEN', familyName: 'FAMILY' }]);
  });

  it('without the pause, the answer comes as soon as the database is done', async () => {
    const mutant = await importSabotaged<typeof route>(
      'account-no-pause',
      ', (deps.wait ?? sleep)(ANSWER_MS)',
      '',
      ROUTE
    );
    const d = deps(() => true);
    await mutant.handleAccount(post(LISTED), d);
    expect(d.waited).toEqual([]);
  });

  it('with an open default, a front door that was told nothing accepts anybody', async () => {
    const mutant = await importSabotaged<typeof acceptance>(
      'account-open-default',
      "if (who === '') return () => false;",
      "if (who === '') return () => true;",
      'shell/acceptance.ts'
    );
    const names = { who: 'FRONTDOOR_ACCOUNTS', listFile: 'FRONTDOOR_ACCOUNT_LIST_FILE' };
    expect(mutant.parseAcceptance({}, nothingRead, names)(STRANGER)).toBe(true);
  });
});
