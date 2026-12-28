import { describe, expect, it } from 'vitest';
import { loadAccountsConfig } from '../src/accounts/config.js';
import { ConfigError } from '../src/shell/config.js';

const OUTPUTS = {
  ownerOrgId: 'OWNER_ORG',
  projectId: 'PROJECT',
  prospectOrgId: 'PROSPECT_ORG',
  tenantOrgIds: {},
  clientIds: { console: 'CONSOLE', portal: 'PORTAL', prospect: 'PROSPECT' },
};
const ENV: Record<string, string> = {
  ACCOUNTS_OUTPUTS_FILE: '/run/outputs.json',
  ACCOUNTS_ISSUER_URL: 'https://id.example.test',
  ACCOUNTS_DATABASE_URL_FILE: '/run/database-url',
  ACCOUNTS_TOKEN_FILE: '/run/token',
  ACCOUNTS_TEST_MAIL_DIR: '/run/test-mail',
};
const read =
  (outputs: unknown = OUTPUTS) =>
  (path: string): string =>
    path === '/run/outputs.json' ? JSON.stringify(outputs) : 'postgres://SECRET\n';

describe('the settings of the program that makes accounts', () => {
  it('takes the organisation and the project from the outputs file, and the key as a path', () => {
    expect(loadAccountsConfig(ENV, read())).toEqual({
      databaseUrl: 'postgres://SECRET',
      issuerUrl: 'https://id.example.test',
      tokenFile: '/run/token',
      testMailDir: '/run/test-mail',
      orgId: 'PROSPECT_ORG',
      projectId: 'PROJECT',
    });
  });

  it.each(Object.keys(ENV))('stops without %s', (name) => {
    expect(() => loadAccountsConfig({ ...ENV, [name]: '' }, read())).toThrow(
      new ConfigError(`${name} is not set`)
    );
  });

  it('stops when there is no prospect organisation, or no web address for the service', () => {
    const none = { ...OUTPUTS, prospectOrgId: undefined };
    expect(() => loadAccountsConfig(ENV, read(none))).toThrow(ConfigError);
    for (const url of ['id.example.test', 'file:///etc/passwd']) {
      const env = { ...ENV, ACCOUNTS_ISSUER_URL: url };
      expect(() => loadAccountsConfig(env, read())).toThrow(ConfigError);
    }
  });
});
