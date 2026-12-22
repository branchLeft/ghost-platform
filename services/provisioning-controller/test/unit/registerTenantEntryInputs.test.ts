import { describe, expect, it } from 'vitest';
import {
  DbEntryHost,
  PermanentStepError,
  RegisterTenantEntryInputs,
  databaseNameOf,
  type CustomerStack,
  type DatabaseHandOver,
  type RegisterEntry,
  type StepRequest,
  type TenantEntryInputs,
  type TenantRegisterReader,
} from '../../src/index.js';

// A second customer, not the test tenant: its own slot, slug, one host name, mail off, s3 media.
const HERALD: RegisterEntry = {
  tenantId: '22222222-2222-4222-8222-222222222222',
  mediaFolder: 'herald-media-opaque',
  stateFolder: 'Qm7rWk2sHn4d',
  mediaBucket: 'branchleft-media-herald',
  appHostSlot: 'app-t1-7',
  slug: 'the-herald',
  hostnames: ['the-herald.sites.publicpress.co.uk'],
  mail: false,
  backups: true,
  mediaMode: 's3',
  imageDigest: `sha256:${'a'.repeat(64)}`,
};

const CUSTOMER: CustomerStack = {
  size: 'standard',
  databaseHost: '10.20.1.200',
  databasePort: 3306,
  s3Region: 'hel1',
  s3Endpoint: 'https://hel1.your-objectstorage.com',
};

const readerOf = (...rows: RegisterEntry[]): TenantRegisterReader => ({
  read: async (tenantId) => rows.find((r) => r.tenantId === tenantId),
});

/** The file-based inputs stand-in: secrets, the deploy key and the delivery notice, and nothing else. */
function filesStub(): { inputs: TenantEntryInputs; delivered: string[] } {
  const delivered: string[] = [];
  const inputs: TenantEntryInputs = {
    secrets: async () => ({ template: 'GHOST_DB_PASSWORD=\n', values: { GHOST_OWNER_EMAIL: 'x' } }),
    deployKey: async () => 'ssh-ed25519 AAAAFILE',
    delivered: async (request) => {
      delivered.push(request.key);
    },
    stack: () => Promise.reject(new Error('the file stack is never used with the database')),
    owner: () => Promise.reject(new Error('the file owner is never used with the database')),
  };
  return { inputs, delivered };
}

/** A step request for a tenant: its key is `TENANT/STEP`, its inputs carry the slot the plan made. */
const requestFor = (
  row: RegisterEntry,
  id: string,
  inputs: Record<string, unknown> = { slot: row.appHostSlot }
): StepRequest =>
  ({
    key: `${row.tenantId}/${id}`,
    id,
    inputs,
    idempotencyKey: `${row.tenantId}/${id}@test`,
    attempt: 1,
  }) as unknown as StepRequest;

const CLAIM = { uid: 30000, portA: 40000, portB: 40001, portHealth: 40002 };

const inputsFor = (...rows: RegisterEntry[]) => {
  const { inputs, delivered } = filesStub();
  return {
    inputs: new RegisterTenantEntryInputs(inputs, readerOf(...rows), CUSTOMER),
    delivered,
  };
};

describe('RegisterTenantEntryInputs: the stack comes from the customer’s own row', () => {
  it("builds the second customer's stack: its own site address, database, tenant label and bucket", async () => {
    const { inputs } = inputsFor(HERALD);
    const stack = await inputs.stack(requestFor(HERALD, 'render-compose-file'), CLAIM);

    expect(stack.size).toBe('standard');
    expect(stack.mail).toBe(false);
    const env = stack.environment;
    expect(env['url']).toBe('https://the-herald.sites.publicpress.co.uk');
    expect(env['database__connection__database']).toBe('ghost_app_t1_7');
    expect(env['database__connection__user']).toBe('ghost_app_t1_7');
    expect(env['database__connection__host']).toBe('10.20.1.200');
    expect(env['mail__from']).toBe('hello@the-herald.sites.publicpress.co.uk');
    expect(env['storage__media__metricsTenant']).toBe('app-t1-7');
    expect(env['storage__media__wrappedConfig__bucket']).toBe('branchleft-media-herald');
  });

  it('names the same database the db host creates for the same slot', async () => {
    const { inputs } = inputsFor(HERALD);
    const stack = await inputs.stack(requestFor(HERALD, 'render-compose-file'), CLAIM);

    const created: string[] = [];
    const handOver: DatabaseHandOver = {
      has: async () => false,
      store: async (slot) => {
        created.push(slot);
      },
      read: async () => undefined,
      discard: async () => undefined,
    };
    const dbHost = new DbEntryHost({
      transport: {
        send: async () => ({
          code: 0,
          stdout: `database=${databaseNameOf('app-t1-7')}\nuser=${databaseNameOf('app-t1-7')}@%\npassword=PASSWORD_PLACEHOLDER_0123456789\n`,
          stderr: '',
        }),
      },
      handOver,
    });
    await dbHost.run(requestFor(HERALD, 'create-database', { slot: 'app-t1-7' }));

    expect(created).toEqual(['app-t1-7']);
    expect(stack.environment['database__connection__database']).toBe(databaseNameOf('app-t1-7'));
    expect(stack.environment['database__connection__database']).toBe('ghost_app_t1_7');
  });

  it('gives two customers in the register their own database names', async () => {
    const TEST_TENANT: RegisterEntry = {
      ...HERALD,
      tenantId: '33333333-3333-4333-8333-333333333333',
      appHostSlot: 'app-t1-3',
      slug: 'test-tenant',
      hostnames: ['test-tenant.sites.publicpress.co.uk'],
      mediaFolder: 'test-media',
      mediaBucket: 'branchleft-media-test',
    };
    const { inputs } = inputsFor(HERALD, TEST_TENANT);

    const herald = await inputs.stack(requestFor(HERALD, 'render-compose-file'), CLAIM);
    const test = await inputs.stack(
      requestFor(TEST_TENANT, 'render-compose-file', { slot: 'app-t1-3' }),
      CLAIM
    );
    expect(herald.environment['database__connection__database']).toBe('ghost_app_t1_7');
    expect(test.environment['database__connection__database']).toBe('ghost_app_t1_3');
    expect(herald.environment['url']).not.toBe(test.environment['url']);
  });

  it('refuses a row with mail on and gateway media, naming both fields and sending nothing', async () => {
    const row: RegisterEntry = { ...HERALD, mail: true, mediaMode: 'gateway' };
    const { inputs } = inputsFor(row);
    const attempt = inputs.stack(requestFor(row, 'render-compose-file'), CLAIM);

    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/mail/);
    await expect(attempt).rejects.toThrow(/mediaMode/);
  });

  it('refuses a row with no host name, or more than one, by name', async () => {
    for (const hostnames of [[], ['one.sites.publicpress.co.uk', 'two.example.invalid']]) {
      const row = { ...HERALD, hostnames };
      const { inputs } = inputsFor(row);
      await expect(inputs.stack(requestFor(row, 'render-compose-file'), CLAIM)).rejects.toThrow(
        /exactly one host name/
      );
    }
  });

  it('refuses a row whose slot is not the step’s slot, and a tenant with no row', async () => {
    const { inputs } = inputsFor(HERALD);
    await expect(
      inputs.stack(requestFor(HERALD, 'render-compose-file', { slot: 'app-t1-8' }), CLAIM)
    ).rejects.toThrow(/slot is not the slot the step acts on/);

    const stranger = { ...HERALD, tenantId: '44444444-4444-4444-8444-444444444444' };
    await expect(inputs.stack(requestFor(stranger, 'render-compose-file'), CLAIM)).rejects.toThrow(
      /no register row/
    );
  });
});

describe('RegisterTenantEntryInputs: the owner and the file-based inputs', () => {
  it('names the owner for the customer’s slug, colour a, at the same site address', async () => {
    const { inputs } = inputsFor(HERALD);
    await expect(inputs.owner(requestFor(HERALD, 'create-owner-account'))).resolves.toEqual({
      colour: 'a',
      name: 'the-herald',
      siteTitle: 'the-herald',
      siteUrl: 'https://the-herald.sites.publicpress.co.uk',
    });
  });

  it('refuses an owner for a row with no slug, by name', async () => {
    const { slug: _omit, ...noSlug } = HERALD;
    const { inputs } = inputsFor(noSlug as RegisterEntry);
    await expect(
      inputs.owner(requestFor(noSlug as RegisterEntry, 'create-owner-account'))
    ).rejects.toThrow(/no slug/);
  });

  it('takes the secrets, the deploy key and the delivery notice from the file-based inputs', async () => {
    const { inputs, delivered } = inputsFor(HERALD);
    const request = requestFor(HERALD, 'render-host-secrets');

    expect(await inputs.secrets(request)).toEqual({
      template: 'GHOST_DB_PASSWORD=\n',
      values: { GHOST_OWNER_EMAIL: 'x' },
    });
    expect(await inputs.deployKey(request)).toBe('ssh-ed25519 AAAAFILE');
    await inputs.delivered?.(request);
    expect(delivered).toEqual([request.key]);
  });
});
