import { describe, expect, it } from 'vitest';
import {
  membersNotCarried,
  type ActualMember,
  type MemberExpectation,
} from '../../src/siteImportMembers.js';

const want: MemberExpectation = {
  email: 'ana@example.test',
  comped: true,
  tier: 'Supporter',
  newsletters: ['daily', 'weekly'],
};

const arrived: ActualMember = {
  id: 'm-1',
  email: 'ana@example.test',
  comped: true,
  tiers: ['Supporter'],
  newsletters: ['daily', 'weekly'],
};

describe('membersNotCarried names what did not arrive, with counts', () => {
  it('is empty when every member arrived exactly as they left', () => {
    expect(membersNotCarried([want], [arrived])).toEqual([]);
  });

  it('counts a member who is not there at all', () => {
    expect(membersNotCarried([want], [])).toEqual(['1 missing']);
  });

  it('counts a member the bundle did not hold', () => {
    const stray = { ...arrived, id: 'm-2', email: 'stray@example.test' };
    expect(membersNotCarried([want], [arrived, stray])).toEqual(['1 not in the bundle']);
  });

  it('counts a lost complimentary status, a lost tier and a changed newsletter list', () => {
    const lost: ActualMember = { ...arrived, comped: false, tiers: [], newsletters: ['weekly'] };
    expect(membersNotCarried([want], [lost])).toEqual([
      '1 complimentary status',
      '1 tier',
      '1 newsletters',
    ]);
  });

  it('does not count a member with no tier expected, whatever tiers the site shows', () => {
    const free = { ...want, tier: null, newsletters: [] };
    expect(membersNotCarried([free], [{ ...arrived, newsletters: [] }])).toEqual([]);
  });
});
