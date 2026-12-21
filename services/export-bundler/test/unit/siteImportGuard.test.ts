import { describe, expect, it } from 'vitest';
import type { ContentCounts } from '../../src/bundleReader.js';
import {
  addressProblems,
  countMismatches,
  FRESH_SITE,
  reportFor,
  runSiteImportGuard,
  SiteImportError,
  type SiteImportDeps,
  type SiteState,
} from '../../src/siteImportGuard.js';

const MEDIA_BASE = 'https://media.tenant.example/tenant-prefix';
const DEMO_ADDRESS = 'https://demo.ghost.test/';
const EXPECTED: ContentCounts = { posts: 2, pages: 2, members: 3 };
/** A set-up site as the owner step leaves it: no posts, the About page kept. */
const FRESH: SiteState = { members: 0, posts: 0, pages: 1, ownerSignedIn: false };
const OWN_IMAGE = `${MEDIA_BASE}/images/a.jpg`;

interface Fake {
  deps: SiteImportDeps;
  events: string[];
}

/** Records every call in order, so a test can see what happened before the first write. */
function fakeDeps(over: Partial<SiteImportDeps> = {}): Fake {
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
      return true;
    },
    importAll: async () => {
      events.push('import');
    },
    countsAfter: async () => {
      events.push('counts');
      return EXPECTED;
    },
    expected: EXPECTED,
    readBack: async () => {
      events.push('readback');
      return `{"images":["${OWN_IMAGE}"]}`;
    },
    expectedMediaKeys: ['images/a.jpg'],
    mediaBase: MEDIA_BASE,
    demoAddress: DEMO_ADDRESS,
    ...over,
  };
  return { deps, events };
}

describe('runSiteImportGuard: the site must be fresh', () => {
  it('passes a fresh site and writes the marker before the first write', async () => {
    const { deps, events } = fakeDeps();
    await runSiteImportGuard(deps);
    expect(events).toEqual([
      'state',
      'marker-exists',
      'write-marker',
      'import',
      'counts',
      'readback',
    ]);
  });

  it('refuses a site that already holds members, before any write', async () => {
    const { deps, events } = fakeDeps({
      state: async () => ({ ...FRESH, members: 1 }),
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
  });

  it('refuses with the guard error type, so a caller can tell a refusal from a crash', async () => {
    const { deps } = fakeDeps({ state: async () => ({ ...FRESH, members: 1 }) });
    await expect(runSiteImportGuard(deps)).rejects.toBeInstanceOf(SiteImportError);
  });

  it('refuses a site whose owner has signed in', async () => {
    const { deps, events } = fakeDeps({
      state: async () => ({ ...FRESH, ownerSignedIn: true }),
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
  });

  it('refuses an unknown owner sign-in state, not only a true one', async () => {
    const { deps, events } = fakeDeps({
      state: async () => ({ ...FRESH, ownerSignedIn: undefined as unknown as boolean }),
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
  });

  // High 3: a half-done import leaves posts behind, and the marker alone must not allow a retry.
  it('refuses a site holding posts from an earlier half-done import, even with the marker cleared', async () => {
    const { deps, events } = fakeDeps({
      state: async () => ({ ...FRESH, posts: 2 }),
      markerExists: async () => false,
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
    expect(events).not.toContain('write-marker');
  });

  it('refuses a site holding pages beyond the About page', async () => {
    const { deps, events } = fakeDeps({
      state: async () => ({ ...FRESH, pages: 2 }),
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
  });

  it('refuses a state read that holds an unknown count', async () => {
    const { deps, events } = fakeDeps({
      state: async () => ({ ...FRESH, posts: undefined as unknown as number }),
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'fresh-site' });
    expect(events).not.toContain('import');
  });

  it('the fresh baseline is what a set-up site holds: no posts, the About page', () => {
    expect(FRESH_SITE).toEqual({ posts: 0, pages: 1, members: 0 });
  });
});

describe('runSiteImportGuard: the marker', () => {
  it('refuses a second run when the marker is already there, and imports nothing', async () => {
    const { deps, events } = fakeDeps({ markerExists: async () => true });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'marker-check' });
    expect(events).not.toContain('write-marker');
    expect(events).not.toContain('import');
  });

  it('refuses an unknown marker state rather than treating it as absent', async () => {
    const { deps, events } = fakeDeps({
      markerExists: async () => undefined as unknown as boolean,
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'marker-check' });
    expect(events).not.toContain('import');
  });

  it('refuses when two runs race: the marker is not created by this run', async () => {
    const { deps, events } = fakeDeps({ writeMarker: async () => false });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'marker-write' });
    expect(events).not.toContain('import');
  });
});

describe('runSiteImportGuard: counts and media', () => {
  it('refuses when the counts after the import disagree, naming the figures', async () => {
    const { deps } = fakeDeps({ countsAfter: async () => ({ posts: 2, pages: 2, members: 2 }) });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({
      step: 'counts',
      reason: 'members: expected 3, found 2',
    });
  });

  // High 2: an empty read must not pass.
  it('refuses an empty read-back when the bundle expects media', async () => {
    const { deps } = fakeDeps({ readBack: async () => '' });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'readback' });
  });

  it('refuses a read-back that is missing one of the expected media', async () => {
    const { deps } = fakeDeps({
      expectedMediaKeys: ['images/a.jpg', 'images/b.jpg'],
      readBack: async () => `{"images":["${OWN_IMAGE}"]}`,
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'addresses' });
  });

  it('passes a read-back with content and no media when the bundle holds no media', async () => {
    const { deps } = fakeDeps({
      expectedMediaKeys: [],
      readBack: async () => '{"posts":[{"html":"<p>hello</p>"}]}',
    });
    await expect(runSiteImportGuard(deps)).resolves.toBeUndefined();
  });

  // Review of 11df0063: a site with posts but no media expected must not pass on an empty read.
  it('refuses an empty read-back when the site has posts but no media is expected', async () => {
    const { deps, events } = fakeDeps({ expectedMediaKeys: [], readBack: async () => '' });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'readback' });
    expect(events).toContain('import');
  });

  it('names the step when the read-back fails', async () => {
    const { deps } = fakeDeps({
      readBack: async () => {
        throw new TypeError('connection reset');
      },
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({
      step: 'readback',
      reason: 'TypeError',
    });
  });

  it('names the step when the import itself throws', async () => {
    const { deps } = fakeDeps({
      importAll: async () => {
        throw new Error('ghost refused');
      },
    });
    await expect(runSiteImportGuard(deps)).rejects.toMatchObject({ step: 'import' });
  });
});

describe('addressProblems: judges only what the import put there', () => {
  // High 1: an ordinary outside link passes.
  it('passes an ordinary outside link such as a newspaper story', () => {
    expect(
      addressProblems(
        `{"body":"see https://www.ft.com/content/0b1c2d3e"}`,
        [],
        MEDIA_BASE,
        DEMO_ADDRESS
      )
    ).toEqual([]);
  });

  it("refuses another tenant's folder on our own media origin", () => {
    const problems = addressProblems(
      `{"images":["https://media.tenant.example/other-tenant/images/x.jpg"]}`,
      [],
      MEDIA_BASE,
      DEMO_ADDRESS
    );
    expect(problems).toContain("a media reference is outside this tenant's folder");
  });

  it('refuses a link to the demo host written as http, as https, as // and in any letter case', () => {
    const forms = [
      'http://demo.ghost.test/content/images/a.jpg',
      'https://demo.ghost.test/content/images/a.jpg',
      '//demo.ghost.test/content/images/a.jpg',
      'HTTPS://DEMO.GHOST.TEST/content/images/a.jpg',
      'https://demo.ghost.test:2368/about/',
    ];
    for (const form of forms) {
      expect(addressProblems(`{"u":"${form}"}`, [], MEDIA_BASE, DEMO_ADDRESS)).toContain(
        'a link still names the demo'
      );
    }
  });

  it('does not refuse a host that only starts with the demo host name', () => {
    expect(
      addressProblems(`{"u":"https://demo.ghost.test.example.org/x"}`, [], MEDIA_BASE, DEMO_ADDRESS)
    ).toEqual([]);
  });

  it('refuses an unresolved site-relative content reference', () => {
    expect(
      addressProblems(`{"u":"__GHOST_URL__/content/images/a.jpg"}`, [], MEDIA_BASE, DEMO_ADDRESS)
    ).toContain('a media reference was not rewritten');
  });

  it('never returns the address itself', () => {
    const out = addressProblems(
      `{"u":"https://media.tenant.example/other/images/secret-name.jpg"}`,
      [],
      MEDIA_BASE,
      DEMO_ADDRESS
    );
    expect(JSON.stringify(out)).not.toContain('secret-name');
  });
});

describe('countMismatches', () => {
  it('is empty when every count agrees', () => {
    expect(countMismatches(EXPECTED, EXPECTED)).toEqual([]);
  });
});

describe('reportFor', () => {
  it('carries counts and the upload map only', () => {
    const report = reportFor({
      counts: EXPECTED,
      uploads: new Map([['images/a.jpg', OWN_IMAGE]]),
    });
    expect(Object.keys(report).sort()).toEqual(['counts', 'uploads']);
    expect(report.uploads).toEqual({ 'images/a.jpg': OWN_IMAGE });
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
