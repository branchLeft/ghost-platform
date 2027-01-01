import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadFrontDoorConfig } from '../src/frontdoor/config.js';
import { ConfigError } from '../src/shell/config.js';

const outputs = (extra: Record<string, unknown>, clients: Record<string, string> = {}): string =>
  JSON.stringify({
    ownerOrgId: 'org-owner',
    projectId: 'project-1',
    tenantOrgIds: { alpha: 'org-a' },
    clientIds: { console: 'client-console', portal: 'client-portal', ...clients },
    ...extra,
  });

const files: Record<string, string> = {
  '/outputs.json': outputs({ prospectOrgId: 'org-prospect' }, { prospect: 'client-prospect' }),
  '/outputs-no-org.json': outputs({}, { prospect: 'client-prospect' }),
  '/outputs-no-client.json': outputs({ prospectOrgId: 'org-prospect' }),
  '/outputs-blank-org.json': outputs({ prospectOrgId: '' }, { prospect: 'client-prospect' }),
  '/db-url': 'postgres://login@db/portal\n',
  '/trial-key': generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString(),
};
const read = (path: string): string => {
  const content = files[path];
  if (content === undefined) throw new Error('ENOENT');
  return content;
};

const BASE = {
  FRONTDOOR_OUTPUTS_FILE: '/outputs.json',
  FRONTDOOR_PUBLIC_ORIGIN: 'https://signup.example.test',
  FRONTDOOR_DEMO_ZONE: 'demo.example.test',
  FRONTDOOR_ISSUER_URL: 'https://id.example.test',
  FRONTDOOR_DATABASE_URL_FILE: '/db-url',
  FRONTDOOR_TRUSTED_PROXIES: '10.0.0.0/8',
};

describe('the front door configuration', () => {
  it('is built from its own variables, using only the prospect client and organisation', () => {
    expect(loadFrontDoorConfig(BASE, read)).toEqual({
      publicOrigin: 'https://signup.example.test',
      demoZone: 'demo.example.test',
      secureCookies: true,
      issuer: 'https://id.example.test',
      clientId: 'client-prospect',
      projectId: 'project-1',
      prospectOrgId: 'org-prospect',
      databaseUrl: 'postgres://login@db/portal',
      acceptsAccount: expect.any(Function),
      trustedProxies: expect.any(Object),
      audience: 'listed',
      accountsEveryone: false,
      allowPlaceholderCopy: false,
      port: 8082,
      pictureCheck: false,
    });
  });

  it('refuses to start with the image check off and sign-up open to anyone', () => {
    expect(() => loadFrontDoorConfig({ ...BASE, FRONTDOOR_ACCOUNTS: 'everyone' }, read)).toThrow(
      ConfigError
    );
    expect(() => loadFrontDoorConfig({ ...BASE, FRONTDOOR_AUDIENCE: 'public' }, read)).toThrow(
      ConfigError
    );
  });

  it('starts with sign-up open only when the image check is on', () => {
    const on = { ...BASE, STORAGE_GATEWAY_PICTURE_CHECK: 'true', FRONTDOOR_ACCOUNTS: 'everyone' };
    expect(loadFrontDoorConfig(on, read).pictureCheck).toBe(true);
  });

  it('reads the picture check as the gateway does, and refuses any other value', () => {
    expect(
      loadFrontDoorConfig({ ...BASE, STORAGE_GATEWAY_PICTURE_CHECK: 'false' }, read).pictureCheck
    ).toBe(false);
    expect(() =>
      loadFrontDoorConfig({ ...BASE, STORAGE_GATEWAY_PICTURE_CHECK: 'yes' }, read)
    ).toThrow(ConfigError);
  });

  it('takes its port from PORT, and refuses one that is not a port', () => {
    expect(loadFrontDoorConfig({ ...BASE, PORT: '9100' }, read).port).toBe(9100);
    expect(() => loadFrontDoorConfig({ ...BASE, PORT: '0' }, read)).toThrow(ConfigError);
  });

  it('reads the demo zone the site addresses sit under, and refuses to start without it', () => {
    expect(loadFrontDoorConfig(BASE, read).demoZone).toBe('demo.example.test');
    const { FRONTDOOR_DEMO_ZONE: _zone, ...withoutZone } = BASE;
    expect(() => loadFrontDoorConfig(withoutZone, read)).toThrow(ConfigError);
  });

  it('refuses a trial zone that differs from the demo zone, so the page and its button name one host', () => {
    const trial = {
      ...BASE,
      FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE: '/trial-key',
    };
    expect(
      loadFrontDoorConfig({ ...trial, FRONTDOOR_TRIAL_ZONE: 'demo.example.test' }, read).trialSignIn
        ?.zone
    ).toBe('demo.example.test');
    expect(() =>
      loadFrontDoorConfig({ ...trial, FRONTDOOR_TRIAL_ZONE: 'trials.example.test' }, read)
    ).toThrow('FRONTDOOR_TRIAL_ZONE must equal FRONTDOOR_DEMO_ZONE');
  });

  it('marks cookies Secure for https, and not for a loopback origin over plain HTTP', () => {
    const local = loadFrontDoorConfig(
      { ...BASE, FRONTDOOR_PUBLIC_ORIGIN: 'http://127.0.0.1:8082' },
      read
    );
    expect(local.publicOrigin).toBe('http://127.0.0.1:8082');
    expect(local.secureCookies).toBe(false);
  });

  it('refuses a public origin over plain HTTP that is not loopback', () => {
    expect(() =>
      loadFrontDoorConfig({ ...BASE, FRONTDOOR_PUBLIC_ORIGIN: 'http://signup.example.test' }, read)
    ).toThrow(new ConfigError('public origin must be https'));
  });

  for (const file of [
    '/outputs-no-org.json',
    '/outputs-no-client.json',
    '/outputs-blank-org.json',
  ]) {
    it(`refuses to start when the outputs name no prospect application or organisation (${file})`, () => {
      expect(() => loadFrontDoorConfig({ ...BASE, FRONTDOOR_OUTPUTS_FILE: file }, read)).toThrow(
        new ConfigError('outputs file names no prospect application or organisation')
      );
    });
  }

  for (const name of Object.keys(BASE) as (keyof typeof BASE)[]) {
    it(`refuses to start without ${name}`, () => {
      const said: Partial<Record<keyof typeof BASE, string>> = {
        FRONTDOOR_PUBLIC_ORIGIN: 'public origin is not a URL',
        FRONTDOOR_TRUSTED_PROXIES: `${name} is required`,
      };
      expect(() => loadFrontDoorConfig({ ...BASE, [name]: undefined }, read)).toThrow(
        new ConfigError(said[name] ?? `${name} is not set`)
      );
    });
  }

  it('reads only its own variables, never the portal or console ones', () => {
    const others = {
      PORTAL_OUTPUTS_FILE: '/outputs.json',
      PORTAL_PUBLIC_ORIGIN: 'https://portal.example.test',
      PORTAL_ISSUER_URL: 'https://id.example.test',
      PORTAL_DATABASE_URL_FILE: '/db-url',
      CONSOLE_OUTPUTS_FILE: '/outputs.json',
      CONSOLE_PUBLIC_ORIGIN: 'https://console.example.test',
      CONSOLE_CUSTOMER_PORTAL_ORIGIN: 'https://portal.example.test',
      CONSOLE_ISSUER_URL: 'https://id.example.test',
      CONSOLE_DATABASE_URL_FILE: '/db-url',
    };
    expect(() => loadFrontDoorConfig(others, read)).toThrow(ConfigError);
  });
});
