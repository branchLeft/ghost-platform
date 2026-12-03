import { describe, expect, it } from 'vitest';

import {
  assertEstateProject,
  checkEstateResults,
  foreignSightings,
  mailProjectServersIn,
} from './projectGuard';

describe('mailProjectServersIn', () => {
  it('finds the sentinel among other servers', () => {
    expect(mailProjectServersIn(['edge1', 'mx1', 'db1'])).toEqual(['mx1']);
  });

  it('returns nothing for an estate-shaped inventory', () => {
    expect(mailProjectServersIn(['edge1', 'app1', 'db1'])).toEqual([]);
  });
});

describe('assertEstateProject', () => {
  it('passes an empty project — the estate before its first apply', () => {
    expect(() => assertEstateProject([])).not.toThrow();
  });

  it('passes a project holding only estate hosts', () => {
    expect(() => assertEstateProject(['edge1', 'app1', 'db1'])).not.toThrow();
  });

  it('throws when the mail sentinel is visible', () => {
    expect(() => assertEstateProject(['mx1'])).toThrowError(/mail project/);
  });

  it('throws when a tenants-project server is visible', () => {
    expect(() => assertEstateProject(['edge-t'])).toThrowError(/tenants project/);
  });

  it('names only the sentinel it matched, never the rest of the inventory', () => {
    try {
      assertEstateProject(['mx1', 'some-secret-host']);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as Error).message).toContain('mx1');
      expect((error as Error).message).not.toContain('some-secret-host');
    }
  });
});

describe('foreignSightings', () => {
  it('refuses another project marker even when no server is visible', () => {
    expect(foreignSightings('org', { servers: [], firewalls: ['project-marker-tenants'] })).toEqual(
      [{ project: 'tenants', name: 'project-marker-tenants' }]
    );
  });

  it('does not match a server name by substring', () => {
    expect(foreignSightings('org', { servers: ['mx10'] })).toEqual([]);
  });

  it('ignores the estate project own marker', () => {
    expect(foreignSightings('org', { servers: [], firewalls: ['project-marker-org'] })).toEqual([]);
  });
});

describe('checkEstateResults', () => {
  // The shape-reading is the part only exercised against a live account
  // otherwise; a wrong field name here reads as a guard that passes
  // everything.
  it('reads names from the data-source shapes and applies the assertion', () => {
    expect(
      checkEstateResults({ servers: [{ name: 'edge1' }] }, { firewalls: [{ name: 'x' }] })
    ).toBe(true);
    expect(() =>
      checkEstateResults({ servers: [{ name: 'mx1' }] }, { firewalls: [] })
    ).toThrowError(/mail project/);
  });

  it('refuses a token whose firewalls show the tenants marker', () => {
    expect(() =>
      checkEstateResults(
        { servers: [{ name: 'app1' }] },
        { firewalls: [{ name: 'project-marker-tenants' }] }
      )
    ).toThrowError(/tenants project/);
  });
});
