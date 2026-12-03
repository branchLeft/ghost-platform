import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FileOwnerAddresses,
  GeneratedTenantEntryInputs,
  type StepRequest,
  type TenantEntryInputs,
} from '../../src/index.js';
import { Workdir } from '../support/workdir.js';

let work: Workdir;
beforeEach(async () => {
  work = await Workdir.create();
});
afterEach(async () => {
  await work.remove();
});

// A tenant id as the plan makes it: the step key is `TENANT/STEP`.
const TENANT = '0b1e5d3c-7a42-4c1b-9d36-5b6f1d2e8a90';
const OTHER = '9c2d4e6f-1a3b-4c5d-8e7f-0a1b2c3d4e5f';
const SLOT = 'acme-blog';
const RECORDED = 'recorded.owner@example.invalid';
const PINNED = 'pinned.owner@example.invalid';
const TEMPLATE = 'GHOST_DB_PASSWORD=\nGHOST_OWNER_EMAIL=\n';

const step = (id: StepRequest['id'] = 'render-host-secrets', tenant = TENANT): StepRequest => ({
  key: `${tenant}/${id}`,
  id,
  idempotencyKey: 'k@d',
  inputs: { slot: SLOT },
});

const record = (...entries: Array<[string, string]>): unknown => ({
  owners: entries.map(([tenantId, address]) => ({ tenantId, address })),
});

const ownersAt = async (value: unknown, mode = 0o600): Promise<FileOwnerAddresses> =>
  new FileOwnerAddresses(await work.json('owners.json', value, mode));

describe('FileOwnerAddresses', () => {
  it('returns the address recorded for the step’s own tenant, and undefined for one with none', async () => {
    const owners = await ownersAt(
      record([OTHER, 'someone.else@example.invalid'], [TENANT, RECORDED])
    );
    expect(await owners.find(step())).toBe(RECORDED);
    expect(
      await owners.find(step('render-host-secrets', 'a-tenant-with-no-entry'))
    ).toBeUndefined();
  });

  it('refuses a malformed file, a tenant twice, and an address that is not one plain address, naming no address', async () => {
    const refused = async (value: unknown, pattern: RegExp): Promise<void> => {
      const error = await (await ownersAt(value)).find(step()).then(
        () => new Error('accepted'),
        (e: unknown) => e as Error
      );
      expect(error.message).toMatch(pattern);
      expect(error.message).not.toContain('@');
    };
    await refused({}, /no "owners" list/);
    await refused({ owners: [{ tenantId: TENANT }] }, /an entry in it is malformed/);
    await refused(
      { owners: [{ tenantId: OTHER, address: RECORDED, extra: 'x' }] },
      /an entry in it is malformed/
    );
    await refused(record([TENANT, RECORDED], [TENANT, RECORDED]), /a tenant appears twice/);
    for (const bad of [
      'two@example.invalid,three@example.invalid',
      'Name <owner@example.invalid>',
      'owner@example.invalid\nBcc: x@example.invalid',
      'no-at-sign.example.invalid',
      '',
    ]) {
      await refused(record([TENANT, bad]), /is not one plain address/);
    }
  });

  it('checks every entry, so a duplicate or bad address on another tenant’s entry is refused too', async () => {
    const refusedFor = async (value: unknown, pattern: RegExp): Promise<void> => {
      const error = await (await ownersAt(value)).find(step()).then(
        () => new Error('accepted'),
        (e: unknown) => e as Error
      );
      expect(error.message).toMatch(pattern);
      expect(error.message).not.toContain('@');
    };
    await refusedFor(
      record([OTHER, RECORDED], [OTHER, RECORDED], [TENANT, RECORDED]),
      /a tenant appears twice/
    );
    await refusedFor(
      record([OTHER, 'two@example.invalid,three@example.invalid'], [TENANT, RECORDED]),
      /is not one plain address/
    );
    await refusedFor(
      record([OTHER, 'Name <owner@example.invalid>'], [TENANT, RECORDED]),
      /is not one plain address/
    );
  });

  it('refuses a step whose key does not name its tenant', async () => {
    const owners = await ownersAt(record([TENANT, RECORDED]));
    await expect(owners.find({ ...step(), key: 'k' })).rejects.toThrow(/no tenant to act for/);
    await expect(owners.find({ ...step(), key: `${TENANT}/create-owner-account` })).rejects.toThrow(
      /no tenant to act for/
    );
  });

  it('refuses a file others can read or write, a user that may not own it, and a missing file', async () => {
    for (const mode of [0o604, 0o620, 0o666]) {
      await expect((await ownersAt(record([TENANT, RECORDED]), mode)).find(step())).rejects.toThrow(
        /its mode lets other users/
      );
    }
    const path = await work.json('owners.json', record([TENANT, RECORDED]));
    const stranger = (process.getuid?.() ?? 0) + 4242;
    await expect(new FileOwnerAddresses(path, [stranger]).find(step())).rejects.toThrow(
      /may not own it/
    );
    await expect(new FileOwnerAddresses(work.path('absent.json')).find(step())).rejects.toThrow(
      /cannot be opened/
    );
  });
});

describe('GeneratedTenantEntryInputs: where the owner address comes from', () => {
  const hand = {
    has: () => Promise.resolve(true),
    store: () => Promise.resolve(),
    read: () => Promise.resolve('a-database-password-of-sufficient-length'),
    discard: () => Promise.resolve(),
  };
  const base = (literals: Record<string, string>, template = TEMPLATE): TenantEntryInputs => ({
    secrets: () => Promise.resolve({ template, values: literals }),
    stack: () => Promise.reject(new Error('not reached')),
    deployKey: () => Promise.reject(new Error('not reached')),
    owner: () => Promise.reject(new Error('not reached')),
  });
  const generated = (inputs: TenantEntryInputs, owners?: FileOwnerAddresses) =>
    new GeneratedTenantEntryInputs(inputs, hand, () => 'r', owners);

  it('uses the record for a tenant the secrets file does not pin', async () => {
    const owners = await ownersAt(record([TENANT, RECORDED]));
    const { values } = await generated(base({}), owners).secrets(step());
    expect(values['GHOST_OWNER_EMAIL']).toBe(RECORDED);
  });

  it('lets a literal in the secrets file win, so a pinned slot is never moved by the record', async () => {
    const owners = await ownersAt(record([TENANT, RECORDED]));
    const { values } = await generated(base({ GHOST_OWNER_EMAIL: PINNED }), owners).secrets(step());
    expect(values['GHOST_OWNER_EMAIL']).toBe(PINNED);
  });

  it('stops permanently, naming the slot and no address, when neither has one', async () => {
    const owners = await ownersAt(record([OTHER, 'someone.else@example.invalid']));
    await expect(generated(base({}), owners).secrets(step())).rejects.toThrow(
      /no value for GHOST_OWNER_EMAIL for slot acme-blog/
    );
    await expect(generated(base({})).secrets(step())).rejects.toThrow(
      /no value for GHOST_OWNER_EMAIL/
    );
  });

  it('never reads the record for a template that does not name the key', async () => {
    const unread = { find: () => Promise.reject(new Error('read')) };
    const { values } = await new GeneratedTenantEntryInputs(
      base({}, 'GHOST_DB_PASSWORD=\n'),
      hand,
      () => 'r',
      unread
    ).secrets(step());
    expect(Object.keys(values)).toEqual(['GHOST_DB_PASSWORD']);
  });
});
