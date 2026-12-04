import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_HOST_PORT_MAX,
  APP_HOST_PORT_MIN,
  APP_HOST_UID_MIN,
  IMAGE_DIGEST_PATTERN,
  InvalidProvisioningFactError,
  MEDIA_MODES,
  OPAQUE_NAME_PATTERN,
  ProvisioningFactTakenError,
  parseAppHostPort,
  parseAppHostUid,
  parseImageDigest,
  parseMediaBucket,
  parseMediaMode,
  parseProvisioningFactsChange,
  parseStateFolder,
} from '../src/provisioningFacts.js';
import { OwnerDb } from '../src/owner/index.js';
import { SettingTenantNotRegisteredError } from '../src/tenantSettings.js';
import {
  TENANT_A,
  TENANT_B,
  createFixture,
  rejection,
  rootMessage,
  type Fixture,
} from './helpers.js';

// The register's facts for the controller: each has a validator in the code
// and a check in the table, and both are the controller's own rule.

const DIGEST = `sha256:${'b'.repeat(64)}`;
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('the validators', () => {
  it.each([
    [parseAppHostPort, [1024, 65535, 3101], [1023, 65536, 1.5, '3101', Number.NaN, null]],
    [parseAppHostUid, [1000, 2147483647], [999, 2147483648, -1, '1000']],
    [
      parseStateFolder,
      ['Kq3vTt9sZpX1', 'a', 'a.b_c-d'],
      ['', '-a', '.a', 'a b', 'a/b', 'x'.repeat(129), 1],
    ],
    [parseMediaBucket, ['media-bucket-1'], ['', '_x', 'a:b']],
    [
      parseImageDigest,
      [DIGEST],
      ['sha256:abc', `sha256:${'B'.repeat(64)}`, `sha512:${'b'.repeat(64)}`, ''],
    ],
    [parseMediaMode, ['gateway', 's3'], ['', 'GATEWAY', 'file', null]],
  ] as const)(
    '%s accepts what the controller accepts and refuses what it refuses',
    (parse, good, bad) => {
      for (const value of good)
        expect(() => (parse as (v: unknown) => unknown)(value)).not.toThrow();
      for (const value of bad) {
        expect(() => (parse as (v: unknown) => unknown)(value)).toThrow(
          InvalidProvisioningFactError
        );
      }
    }
  );

  it('a change names only what it sets, and a null clears the optional fields', () => {
    expect(parseProvisioningFactsChange({ appHostPort: 3000, mediaBucket: null })).toEqual({
      appHostPort: 3000,
      mediaBucket: null,
    });
    expect(() =>
      parseProvisioningFactsChange({ mailEnabled: 'yes' as unknown as boolean })
    ).toThrow(InvalidProvisioningFactError);
    expect(() => parseProvisioningFactsChange({ mediaMode: null as unknown as 's3' })).toThrow(
      InvalidProvisioningFactError
    );
  });
});

describe('the lists that must not drift', () => {
  const read = (relative: string): string =>
    readFileSync(
      fileURLToPath(
        new URL(`../../../services/provisioning-controller/src/${relative}`, import.meta.url)
      ),
      'utf8'
    );

  it('every rule is the controller’s own, from its validator and its ports', () => {
    const validate = read('validate.ts');
    const regex = (name: string): string => {
      const match = new RegExp(`const ${name} = /(.+)/;`).exec(validate);
      expect(match, name).not.toBeNull();
      return match![1]!;
    };
    expect(regex('OPAQUE')).toBe(OPAQUE_NAME_PATTERN);
    expect(regex('IMAGE_DIGEST')).toBe(IMAGE_DIGEST_PATTERN);
    expect(validate).toMatch(
      new RegExp(`isId\\(entry\\.appHostPort, ${APP_HOST_PORT_MIN}, MAX_PORT\\)`)
    );
    expect(validate).toMatch(new RegExp(`const MAX_PORT = ${APP_HOST_PORT_MAX};`));
    expect(validate).toMatch(
      new RegExp(`isId\\(entry\\.appHostUid, ${APP_HOST_UID_MIN}, 2 \\*\\* 31 - 1\\)`)
    );
    const modes = /MEDIA_MODES = \[([^\]]*)\] as const/.exec(read('ports.ts'));
    expect(modes).not.toBeNull();
    expect([...modes![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...MEDIA_MODES]);
  });
});

describe('the register holds them, each change recorded', () => {
  it('starts with the controller’s own defaults and everything else unset', async () => {
    expect(await owner.provisioningFactsOf(TENANT_A)).toEqual({
      appHostPort: null,
      appHostUid: null,
      stateFolder: null,
      mediaFolder: null,
      mediaBucket: null,
      imageDigest: null,
      mailEnabled: true,
      backupsEnabled: true,
      mediaMode: 'gateway',
    });
    expect(await owner.provisioningFactsOf(UNKNOWN)).toBeNull();
  });

  it('sets some and leaves the rest, and records each change under its author', async () => {
    const facts = await owner.setProvisioningFacts(
      TENANT_A,
      { appHostPort: 3101, imageDigest: DIGEST },
      'rob'
    );
    expect(facts).toMatchObject({ appHostPort: 3101, imageDigest: DIGEST, appHostUid: null });
    const history = (
      await fx.admin.query(
        `SELECT field, old_value, new_value, changed_by FROM portal.tenant_history
          WHERE tenant_id = $1 AND field IN ('app_host_port', 'image_digest') ORDER BY field`,
        [TENANT_A]
      )
    ).rows;
    expect(history).toEqual([
      { field: 'app_host_port', old_value: null, new_value: '3101', changed_by: 'rob' },
      { field: 'image_digest', old_value: null, new_value: DIGEST, changed_by: 'rob' },
    ]);
  });

  it('a tenant that is not registered is refused, and an empty change too', async () => {
    expect(
      await rejection(owner.setProvisioningFacts(UNKNOWN, { appHostPort: 3000 }, 'rob'))
    ).toBeInstanceOf(SettingTenantNotRegisteredError);
    expect(await rejection(owner.setProvisioningFacts(TENANT_A, {}, 'rob'))).toBeInstanceOf(
      InvalidProvisioningFactError
    );
  });

  it('refuses a name another tenant holds, and a port or uid another slot on the host holds', async () => {
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t1', slot: 1 }, 'rob');
    await owner.setPlacement(TENANT_B, { ring: 'demos', host: 'app-t1', slot: 2 }, 'rob');
    await owner.setProvisioningFacts(
      TENANT_A,
      { stateFolder: 'StateFolderA1', mediaFolder: 'MediaFolderA1', appHostUid: 20001 },
      'rob'
    );
    for (const change of [
      { stateFolder: 'StateFolderA1' },
      { mediaFolder: 'MediaFolderA1' },
      { appHostPort: 3101 },
      { appHostUid: 20001 },
    ]) {
      expect(await rejection(owner.setProvisioningFacts(TENANT_B, change, 'rob'))).toBeInstanceOf(
        ProvisioningFactTakenError
      );
    }
  });

  it('refuses a state folder that is the tenant’s id or its media folder', async () => {
    expect(
      await rejection(owner.setProvisioningFacts(TENANT_B, { stateFolder: TENANT_B }, 'rob'))
    ).toBeInstanceOf(InvalidProvisioningFactError);
    await owner.setProvisioningFacts(TENANT_B, { mediaFolder: 'MediaFolderB1' }, 'rob');
    expect(
      await rejection(owner.setProvisioningFacts(TENANT_B, { stateFolder: 'mediafolderb1' }, 'rob'))
    ).toBeInstanceOf(InvalidProvisioningFactError);
  });

  it.each([
    ['a port below the floor', 'app_host_port = 80', /app_host_port_range/],
    ['a uid below the floor', 'app_host_uid = 10', /app_host_uid_range/],
    ['a state folder with a slash', "state_folder = 'a/b'", /state_folder_shape/],
    ['a media bucket that starts with a dash', "media_bucket = '-x'", /media_bucket_shape/],
    ['a digest that is not sha256', "image_digest = 'latest'", /image_digest_shape/],
    ['an unknown media mode', "media_mode = 'file'", /media_mode_known/],
    ['no media mode', 'media_mode = NULL', /null value in column "media_mode"/],
    ['no mail switch', 'mail_enabled = NULL', /null value in column "mail_enabled"/],
  ])('the table refuses %s, to a statement that skips the code', async (_label, set, pattern) => {
    const error = await rejection(
      fx.admin.query(`UPDATE portal.tenant_register SET ${set} WHERE tenant_id = $1`, [TENANT_A])
    );
    expect(rootMessage(error)).toMatch(pattern);
  });

  it('the tenant role can read its own row and write none of the facts', async () => {
    const client = await fx.tenant.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_tenant');
      await client.query(`SELECT set_config('portal.tenant_id', '${TENANT_A}', true)`);
      await expect(
        client.query(
          `UPDATE portal.tenant_register SET media_mode = 's3' WHERE tenant_id = '${TENANT_A}'`
        )
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});
