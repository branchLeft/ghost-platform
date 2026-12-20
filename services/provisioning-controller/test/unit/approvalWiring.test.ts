import { describe, expect, it } from 'vitest';
import { approvalSigningFrom } from '../../src/service/approvalWiring.js';
import { ServiceConfigError } from '../../src/service/config.js';
import type { PortalDbReader } from '../../src/dbReaders.js';

const NO_READER = undefined as PortalDbReader | undefined;

describe('approval signing from the environment', () => {
  it('is off by default: nothing is signed and nothing is read', () => {
    expect(approvalSigningFrom({}, NO_READER)).toBeUndefined();
    expect(approvalSigningFrom({ APPROVAL_SIGNING_ENABLED: 'off' }, NO_READER)).toBeUndefined();
  });

  it('refuses to start, by name, when on without a key file', () => {
    expect(() => approvalSigningFrom({ APPROVAL_SIGNING_ENABLED: 'on' }, {} as PortalDbReader)).toThrow(
      ServiceConfigError
    );
    expect(() => approvalSigningFrom({ APPROVAL_SIGNING_ENABLED: 'on' }, {} as PortalDbReader)).toThrow(
      /APPROVAL_SIGNING_KEY_FILE/
    );
  });

  it('refuses to start, by name, when on with no database source to read the site name from', () => {
    const environment = { APPROVAL_SIGNING_ENABLED: 'on', APPROVAL_SIGNING_KEY_FILE: '/k' };
    expect(() => approvalSigningFrom(environment, NO_READER)).toThrow(ServiceConfigError);
    expect(() => approvalSigningFrom(environment, NO_READER)).toThrow(/PROVISIONING_TENANT_SOURCE/);
  });

  it('is on with a key file and a database source, and gives the key path and a site-name reader', () => {
    const signing = approvalSigningFrom(
      { APPROVAL_SIGNING_ENABLED: 'on', APPROVAL_SIGNING_KEY_FILE: '/run/key' },
      {} as PortalDbReader
    );
    expect(signing?.keyPath).toBe('/run/key');
    expect(typeof signing?.siteNameOf).toBe('function');
  });
});
