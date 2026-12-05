import { describe, expect, it, vi } from 'vitest';

// Every module that starts a container, a database, a sign-in server, a mail
// double or an application process is replaced by one that counts its calls
// and throws. A live rig that reaches any of them fails here.
const { started, forbidden } = vi.hoisted(() => {
  const record = { containers: [] as string[] };
  return {
    started: record,
    forbidden: (what: string) => (): never => {
      record.containers.push(what);
      throw new Error(`live mode started ${what}`);
    },
  };
});

vi.mock('../../data/test/helpers.js', () => ({
  createFixture: forbidden('postgres'),
  FIXTURE_DATABASE: 'fixture',
  ORG_A: 'org-a',
  ORG_B: 'org-b',
  TENANT_A: 'tenant-a',
  TENANT_B: 'tenant-b',
}));
vi.mock('./journey/processes.js', () => ({
  startApp: forbidden('an application process'),
  freePort: forbidden('a port'),
  waitUntilServing: forbidden('an application process'),
}));
vi.mock('./idpServer.js', () => ({ startTestIdp: forbidden('the identity provider') }));
vi.mock('./supportSmtpServer.js', () => ({ startSmtpHarness: forbidden('the mail double') }));
vi.mock('./selfSignedCert.js', () => ({ generateTestCertificate: forbidden('a certificate') }));

import { liveOriginsFromEnv, originFrom, startRig } from './journey/rig.js';
import { targetFromEnv } from './journey/target.js';

const LIVE = {
  portalOrigin: 'https://portal.example.test',
  consoleOrigin: 'https://console.example.test',
  idpOrigin: 'https://sign-in.example.test',
};

describe('the live walk rig', () => {
  it('returns the public origins and starts no container', async () => {
    const rig = await startRig(targetFromEnv({}), { mode: 'live', origins: LIVE });
    expect(rig.mode).toBe('live');
    expect(rig.portalOrigin).toBe(LIVE.portalOrigin);
    expect(rig.consoleOrigin).toBe(LIVE.consoleOrigin);
    expect(rig.idpOrigin).toBe(LIVE.idpOrigin);
    await rig.close();
    expect(started.containers).toEqual([]);
  });

  it('needs no fixture database URL, unlike the container rig', async () => {
    const before = process.env['PORTAL_TEST_DATABASE_URL'];
    delete process.env['PORTAL_TEST_DATABASE_URL'];
    try {
      await expect(
        startRig(targetFromEnv({}), { mode: 'live', origins: LIVE })
      ).resolves.toMatchObject({
        mode: 'live',
      });
    } finally {
      if (before !== undefined) process.env['PORTAL_TEST_DATABASE_URL'] = before;
    }
  });

  it('reads its origins from the three live variables', () => {
    expect(
      liveOriginsFromEnv({
        JOURNEY_LIVE_PORTAL_ORIGIN: `${LIVE.portalOrigin}/`,
        JOURNEY_LIVE_CONSOLE_ORIGIN: LIVE.consoleOrigin,
        JOURNEY_LIVE_IDP_ORIGIN: LIVE.idpOrigin,
      })
    ).toEqual(LIVE);
  });

  it.each([
    ['unset', undefined],
    ['blank', '   '],
    ['not a URL', 'portal.example.test'],
    ['plain http to a public name', 'http://portal.example.test'],
    ['a path', 'https://portal.example.test/journey'],
    ['a query', 'https://portal.example.test/?x=1'],
  ])('refuses a portal origin that is %s', (_name, value) => {
    expect(() => originFrom('JOURNEY_LIVE_PORTAL_ORIGIN', value)).toThrow(
      /JOURNEY_LIVE_PORTAL_ORIGIN/
    );
  });

  it('accepts plain http only for a loopback stub', () => {
    expect(originFrom('x', 'http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(originFrom('x', 'http://localhost:3000/')).toBe('http://localhost:3000');
  });
});
