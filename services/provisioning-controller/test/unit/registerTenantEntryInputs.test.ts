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
import { templateFor } from '../../src/registerTenantEntryInputs.js';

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

// The same deployment with the gateway facts a gateway row needs.
const GATEWAY_CUSTOMER: CustomerStack = {
  ...CUSTOMER,
  gatewayAddress: 'https://gateway.example.test',
  gatewayRegion: 'gateway-region',
  mediaAddress: 'https://media.example.test',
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

const inputsFor = (...rows: RegisterEntry[]) => inputsWith(CUSTOMER, ...rows);

function inputsWith(customer: CustomerStack, ...rows: RegisterEntry[]) {
  const { inputs, delivered } = filesStub();
  return {
    inputs: new RegisterTenantEntryInputs(inputs, readerOf(...rows), customer),
    delivered,
  };
}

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

  it('refuses a gateway row whose gateway facts are not configured, naming each, and sends nothing', async () => {
    const row: RegisterEntry = {
      ...HERALD,
      mail: true,
      mediaMode: 'gateway',
      mediaBucket: 'hel1-shard-01',
    };
    const { inputs } = inputsFor(row);
    const attempt = inputs.stack(requestFor(row, 'render-compose-file'), CLAIM);

    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/facts\.gatewayAddress/);
    await expect(attempt).rejects.toThrow(/facts\.gatewayRegion/);
    await expect(attempt).rejects.toThrow(/facts\.mediaAddress/);
  });

  it('builds a mail-on gateway row: its own sender and sign-in, and its media through the gateway', async () => {
    const row: RegisterEntry = {
      ...HERALD,
      mail: true,
      mediaMode: 'gateway',
      mediaBucket: 'hel1-shard-01',
    };
    const { inputs } = inputsWith(GATEWAY_CUSTOMER, row);
    const stack = await inputs.stack(requestFor(row, 'render-compose-file'), CLAIM);

    expect(stack.mail).toBe(true);
    const env = stack.environment;
    expect(env['mail__from']).toBe('hello@the-herald.sites.publicpress.co.uk');
    expect(env['mail__options__auth__user']).toBe('the-herald.sites.publicpress.co.uk');
    expect(env['bulkEmail__mailgun__domain']).toBe('the-herald.sites.publicpress.co.uk');
    expect(env['storage__media__wrappedConfig__endpoint']).toBe('https://gateway.example.test');
    expect(env['storage__media__wrappedConfig__cdnUrl']).toBe('https://media.example.test');
    expect(env['storage__media__wrappedConfig__tenantPrefix']).toBe('herald-media-opaque');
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
  it('refuses a title for a sign-up row with no publication name: no slug stands in as a placeholder title', async () => {
    const { inputs } = inputsFor(HERALD);
    await expect(inputs.owner(requestFor(HERALD, 'create-owner-account'))).rejects.toThrow(
      /no publication name/
    );
  });

  it('does not refuse a promoted trial whose register row holds no publication name', async () => {
    const row: RegisterEntry = { ...HERALD, fromTrial: true };
    const { inputs } = inputsFor(row);
    await expect(inputs.owner(requestFor(row, 'create-owner-account'))).resolves.toMatchObject({
      colour: 'a',
      name: 'the-herald',
      siteTitle: 'the-herald',
    });
  });

  it('titles a promoted trial with the publication name its row holds, not the slug', async () => {
    const row: RegisterEntry = { ...HERALD, fromTrial: true, publicationName: 'The Herald' };
    const { inputs } = inputsFor(row);
    await expect(inputs.owner(requestFor(row, 'create-owner-account'))).resolves.toMatchObject({
      colour: 'a',
      name: 'the-herald',
      siteTitle: 'The Herald',
    });
  });

  it('titles the site with the customer’s publication name and passes their tagline', async () => {
    const row: RegisterEntry = {
      ...HERALD,
      publicationName: 'PLACEHOLDER Hérald',
      tagline: 'PLACEHOLDER line',
    };
    const { inputs } = inputsFor(row);
    await expect(inputs.owner(requestFor(row, 'create-owner-account'))).resolves.toEqual({
      colour: 'a',
      name: 'the-herald',
      siteTitle: 'PLACEHOLDER Hérald',
      tagline: 'PLACEHOLDER line',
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

  it('takes the values and the deploy key from the file-based inputs, and the storage pair the row uses in the template', async () => {
    const { inputs, delivered } = inputsFor(HERALD);
    const request = requestFor(HERALD, 'render-host-secrets');

    expect(await inputs.secrets(request)).toEqual({
      template: 'GHOST_DB_PASSWORD=\nGHOST_S3_ACCESS_KEY_ID=\nGHOST_S3_SECRET_ACCESS_KEY=\n',
      values: { GHOST_OWNER_EMAIL: 'x' },
    });
    expect(await inputs.deployKey(request)).toBe('ssh-ed25519 AAAAFILE');
    await inputs.delivered?.(request);
    expect(delivered).toEqual([request.key]);
  });

  it('names the gateway pair and the bulk key in a mail-on gateway row’s template, and no shared-store key', async () => {
    const row: RegisterEntry = {
      ...HERALD,
      mail: true,
      mediaMode: 'gateway',
      mediaBucket: 'hel1-shard-01',
    };
    const { inputs } = inputsWith(GATEWAY_CUSTOMER, row);
    const { template } = await inputs.secrets(requestFor(row, 'render-host-secrets'));

    expect(template).toBe(
      'GHOST_DB_PASSWORD=\nGHOST_STORAGE_GATEWAY_KEY_ID=\nGHOST_STORAGE_GATEWAY_SECRET=\nGHOST_BULK_EMAIL_API_KEY=\n'
    );
  });
});

describe('templateFor: the storage pair follows the media mode', () => {
  const BOTH_PAIRS =
    'GHOST_DB_PASSWORD=\nGHOST_S3_ACCESS_KEY_ID=\nGHOST_S3_SECRET_ACCESS_KEY=\nGHOST_OWNER_EMAIL=\n';

  it('drops the shared-store pair for a gateway row and keeps the rest in order', () => {
    expect(templateFor(BOTH_PAIRS, { mediaMode: 'gateway', mail: false })).toBe(
      'GHOST_DB_PASSWORD=\nGHOST_OWNER_EMAIL=\nGHOST_STORAGE_GATEWAY_KEY_ID=\nGHOST_STORAGE_GATEWAY_SECRET=\n'
    );
  });

  it('keeps an s3 row’s template as it is when the pair is already named', () => {
    const s3Only = 'GHOST_DB_PASSWORD=\nGHOST_S3_ACCESS_KEY_ID=\nGHOST_S3_SECRET_ACCESS_KEY=\n';
    expect(templateFor(s3Only, { mediaMode: 's3', mail: false })).toBe(s3Only);
  });

  it('names the bulk key for a mail-on row and leaves a mode it does not build alone', () => {
    expect(templateFor('GHOST_DB_PASSWORD=\n', { mediaMode: 's3', mail: true })).toBe(
      'GHOST_DB_PASSWORD=\nGHOST_S3_ACCESS_KEY_ID=\nGHOST_S3_SECRET_ACCESS_KEY=\nGHOST_BULK_EMAIL_API_KEY=\n'
    );
    // A media mode this builder does not build, cast past the type that names two.
    expect(templateFor(BOTH_PAIRS, { mediaMode: 'local' as 's3', mail: false })).toBe(BOTH_PAIRS);
  });
});
