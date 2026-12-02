import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/shell/config.js';
import { loadTenantConfig } from '../src/tenant/config.js';
import {
  loadProvisioningSettings,
  PROVISIONING_VARIABLES,
  tenantCredential,
} from '../src/tenant/provisioningSettings.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const KEY_FILE = '/FAKE_TENANT_KEY_FILE';
/** A test value only: 32 bytes of lower-case hex, not a key anyone holds. */
const KEY = 'c0ffee00'.repeat(8);

const OUTPUTS = JSON.stringify({
  ownerOrgId: 'org-owner',
  projectId: 'project-1',
  tenantOrgIds: { alpha: 'org-a' },
  clientIds: { console: 'client-console', portal: 'client-portal' },
});

const files: Record<string, string> = {
  '/outputs.json': OUTPUTS,
  '/db-url': 'postgres://login@db/portal\n',
  [KEY_FILE]: `${KEY}\n`,
};
const read = (path: string): string => {
  const content = files[path];
  if (content === undefined) throw new Error('ENOENT');
  return content;
};

const URL_VARIABLE = PROVISIONING_VARIABLES.url;
const FILE_VARIABLE = PROVISIONING_VARIABLES.tenantKeyFile;

const BASE = {
  PORTAL_OUTPUTS_FILE: '/outputs.json',
  PORTAL_PUBLIC_ORIGIN: 'https://portal.example.test',
  PORTAL_ISSUER_URL: 'https://id.example.test',
  PORTAL_DATABASE_URL_FILE: '/db-url',
};

describe('the provisioning API settings', () => {
  it('are absent, and the portal has no demo screen, when the URL is unset or blank', () => {
    expect(loadProvisioningSettings({}, read)).toBeUndefined();
    expect(loadProvisioningSettings({ [URL_VARIABLE]: '  ' }, read)).toBeUndefined();
    expect(loadTenantConfig(BASE, read).provisioning).toBeUndefined();
  });

  it('derive each tenant its own credential from the estate key, the value the API derives', () => {
    const settings = loadProvisioningSettings(
      { [URL_VARIABLE]: 'https://provisioning.example.test/', [FILE_VARIABLE]: KEY_FILE },
      read
    );
    expect(settings?.baseUrl).toBe('https://provisioning.example.test');
    expect(settings?.credentialFor(TENANT_A)).toBe(tenantCredential(KEY, TENANT_A));
    expect(settings?.credentialFor(TENANT_B)).toBe(tenantCredential(KEY, TENANT_B));
    expect(settings?.credentialFor(TENANT_A)).not.toBe(settings?.credentialFor(TENANT_B));
    expect(tenantCredential(KEY, TENANT_A)).toMatch(/^[0-9a-f]{64}$/);
    expect(settings?.credentialFor('__proto__')).toBeUndefined();
  });

  it('read the key on each use, so a key placed later needs no restart', () => {
    let current = 'ab'.repeat(32);
    const settings = loadProvisioningSettings(
      { [URL_VARIABLE]: 'https://provisioning.example.test', [FILE_VARIABLE]: KEY_FILE },
      () => current
    );
    expect(settings?.credentialFor(TENANT_A)).toBe(tenantCredential('ab'.repeat(32), TENANT_A));
    current = KEY;
    expect(settings?.credentialFor(TENANT_A)).toBe(tenantCredential(KEY, TENANT_A));
  });

  it('reach the tenant portal configuration', () => {
    const config = loadTenantConfig(
      { ...BASE, [URL_VARIABLE]: 'http://127.0.0.1:8095', [FILE_VARIABLE]: KEY_FILE },
      read
    );
    expect(config.provisioning?.baseUrl).toBe('http://127.0.0.1:8095');
  });

  it('accept plain http for loopback and for a bare service name, and for nothing else', () => {
    const withFile = { [FILE_VARIABLE]: KEY_FILE };
    for (const url of [
      'http://127.0.0.1:8095',
      'http://localhost:8095',
      'http://provisioning:8095',
      'http://provisioning',
    ]) {
      expect(loadProvisioningSettings({ [URL_VARIABLE]: url, ...withFile }, read)?.baseUrl).toBe(
        url
      );
    }
    for (const url of [
      'http://provisioning.example.test',
      'http://provisioning.internal:8095',
      'http://10.20.1.50:8095',
      'http://[::1]:8095',
      'http://3232235777',
      'http://192.168.1.1',
    ]) {
      expect(
        () => loadProvisioningSettings({ [URL_VARIABLE]: url, ...withFile }, read),
        url
      ).toThrow('must be https');
    }
  });

  it('stop the process at start when a URL that is set cannot be used', () => {
    const withFile = { [FILE_VARIABLE]: KEY_FILE };
    const bad: Record<string, string>[] = [
      { [URL_VARIABLE]: 'not a url', ...withFile },
      { [URL_VARIABLE]: 'http://provisioning.example.test', ...withFile },
      { [URL_VARIABLE]: 'https://user:secret@provisioning.example.test', ...withFile },
      { [URL_VARIABLE]: 'https://provisioning.example.test/?x=1', ...withFile },
      { [URL_VARIABLE]: 'https://provisioning.example.test' },
    ];
    for (const env of bad) {
      expect(() => loadProvisioningSettings(env, read)).toThrow(ConfigError);
    }
  });

  it('give no credential for a key that is empty, short, not hex or unreadable, and never show it', () => {
    const env = { [URL_VARIABLE]: 'https://provisioning.example.test', [FILE_VARIABLE]: '/F' };
    const unusable = ['', 'c0ffee00', 'Z'.repeat(64), `SECRET_MARKER${'0'.repeat(64)}`];
    for (const contents of unusable) {
      const settings = loadProvisioningSettings(env, () => contents);
      expect(settings?.credentialFor(TENANT_A)).toBeUndefined();
    }
    const unreadable = loadProvisioningSettings(env, () => {
      throw new Error('ENOENT: /F');
    });
    expect(unreadable?.credentialFor(TENANT_A)).toBeUndefined();
  });

  it('name the key file at start when a URL is set', () => {
    expect(() =>
      loadProvisioningSettings({ [URL_VARIABLE]: 'https://provisioning.example.test' }, read)
    ).toThrow(ConfigError);
  });
});
