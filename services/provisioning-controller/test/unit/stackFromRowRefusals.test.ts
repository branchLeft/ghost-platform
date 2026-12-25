import { describe, expect, it } from 'vitest';
import type { RegisterEntry } from '../../src/ports.js';
import { stackFromRow, type Refusal, type StackFacts } from '../../src/stackFromRow.js';

const ROW: RegisterEntry = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  mediaFolder: 'tenant-folder',
  stateFolder: '0123456789abcdef01234567',
  mediaBucket: 'media-bucket',
  appHostSlot: 'slot-one',
  hostnames: [],
  mail: false,
  backups: false,
  mediaMode: 's3',
};

/** The facts every row of this register needs; the gateway and media ones are optional. */
type CoreFact =
  | 'size'
  | 'siteUrl'
  | 'databaseHost'
  | 'databasePort'
  | 'databaseName'
  | 'databaseUser'
  | 's3Region'
  | 's3Endpoint'
  | 'mailFrom';

const FACTS: StackFacts & Required<Pick<StackFacts, CoreFact>> = {
  size: 'small',
  siteUrl: 'https://site.example.test',
  databaseHost: '192.0.2.10',
  databasePort: 3306,
  databaseName: 'ghost_tenant',
  databaseUser: 'ghost_tenant',
  s3Region: 'region-1',
  s3Endpoint: 'https://objects.example.test',
  mailFrom: 'hello@site.example.test',
};

/** The refusals of a row and facts that must not build, failing the test when they do build. */
function refusalsOf(row: RegisterEntry, facts: StackFacts): readonly Refusal[] {
  const result = stackFromRow(row, facts);
  if (result.ok) throw new Error('a stack entry was built');
  return result.refusals;
}

describe('stackFromRow names what it cannot build, and builds nothing', () => {
  it('builds the control case, so each refusal below is the one field changed', () => {
    const result = stackFromRow(ROW, FACTS);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entry.size).toBe('small');
  });

  const factReasons: Record<CoreFact, string> = {
    size: 'the stack size is not in the register',
    siteUrl: 'the site address is not in the register',
    databaseHost: 'the database host is not in the register',
    databasePort: 'the database port is not in the register',
    databaseName: 'the database name is not in the register',
    databaseUser: 'the database user is not in the register',
    s3Region: 'the object storage region is not in the register',
    s3Endpoint: 'the object storage endpoint is not in the register',
    mailFrom: 'the sender address is not in the register',
  };
  for (const [name, reason] of Object.entries(factReasons) as [CoreFact, string][]) {
    it(`refuses a missing facts.${name} alone, by name, and never defaults it`, () => {
      expect(refusalsOf(ROW, { ...FACTS, [name]: undefined })).toEqual([
        { field: `facts.${name}`, reason },
      ]);
    });
  }

  for (const name of [
    'siteUrl',
    'databaseHost',
    'databaseName',
    'databaseUser',
    's3Region',
    's3Endpoint',
    'mailFrom',
  ] as const) {
    it(`refuses an empty facts.${name} as it does a missing one`, () => {
      expect(refusalsOf(ROW, { ...FACTS, [name]: '' })).toEqual([
        { field: `facts.${name}`, reason: factReasons[name] },
      ]);
    });
  }

  it('refuses a stack size that is not a known size', () => {
    const facts = { ...FACTS, size: 'huge' } as unknown as StackFacts;
    expect(refusalsOf(ROW, facts)).toEqual([
      { field: 'facts.size', reason: 'the stack size is not a known size' },
    ]);
  });

  it('accepts each known stack size and carries it into the entry', () => {
    for (const size of ['small', 'standard', 'large'] as const) {
      const result = stackFromRow(ROW, { ...FACTS, size });
      expect(result.ok && result.entry.size).toBe(size);
    }
  });

  it('refuses a row with no media mode, apart from one with a mode that is not built', () => {
    const { mediaMode: _absent, ...noMode } = ROW;
    expect(refusalsOf(noMode, FACTS)).toEqual([
      { field: 'mediaMode', reason: 'the register row holds no media mode' },
    ]);
    const unbuiltMode = 'local' as unknown as RegisterEntry['mediaMode'];
    expect(refusalsOf({ ...ROW, mediaMode: unbuiltMode }, FACTS)).toEqual([
      { field: 'mediaMode', reason: 'media mode "local" is not built yet (s3 and gateway are)' },
    ]);
  });

  it('refuses a row with no mail switch, apart from one that sends mail', () => {
    const { mail: _absent, ...noMail } = ROW;
    expect(refusalsOf(noMail, FACTS)).toEqual([
      { field: 'mail', reason: 'the register row holds no mail switch' },
    ]);
    expect(stackFromRow({ ...ROW, mail: true }, FACTS).ok).toBe(true);
    const pathFacts = { ...FACTS, siteUrl: 'https://site.example.test/blog' };
    expect(refusalsOf({ ...ROW, mail: true }, pathFacts)).toEqual([
      { field: 'facts.siteUrl', reason: 'the site address is not an https address with no path' },
    ]);
  });

  it('refuses an empty media folder and an empty media bucket, each by name', () => {
    expect(refusalsOf({ ...ROW, mediaFolder: '' }, FACTS)).toEqual([
      { field: 'mediaFolder', reason: 'the register row holds no media folder' },
    ]);
    expect(refusalsOf({ ...ROW, mediaBucket: '' }, FACTS)).toEqual([
      { field: 'mediaBucket', reason: 'the register row holds no media bucket' },
    ]);
  });

  it('builds a row whose one connected domain is the site address host, and refuses any other', () => {
    expect(stackFromRow({ ...ROW, hostnames: ['site.example.test'] }, FACTS).ok).toBe(true);
    expect(refusalsOf({ ...ROW, hostnames: ['other.example.test'] }, FACTS)).toEqual([
      {
        field: 'hostnames',
        reason: 'the connected domain is not the host the site address names',
      },
    ]);
    expect(
      refusalsOf({ ...ROW, hostnames: ['site.example.test', 'other.example.test'] }, FACTS)
    ).toEqual([
      { field: 'hostnames', reason: 'more than one connected domain is not built yet' },
    ]);
  });

  it('names every field at once when nothing is supplied, in one answer', () => {
    const { mail: _mail, mediaMode: _mode, ...bare } = ROW;
    const refusals = refusalsOf({ ...bare, mediaFolder: '', mediaBucket: '' }, {});
    expect(refusals.map((r) => r.field)).toEqual([
      'mail',
      'mediaMode',
      'mediaFolder',
      'mediaBucket',
      ...Object.keys(factReasons).map((name) => `facts.${name}`),
    ]);
  });
});
