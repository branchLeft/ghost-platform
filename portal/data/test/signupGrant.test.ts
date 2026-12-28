import { describe, expect, it } from 'vitest';
import {
  manifest,
  grantsAt,
  principalNames,
  type ManifestObject,
  type Principal,
} from '../provision/manifest.js';
import { catchUpGrantStatements, grantStatements, ident } from '../provision/provision.js';

// The one grant that lets the front door's login start a sign-up. It is the
// function's whole ACL beyond the owner's, given to the prospect role alone, and
// it is part of the entry for migration 0029, so it is applied when that migration
// creates the function and never before.

const MIGRATION = '0029_tenant_signup';
const IDENTITY = 'portal.accept_signup(pg_catalog.text,pg_catalog.text)';
const MAJOR = 17;
const NAMES = principalNames(
  'portal_tenant_login',
  'portal_owner_login',
  'portal_provisioner_login',
  'portal_prospect_login',
  'portal_controller_login',
  'portal_documents_reader_login',
  'portal_provisioning_api_login',
  'portal_account_maker_login',
  'portal_migrator_login'
);

function acceptSignup(): ManifestObject {
  const found = manifest(MAJOR, 'portal').find((o) => o.identity === IDENTITY);
  if (found === undefined) throw new Error('accept_signup is not in the manifest');
  return found;
}

describe('the sign-up function grant', () => {
  it('gives EXECUTE to the prospect role and to no other grantee or privilege', () => {
    const object = acceptSignup();
    expect(grantsAt(object, [MIGRATION])).toEqual([
      { grantee: 'prospectRole', privileges: ['EXECUTE'] },
    ]);
    expect(object.added ?? []).toEqual([]);
  });

  it('is given by the migration that creates the function, to the prospect role alone', () => {
    const grants = grantStatements(acceptSignup(), NAMES, MAJOR).filter((s) =>
      s.startsWith('GRANT')
    );
    expect(grants).toHaveLength(1);
    const statement = grants[0] ?? '';
    expect(statement).toContain(` EXECUTE ON FUNCTION ${IDENTITY} `);
    expect(statement.endsWith(` TO ${ident(NAMES.prospectRole)}`)).toBe(true);
  });

  it('order one: the principals step runs before the migration, so nothing is granted and nothing fails', () => {
    // The function does not exist yet and the migration is not applied: catch-up
    // makes no statement for it, even for a prospect login created in this run.
    const created = new Set<Principal>(['prospectRole']);
    expect(catchUpGrantStatements(acceptSignup(), [], created, NAMES)).toEqual([]);
  });

  it('order two: a prospect login created after the migration is applied is given EXECUTE by catch-up', () => {
    const created = new Set<Principal>(['prospectRole']);
    const statements = catchUpGrantStatements(acceptSignup(), [MIGRATION], created, NAMES);
    expect(statements).toHaveLength(1);
    const statement = statements[0] ?? '';
    expect(statement).toContain(` EXECUTE ON FUNCTION ${IDENTITY} `);
    expect(statement.endsWith(` TO ${ident(NAMES.prospectRole)}`)).toBe(true);
  });

  it('a principal other than the prospect role is never given it by catch-up', () => {
    const created = new Set<Principal>([
      'tenantRole',
      'ownerRole',
      'provisionerRole',
      'controllerRole',
      'documentsReaderRole',
      'accountMakerRole',
    ]);
    expect(catchUpGrantStatements(acceptSignup(), [MIGRATION], created, NAMES)).toEqual([]);
  });
});

describe('the grant on the sign-up that takes the customer’s words', () => {
  const WITH_WORDS =
    'portal.accept_signup(pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text)';
  const SITE_WORDS = '0036_signup_site_words';
  const object = manifest(MAJOR, 'portal').find((o) => o.identity === WITH_WORDS);

  it('gives EXECUTE to the prospect role alone, by the migration that creates the function', () => {
    if (object === undefined) throw new Error('the four-argument accept_signup is not listed');
    expect(object.since).toBe(SITE_WORDS);
    expect(object.added ?? []).toEqual([]);
    const statements = grantStatements(object, NAMES, MAJOR);
    expect(statements).toHaveLength(2);
    const [taken = '', given = ''] = statements;
    expect(taken.startsWith('REVOKE ALL ')).toBe(true);
    expect(taken.endsWith(` ON FUNCTION ${WITH_WORDS} FROM PUBLIC`)).toBe(true);
    expect(given.startsWith('GRANT EXECUTE ')).toBe(true);
    expect(given.endsWith(` ON FUNCTION ${WITH_WORDS} TO ${ident(NAMES.prospectRole)}`)).toBe(true);
  });

  it('leaves the two-argument form in place for the release in service', () => {
    expect(grantsAt(acceptSignup(), [MIGRATION, SITE_WORDS])).toEqual([
      { grantee: 'prospectRole', privileges: ['EXECUTE'] },
    ]);
  });
});
