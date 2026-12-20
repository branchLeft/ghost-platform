import { describe, expect, it } from 'vitest';
import type { ContentCounts } from '../../src/bundleReader.js';
import {
  addressProblems,
  countMismatches,
  reportFor,
  runSiteImportGuard,
  SiteImportError,
  type SiteImportDeps,
  type SiteState,
} from '../../src/siteImportGuard.js';

const MEDIA = 'https://media.tenant.example';
const DEMO = 'https://demo.ghost.test';
const EXPECTED: ContentCounts = { posts: 2, pages: 1, members: 3 };
const FRESH: SiteState = { members: 0, ownerSignedIn: false };

/** Records every call in order, so a test can see whether the marker came before the first write. */
function fakeDeps(over: Partial<SiteImportDeps> = {}): { deps: SiteImportDeps; events: string[] } {
  const events: string[] = [];
  const deps: SiteImportDeps = {
    state: async () => {
      events.push('state');
      return FRESH;
    },
    markerExists: async () => {
      events.push('marker-exists');
      return false;
    },
    writeMarker: async () => {
      events.push('write-marker');
    },
    importAll: async () => {
      events.push('import');
    },
    countsAfter: async () => {
      events.push('counts');
      return EXPECTED;
    },
    expected: EXPECTED,
    addressesAfter: async () => {
      events.push('addresses');
      return [`${MEDIA}/content/images/a.jpg`];
    },
    ownMediaOrigin: MEDIA,
    demoOrigin: DEMO,
    ...over,
  };
  return { deps, events };
}

describe('runSiteImportGuard', () => {
  it('passes a fresh site and writes the marker before the first write', async () => {
    const { deps, events } = fakeDeps();
    await runSiteImportGuard(deps);
    expect(events).toEqual([
      'state',
      'marker-exists',
      'write-marker',
      'import',
      'counts',
      'addresses',
    ]);
  });

  it('refuses a site that already holds members, before any write', async () => {
    const { deps, events } = fakeDeps({ state: async () => ({ members: 1, ownerSignedIn: false }) });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
    expect(events).not.toContain('write-marker');
  });

  it('refuses a site whose owner has signed in', async () => {
    const { deps, events } = fakeDeps({ state: async () => ({ members: 0, ownerSignedIn: true }) });
    await expect(runSiteImportGuard(deps)).rejects.toBeInstanceOf(SiteImportError);
    expect(events).not.toContain('import');
  });

  it('refuses a second run when the marker is already there, and imports nothing', async () => {
    const { deps, events } = fakeDeps({ markerExists: async () => true });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'marker' });
    expect(events).not.toContain('write-marker');
    expect(events).not.toContain('import');
  });

  it('refuses when the counts after the import disagree, naming the figures', async () => {
    const { deps } = fakeDeps({ countsAfter: async () => ({ posts: 2, pages: 1, members: 2 }) });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({
      step: 'counts',
      reason: 'members: expected 3, found 2',
    });
  });

  it('refuses a link to the demo origin left after the import', async () => {
    const { deps } = fakeDeps({ addressesAfter: async () => [`${DEMO}/content/images/a.jpg`] });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'addresses' });
  });

  it('refuses a media address that is not under this site\'s media origin', async () => {
    const { deps } = fakeDeps({
      addressesAfter: async () => ['https://media.other.example/content/images/a.jpg'],
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'addresses' });
  });
});

describe('countMismatches', () => {
  it('is empty when every count agrees', () => {
    expect(countMismatches(EXPECTED, EXPECTED)).toEqual([]);
  });
});

describe('addressProblems', () => {
  it('accepts media under the own origin and non-media links', () => {
    expect(
      addressProblems([`${MEDIA}/content/images/a.jpg`, 'https://example.org/about'], MEDIA, DEMO)
    ).toEqual([]);
  });

  it('never returns the address itself', () => {
    const out = addressProblems([`${DEMO}/content/images/secret-name.jpg`], MEDIA, DEMO);
    expect(JSON.stringify(out)).not.toContain('secret-name');
  });
});

describe('reportFor', () => {
  it('carries counts and the upload map only', () => {
    const report = reportFor({
      counts: EXPECTED,
      uploads: new Map([['images/a.jpg', `${MEDIA}/content/images/x.jpg`]]),
    });
    expect(Object.keys(report).sort()).toEqual(['counts', 'uploads']);
    expect(report.uploads).toEqual({ 'images/a.jpg': `${MEDIA}/content/images/x.jpg` });
  });

  it('drops any field that is not a count or an upload, such as a key', () => {
    const leaky = {
      counts: EXPECTED,
      uploads: new Map<string, string>(),
      migrationKey: 'SECRET-VALUE',
    };
    expect(JSON.stringify(reportFor(leaky))).not.toContain('SECRET-VALUE');
  });
});
