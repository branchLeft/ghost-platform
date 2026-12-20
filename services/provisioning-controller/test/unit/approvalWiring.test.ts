import { describe, expect, it } from 'vitest';
import { approvalSigningFrom } from '../../src/service/approvalWiring.js';
import { ServiceConfigError } from '../../src/service/config.js';
import type { PortalDbReader } from '../../src/dbReaders.js';

const NO_READER = undefined as PortalDbReader | undefined;
const A_READER = {} as PortalDbReader;
const A_DEMO_SOURCE = async (): Promise<string | undefined> => undefined;
const ON = { APPROVAL_SIGNING_ENABLED: 'on', APPROVAL_SIGNING_KEY_FILE: '/run/key' };

describe('approval signing from the environment', () => {
  it('is off by default: nothing is signed and nothing is read', () => {
    expect(approvalSigningFrom({}, NO_READER, undefined)).toBeUndefined();
    expect(
      approvalSigningFrom({ APPROVAL_SIGNING_ENABLED: 'off' }, NO_READER, undefined)
    ).toBeUndefined();
  });

  it('refuses to start, by name, when on without a key file', () => {
    expect(() =>
      approvalSigningFrom({ APPROVAL_SIGNING_ENABLED: 'on' }, A_READER, A_DEMO_SOURCE)
    ).toThrow(ServiceConfigError);
    expect(() =>
      approvalSigningFrom({ APPROVAL_SIGNING_ENABLED: 'on' }, A_READER, A_DEMO_SOURCE)
    ).toThrow(/APPROVAL_SIGNING_KEY_FILE/);
  });

  it('refuses to start, by name, when on with no database source to read the site name from', () => {
    expect(() => approvalSigningFrom(ON, NO_READER, A_DEMO_SOURCE)).toThrow(ServiceConfigError);
    expect(() => approvalSigningFrom(ON, NO_READER, A_DEMO_SOURCE)).toThrow(
      /PROVISIONING_TENANT_SOURCE/
    );
  });

  it('refuses to start, by name, when on with no demo id source', () => {
    expect(() => approvalSigningFrom(ON, A_READER, undefined)).toThrow(ServiceConfigError);
    expect(() => approvalSigningFrom(ON, A_READER, undefined)).toThrow(
      /approval-demo-id-source-missing/
    );
  });

  it('is on with a key file, a database source and a demo id source', () => {
    const signing = approvalSigningFrom(ON, A_READER, A_DEMO_SOURCE);
    expect(signing?.keyPath).toBe('/run/key');
    expect(typeof signing?.sources.siteNameOf).toBe('function');
    expect(signing?.sources.demoIdOf).toBe(A_DEMO_SOURCE);
  });
});
