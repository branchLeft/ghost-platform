import { describe, expect, it } from 'vitest';
import type { IncomingMessage } from 'node:http';
import {
  listedAccepts,
  listedAddressBehind,
  listedAdmission,
  parseAudience,
} from '../src/frontdoor/audience.js';
import { loadFrontDoorConfig } from '../src/frontdoor/config.js';
import { ConfigError } from '../src/shell/config.js';

const request = {} as IncomingMessage;
const outputs = JSON.stringify({
  ownerOrgId: 'org-owner',
  projectId: 'project-1',
  tenantOrgIds: {},
  clientIds: { console: 'client-console', portal: 'client-portal', prospect: 'client-prospect' },
  prospectOrgId: 'org-prospect',
});
const read = (path: string): string => {
  if (path === '/outputs.json') return outputs;
  if (path === '/db-url') return 'postgres://login@db/portal\n';
  throw new Error('ENOENT');
};
const BASE = {
  FRONTDOOR_OUTPUTS_FILE: '/outputs.json',
  FRONTDOOR_PUBLIC_ORIGIN: 'https://signup.example.test',
  FRONTDOOR_DEMO_ZONE: 'demo.example.test',
  FRONTDOOR_ISSUER_URL: 'https://id.example.test',
  FRONTDOOR_DATABASE_URL_FILE: '/db-url',
  FRONTDOOR_TRUSTED_PROXIES: '10.0.0.0/8',
};

describe('FRONTDOOR_AUDIENCE', () => {
  it('is listed when unset or set to listed, and public only when set to public', () => {
    expect(parseAudience({})).toBe('listed');
    expect(parseAudience({ FRONTDOOR_AUDIENCE: 'listed' })).toBe('listed');
    expect(parseAudience({ FRONTDOOR_AUDIENCE: 'public' })).toBe('public');
  });

  it('stops start-up on any other value, naming the variable and never the value', () => {
    for (const value of ['', 'Public', 'everyone', 'open', ' public']) {
      let thrown: unknown;
      try {
        parseAudience({ FRONTDOOR_AUDIENCE: value });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigError);
      expect((thrown as Error).message).toBe("FRONTDOOR_AUDIENCE must be 'listed' or 'public'");
    }
    expect(() => loadFrontDoorConfig({ ...BASE, FRONTDOOR_AUDIENCE: 'open' }, read)).toThrow(
      ConfigError
    );
  });

  it('is part of the loaded configuration, defaulting to listed', () => {
    expect(loadFrontDoorConfig(BASE, read).audience).toBe('listed');
    expect(
      loadFrontDoorConfig(
        { ...BASE, FRONTDOOR_AUDIENCE: 'public', STORAGE_GATEWAY_PICTURE_CHECK: 'true' },
        read
      ).audience
    ).toBe('public');
  });
});

describe('the listed admission test', () => {
  const accepts = (address: string): boolean => address === 'listed@example.test';

  it('admits only a signed-in session whose address the account list accepts', async () => {
    const admit = listedAdmission({
      session: () => Promise.resolve({ subject: 's1', address: 'listed@example.test' }),
      acceptsAccount: accepts,
    });
    expect(await admit(request)).toBe(true);
  });

  it('admits a listed address the session returns in capitals, as the list holds it in lower case', async () => {
    const admit = listedAdmission({
      session: () => Promise.resolve({ subject: 's3', address: 'Listed@Example.test' }),
      acceptsAccount: accepts,
    });
    expect(await admit(request)).toBe(true);
  });

  it('refuses a signed-out caller, and a signed-in address the list does not accept', async () => {
    const signedOut = listedAdmission({
      session: () => Promise.resolve(undefined),
      acceptsAccount: accepts,
    });
    const unlisted = listedAdmission({
      session: () => Promise.resolve({ subject: 's2', address: 'other@example.test' }),
      acceptsAccount: accepts,
    });
    expect(await signedOut(request)).toBe(false);
    expect(await unlisted(request)).toBe(false);
  });

  it('admits the derived +signup address of a listed address, and only that one', async () => {
    const admit = listedAdmission({
      session: () => Promise.resolve({ subject: 's4', address: 'listed+signup@example.test' }),
      acceptsAccount: accepts,
    });
    expect(await admit(request)).toBe(true);
  });

  it('refuses the derived address of an unlisted address, a nested +signup, another suffix and another domain', async () => {
    for (const address of [
      'other+signup@example.test',
      'listed+signup+signup@example.test',
      'listed+other@example.test',
      'listed+signup@example.org',
      'listed.signup@example.test',
      'listed+signupx@example.test',
      'listed+signup@sub.example.test',
    ]) {
      const admit = listedAdmission({
        session: () => Promise.resolve({ subject: 's5', address }),
        acceptsAccount: accepts,
      });
      expect(await admit(request), address).toBe(false);
    }
  });

  it('refuses a nested derived address even when the nested base is itself on the list', () => {
    const onList = (a: string) => a === 'listed+signup@example.test';
    expect(listedAccepts('listed+signup+signup@example.test', onList)).toBe(false);
    expect(listedAccepts('listed+signup@example.test', onList)).toBe(true);
  });

  it('finds the listed address behind a derived one, and none for anything else', () => {
    expect(listedAddressBehind('listed+signup@example.test')).toBe('listed@example.test');
    expect(listedAddressBehind('listed@example.test')).toBeUndefined();
    expect(listedAddressBehind('listed+signup+signup@example.test')).toBeUndefined();
    expect(listedAddressBehind('+signup@example.test')).toBeUndefined();
  });

  it('refuses, and logs only the error name, when the session cannot be read', async () => {
    const lines: string[] = [];
    const admit = listedAdmission({
      session: () => Promise.reject(new TypeError('secret detail')),
      acceptsAccount: () => true,
      onError: (line) => lines.push(line),
    });
    expect(await admit(request)).toBe(false);
    expect(lines).toEqual(['frontdoor.audience TypeError']);
  });
});
