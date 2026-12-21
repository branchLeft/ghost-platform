import { describe, expect, it } from 'vitest';
import {
  resetImport,
  ResetRefusedError,
  type ResetPorts,
  type ResetRefusal,
} from '../../src/siteImportReset.js';
import { newMarker, parseMarker, type MarkerRecord } from '../../src/siteImportMarker.js';
import { newestOf, stateLine } from '../../src/siteImportState.js';

const PROMOTION = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b';
const BASELINE = {
  posts: ['p0'],
  tags: [],
  newsletters: ['n0'],
  labels: [],
  files: ['images/a.png'],
};

function passedMarker(over: Partial<MarkerRecord> = {}): MarkerRecord {
  return {
    ...newMarker({ promotion: PROMOTION }, BASELINE),
    passed: { posts: 3, pages: 2, members: 5 },
    ...over,
  };
}

/** A site with a marker, and what the import left in it. */
class FakeSite implements ResetPorts {
  marker: MarkerRecord | undefined;
  held = { posts: 3, pages: 2, members: 5 };
  ownerSignedIn = false;
  removed: string[] = [];
  /** Throws once from the named step, as a kill would. */
  killAt: 'rows' | 'files' | 'marker' | undefined;
  constructor(marker: MarkerRecord | undefined) {
    this.marker = marker;
  }
  readMarker = () => Promise.resolve(this.marker);
  writeMarker = (record: MarkerRecord) => {
    this.marker = record;
    return Promise.resolve();
  };
  removeMarker = () => {
    if (this.killAt === 'marker') {
      this.killAt = undefined;
      return Promise.reject(new Error('killed'));
    }
    this.marker = undefined;
    return Promise.resolve();
  };
  siteState = () => Promise.resolve({ ...this.held, ownerSignedIn: this.ownerSignedIn });
  counts = () => Promise.resolve({ ...this.held });
  removeRows = () => {
    this.removed.push('rows');
    if (this.killAt === 'rows') {
      this.killAt = undefined;
      this.held = { posts: 0, pages: 2, members: 5 };
      return Promise.reject(new Error('killed'));
    }
    this.held = { posts: 0, pages: 1, members: 0 };
    return Promise.resolve();
  };
  removeFiles = () => {
    this.removed.push('files');
    if (this.killAt === 'files') {
      this.killAt = undefined;
      return Promise.reject(new Error('killed'));
    }
    return Promise.resolve();
  };
}

async function refusal(promise: Promise<unknown>): Promise<ResetRefusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ResetRefusedError) return error.reason;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('resetImport', () => {
  it('empties an earlier import of the same request that nothing has used', async () => {
    const site = new FakeSite(passedMarker());
    await resetImport(PROMOTION, site);
    expect(site.removed).toEqual(['rows', 'files']);
    expect(site.marker).toBeUndefined();
    expect(site.held).toEqual({ posts: 0, pages: 1, members: 0 });
  });

  it('takes an import that was not given a promotion, as the host checks the request itself', async () => {
    const site = new FakeSite(passedMarker({ promotion: null }));
    await resetImport(PROMOTION, site);
    expect(site.marker).toBeUndefined();
  });

  it.each([
    ['no-earlier-import', () => new FakeSite(undefined)],
    ['no-earlier-import', () => new FakeSite(passedMarker({ passed: null }))],
    ['other-request', () => new FakeSite(passedMarker({ promotion: 'another-request' }))],
    [
      'site-published',
      () => {
        const site = new FakeSite(passedMarker());
        site.ownerSignedIn = true;
        return site;
      },
    ],
    [
      'site-published',
      () => {
        const site = new FakeSite(passedMarker());
        site.held.members = 6;
        return site;
      },
    ],
  ] as const)('refuses by name %s and changes nothing', async (reason, make) => {
    const site = make();
    const before = JSON.stringify(site.marker);
    expect(await refusal(resetImport(PROMOTION, site))).toBe(reason);
    expect(site.removed).toEqual([]);
    expect(JSON.stringify(site.marker)).toBe(before);
  });

  it.each(['rows', 'files', 'marker'] as const)(
    'a kill at %s, then a second call, ends in the same clean site',
    async (killAt) => {
      const site = new FakeSite(passedMarker());
      site.killAt = killAt;
      await expect(resetImport(PROMOTION, site)).rejects.toThrow('killed');
      expect(site.marker?.resetting).toEqual({ promotion: PROMOTION });
      await expect(resetImport(PROMOTION, site)).resolves.toBeUndefined();
      expect(site.marker).toBeUndefined();
      expect(site.held).toEqual({ posts: 0, pages: 1, members: 0 });
    }
  );

  it('a resumed reset refuses when the owner has signed in since the kill, and deletes nothing', async () => {
    const site = new FakeSite(passedMarker());
    site.killAt = 'rows';
    await expect(resetImport(PROMOTION, site)).rejects.toThrow('killed');
    expect(site.marker?.resetting).toEqual({ promotion: PROMOTION });
    site.ownerSignedIn = true;
    const removedBefore = site.removed.length;
    expect(await refusal(resetImport(PROMOTION, site))).toBe('site-published');
    expect(site.removed.length).toBe(removedBefore);
    expect(site.marker?.resetting).toEqual({ promotion: PROMOTION });
  });

  it('does not let another request finish a reset that is under way', async () => {
    const site = new FakeSite(passedMarker());
    site.killAt = 'rows';
    await expect(resetImport(PROMOTION, site)).rejects.toThrow('killed');
    expect(await refusal(resetImport('another-request', site))).toBe('other-request');
  });
});

describe('the marker record', () => {
  it('reads back what was written, and takes an empty file for no record', () => {
    const record = passedMarker();
    expect(parseMarker(JSON.stringify(record))).toEqual(record);
    expect(parseMarker('')).toBeUndefined();
  });
});

describe('the site state line', () => {
  it('names counts and the newest change, with an offset the host can read', () => {
    const line = stateLine(
      { posts: 2, pages: 2, members: 1200 },
      [new Date('2026-12-20T10:00:00.000Z'), '2026-12-20 11:30:00', null, undefined],
      { tags: 'ab12' }
    );
    expect(JSON.parse(line)).toEqual({
      counts: { posts: 2, pages: 2, members: 1200 },
      newest: '2026-12-20T11:30:00.000+00:00',
      hashes: { tags: 'ab12' },
    });
    expect(line.endsWith('\n')).toBe(true);
  });

  it('gives null when nothing carries a time', () => {
    expect(newestOf([null, undefined])).toBeNull();
  });
});
