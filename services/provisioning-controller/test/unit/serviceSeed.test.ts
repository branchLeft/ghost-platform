import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readServiceConfig, ServiceConfigError } from '../../src/service/config.js';
import { createService, type Service } from '../../src/service/service.js';
import { NO_DOCUMENTS_PENDING } from '../../mock/noDocumentsGate.js';
import { readSeed, SeedFileError } from '../../src/service/seedFile.js';
import { makeRig, TENANT_A, TENANT_B, type Rig } from '../support/serviceHarness.js';

const UNKNOWN_TENANT = '99999999-9999-4999-8999-999999999999';

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

function currentRig(): Rig {
  if (rig === undefined) throw new Error('no rig');
  return rig;
}

/** Writes a seed file with the given body, readable by the container user and not others. */
function writeSeed(body: unknown, name = 'seed.json', mode = 0o644): string {
  const path = join(currentRig().dir, name);
  writeFileSync(path, JSON.stringify(body));
  chmodSync(path, mode);
  return path;
}

/** Creates a service on the rig's files without listening: a restart is another call. */
function boot(seedFile: string | undefined, problems: string[]): Service {
  const { files } = currentRig();
  return createService({
    documents: NO_DOCUMENTS_PENDING,
    config: {
      port: 0,
      host: '127.0.0.1',
      ownerCredentialFile: files.owner,
      tenantKeyFile: files.tenantKey,
      demosFile: files.demos,
      stateDir: files.state,
      ...(seedFile === undefined ? {} : { seedFile }),
    },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    onProblem: (code) => problems.push(code),
  });
}

const ESSENTIALS_A = { requests: [{ tenantId: TENANT_A, tier: 'essentials' }] };

describe('the seed of promotion requests', () => {
  it('records the seeded Essentials request once, pending for the owner to approve', () => {
    rig = makeRig();
    const problems: string[] = [];
    const service = boot(writeSeed(ESSENTIALS_A), problems);
    expect(service.store.snapshot().requests.map((r) => [r.tenant_id, r.tier, r.state])).toEqual([
      [TENANT_A, 'essentials', 'pending'],
    ]);
    expect(problems).toEqual([]);
  });

  it('changes nothing on a second start with the same seed', () => {
    rig = makeRig();
    const seed = writeSeed(ESSENTIALS_A);
    const first = boot(seed, []).store.snapshot();
    const second = boot(seed, []).store.snapshot();
    expect(second.requests).toEqual(first.requests);
    expect(second.tickets).toEqual(first.tickets);
  });

  it('holds a seeded Essentials request with no consent, so it cannot be approved, and a second seed changes nothing', () => {
    rig = makeRig();
    const seed = writeSeed(ESSENTIALS_A);
    const first = boot(seed, []);
    const [request] = first.store.snapshot().requests;
    expect(first.store.approve(request?.request_id ?? '', 'signup-address@example.test')).toEqual({
      kind: 'consent-missing',
    });
    const after = boot(seed, []).store.snapshot().requests;
    expect(after).toHaveLength(1);
    expect(after[0]?.state).toBe('pending');
    expect(after[0]?.consent).toBeNull();
    expect(after[0]?.approval).toBeNull();
  });

  it('records nothing for a tenant the register does not name, and says so by code', () => {
    rig = makeRig();
    const problems: string[] = [];
    const service = boot(
      writeSeed({ requests: [{ tenantId: UNKNOWN_TENANT, tier: 'essentials' }] }),
      problems
    );
    expect(service.store.snapshot().requests).toEqual([]);
    expect(problems).toEqual(['seed-no-demo']);
  });

  it('is no seed, and reports nothing, when the seed file is absent', () => {
    rig = makeRig();
    const problems: string[] = [];
    const service = boot(join((rig as Rig).dir, 'absent.json'), problems);
    expect(service.store.snapshot().requests).toEqual([]);
    expect(problems).toEqual([]);
  });

  it('refuses a seed another user can write, and records nothing', () => {
    rig = makeRig();
    const problems: string[] = [];
    const service = boot(writeSeed(ESSENTIALS_A, 'seed.json', 0o666), problems);
    expect(service.store.snapshot().requests).toEqual([]);
    expect(problems).toEqual(['seed-unusable']);
  });

  it('applies the seed once the register names a tenant that was not there at start', () => {
    rig = makeRig();
    const seed = writeSeed({ requests: [{ tenantId: TENANT_B, tier: 'essentials' }] });
    const service = boot(seed, []);
    expect(service.store.snapshot().requests.map((r) => r.tenant_id)).toEqual([TENANT_B]);
  });
});

describe('reading the seed file', () => {
  it('refuses a tenant id that is not a UUID', () => {
    rig = makeRig();
    const path = writeSeed({ requests: [{ tenantId: 'demo-tenant', tier: 'essentials' }] });
    expect(() => readSeed(path)).toThrow(SeedFileError);
  });

  it('refuses a tier other than essentials', () => {
    rig = makeRig();
    const path = writeSeed({ requests: [{ tenantId: TENANT_A, tier: 'professional-enquiry' }] });
    expect(() => readSeed(path)).toThrow(SeedFileError);
  });
});

describe('the seed file in the configuration', () => {
  const valid = {
    PROVISIONING_OWNER_CREDENTIAL_FILE: '/run/owner',
    PROVISIONING_TENANT_KEY_FILE: '/run/tenant-key',
    PROVISIONING_DEMOS_FILE: '/run/demos.json',
    PROVISIONING_STATE_DIR: '/state',
  };

  it('is seed.json beside the register when the environment does not name it', () => {
    expect(readServiceConfig(valid).seedFile).toBe('/run/seed.json');
  });

  it('is read when it is named, and must be an absolute path', () => {
    expect(readServiceConfig({ ...valid, PROVISIONING_SEED_FILE: '/run/seed.json' }).seedFile).toBe(
      '/run/seed.json'
    );
    expect(() => readServiceConfig({ ...valid, PROVISIONING_SEED_FILE: 'seed.json' })).toThrow(
      ServiceConfigError
    );
  });
});
