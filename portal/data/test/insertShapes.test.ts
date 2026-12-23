import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it } from 'vitest';
import { manifest } from '../provision/manifest.js';
import {
  demoStateEventInsert,
  hostnameRegisterInsert,
  hostnameRetirementInsert,
} from '../src/provisioner/insertShapes.js';
import { approvalInsert } from '../src/owner/insertShapes.js';
import { demoUpgradeHoldInsert } from '../src/upgradeHold.js';
import {
  approval,
  demoStateEvent,
  demoUpgradeHold,
  hostnameRegister,
  hostnameRetirement,
} from '../src/schema.js';

// The provisioner inserts through narrowed table shapes because the role holds
// INSERT by column. A shape that drifted from the schema or from the manifest's
// grant would fail only against a server, so it is held to both here.

const CASES = [
  ['portal.demo_state_event', demoStateEvent, demoStateEventInsert, 'recorded_at'],
  ['portal.hostname_register', hostnameRegister, hostnameRegisterInsert, 'allocated_at'],
  ['portal.hostname_retirement', hostnameRetirement, hostnameRetirementInsert, 'retired_at'],
] as const;

const names = (table: Parameters<typeof getTableColumns>[0]): string[] =>
  Object.values(getTableColumns(table))
    .map((column) => column.name)
    .sort();

describe.each(CASES)('the insert shape of %s', (identity, table, shape, stamp) => {
  it('is the schema table without its database-set stamp, and the stamp has a default', () => {
    expect(names(shape)).toEqual(names(table).filter((name) => name !== stamp));
    const stamped = Object.values(getTableColumns(table)).find((column) => column.name === stamp)!;
    expect(stamped.hasDefault).toBe(true);
  });

  it('is exactly the columns the manifest grants the provisioner INSERT on', () => {
    const grants = manifest(17, 'portal')
      .find((object) => object.identity === identity)!
      .grants.filter(
        (grant) => grant.grantee === 'provisionerRole' && grant.privileges.includes('INSERT')
      );
    expect(grants).toHaveLength(1);
    expect([...grants[0]!.columns!].sort()).toEqual(names(shape));
  });
});

describe('the statements the provisioner writes', () => {
  const db = drizzle.mock();

  it('never name a stamp, not even to write its DEFAULT', () => {
    const statements = [
      db.insert(demoStateEventInsert).values({ demoId: 'a', sequence: 1, toState: 'VERIFIED' }),
      db.insert(hostnameRegisterInsert).values({ label: 'a', demoId: 'b' }),
      db.insert(hostnameRetirementInsert).values({ label: 'a' }),
    ].map((statement) => statement.toSQL().sql);
    for (const text of statements) {
      expect(text).not.toMatch(/recorded_at|allocated_at|retired_at/);
    }
  });

  it('would name it if the full schema table were used, which is why the shapes exist', () => {
    const text = db.insert(hostnameRegister).values({ label: 'a', demoId: 'b' }).toSQL().sql;
    expect(text).toMatch(/allocated_at/);
  });
});

// The owner role inserts approvals the same way: INSERT on the four data
// columns, so the two audit columns come from their defaults.
describe('the insert shape of portal.approval', () => {
  const audit = ['recorded_at', 'recorded_by_login'];

  it('is the schema table without its two audit columns, and both have a default', () => {
    expect(names(approvalInsert)).toEqual(names(approval).filter((name) => !audit.includes(name)));
    for (const column of Object.values(getTableColumns(approval))) {
      if (audit.includes(column.name)) expect(column.hasDefault).toBe(true);
    }
  });

  it('is exactly the columns the manifest grants the owner INSERT on', () => {
    const grants = manifest(17, 'portal')
      .find((object) => object.identity === 'portal.approval')!
      .grants.filter(
        (grant) => grant.grantee === 'ownerRole' && grant.privileges.includes('INSERT')
      );
    expect(grants).toHaveLength(1);
    expect([...grants[0]!.columns!].sort()).toEqual(names(approvalInsert));
  });

  it('writes neither audit column, not even its DEFAULT', () => {
    const text = drizzle
      .mock()
      .insert(approvalInsert)
      .values({ approvalId: 'a', tenantId: 'b', approvedAt: new Date(0), scopes: ['setup'] })
      .toSQL().sql;
    expect(text).not.toMatch(/recorded_at|recorded_by_login/);
  });
});

// The tenant role writes the upgrade hold: six columns of INSERT, and the stamp
// `recorded_at` is the database's. The shape carries exactly those six.
describe('the insert shape of portal.demo_upgrade_hold', () => {
  it('is the schema table without its database-set stamp, and the stamp has a default', () => {
    expect(names(demoUpgradeHoldInsert)).toEqual(
      names(demoUpgradeHold).filter((name) => name !== 'recorded_at')
    );
    const stamped = Object.values(getTableColumns(demoUpgradeHold)).find(
      (column) => column.name === 'recorded_at'
    )!;
    expect(stamped.hasDefault).toBe(true);
  });

  it('is exactly the columns the manifest grants the tenant role INSERT on', () => {
    const grants = manifest(17, 'portal')
      .find((object) => object.identity === 'portal.demo_upgrade_hold')!
      .grants.filter(
        (grant) => grant.grantee === 'tenantRole' && grant.privileges.includes('INSERT')
      );
    expect(grants).toHaveLength(1);
    expect([...grants[0]!.columns!].sort()).toEqual(names(demoUpgradeHoldInsert));
  });

  it('never names recorded_at, not even to write its DEFAULT', () => {
    const text = drizzle
      .mock()
      .insert(demoUpgradeHoldInsert)
      .values({ holdId: 'a', demoId: 'b', tenantId: 'c', kind: 'held' })
      .toSQL().sql;
    expect(text).not.toMatch(/recorded_at/);
  });
});
