import { describe, expect, it } from 'vitest';
import { SiteImportError, type SiteState } from '../../src/siteImportGuard.js';
import {
  runSiteImport,
  type SiteDatabase,
  type SiteHttp,
  type StartMarker,
} from '../../src/siteImportRunner.js';
import { parseCsv } from '../../src/bundleReader.js';
import { bundleTar } from '../helpers/promotionBundle.ts';

const MEDIA_BASE = 'https://tenant.example.test/content';
const DEMO = 'https://demo.example.test/';

/** A set-up, never-used site, as the owner step leaves it. */
const FRESH: SiteState = { members: 0, posts: 0, pages: 1, ownerSignedIn: false };

class FakeSite implements SiteDatabase, SiteHttp {
  state: SiteState = { ...FRESH };
  readonly calls: string[] = [];
  marker = false;
  failMembers = false;
  staff: string[] = ['owner@example.test'];
  readonly uploader = async (): Promise<never> => {
    throw new Error('no upload expected');
  };

  siteState() {
    this.calls.push('state');
    return Promise.resolve({ ...this.state });
  }
  ownerId() {
    return Promise.resolve('owner-id');
  }
  counts() {
    this.calls.push('counts');
    return Promise.resolve({
      posts: this.state.posts,
      pages: this.state.pages,
      members: this.state.members,
    });
  }
  staffEmails() {
    return Promise.resolve([...this.staff]);
  }
  readBack() {
    return Promise.resolve(JSON.stringify({ db: [{ data: { posts: [] } }] }));
  }
  importContent(bytes: Buffer) {
    this.calls.push('importContent');
    const rows = (
      JSON.parse(bytes.toString('utf8')) as { db: { data: { posts: { type: string }[] } }[] }
    ).db[0]!.data.posts;
    this.state.pages += rows.filter((r) => r.type === 'page').length;
    this.state.posts += rows.filter((r) => r.type !== 'page').length;
    return Promise.resolve();
  }
  importMembersCsv(bytes: Buffer) {
    this.calls.push('importMembers');
    if (this.failMembers) return Promise.reject(new Error('connection reset'));
    const [, ...records] = parseCsv(bytes.toString('utf8'));
    this.state.members += records.length;
    return Promise.resolve();
  }
}

function markerOf(site: FakeSite): StartMarker {
  return {
    exists: () => Promise.resolve(site.marker),
    writeExclusive: () => {
      site.calls.push('marker');
      if (site.marker) return Promise.resolve(false);
      site.marker = true;
      return Promise.resolve(true);
    },
  };
}

function options(site: FakeSite, bundle: Buffer = bundleTar({ posts: 3, pages: 2 })) {
  return {
    bundle,
    db: site,
    http: site,
    marker: markerOf(site),
    mediaBase: MEDIA_BASE,
    demoAddress: DEMO,
    reader: { address: 'member-one@example.test', stays: false },
    provisionedStaff: ['owner@example.test'],
    settle: { timeoutMs: 0, intervalMs: 1 },
  };
}

async function refusedAt(promise: Promise<unknown>): Promise<SiteImportError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SiteImportError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('runSiteImport', () => {
  it('imports a bundle whole, writing the marker before the first write', async () => {
    const site = new FakeSite();
    const report = await runSiteImport(options(site));
    // The default reader is left out on purpose: the members count is the bundle's three, less one.
    expect(report.counts).toEqual({ posts: 3, pages: 3, members: 2 });
    expect(report.leftOut).toEqual({ members: 1 });
    expect(report.uploads).toEqual({});
    expect(site.calls.indexOf('marker')).toBeLessThan(site.calls.indexOf('importContent'));
    expect(site.calls.indexOf('importContent')).toBeLessThan(site.calls.indexOf('importMembers'));
  });

  it('refuses a second run at the marker, before any import', async () => {
    const site = new FakeSite();
    await runSiteImport(options(site));
    const again = new FakeSite();
    again.marker = true;
    const error = await refusedAt(runSiteImport(options(again)));
    expect(error.step).toBe('marker-check');
    expect(again.calls).not.toContain('importContent');
  });

  it('a run that dies between content and members cannot import the posts twice', async () => {
    const site = new FakeSite();
    site.failMembers = true;
    const error = await refusedAt(runSiteImport(options(site)));
    expect(error.step).toBe('import-members');
    expect(site.marker).toBe(true);
    expect(site.state.posts).toBe(3);

    site.failMembers = false;
    // The site now holds the posts, so the fresh-site guard refuses before the marker is read.
    const retry = await refusedAt(runSiteImport(options(site)));
    expect(retry.step).toBe('fresh-site');
    expect(site.state.posts).toBe(3);
  });

  it('refuses a site whose owner has signed in, naming the fresh-site step', async () => {
    const site = new FakeSite();
    site.state = { ...FRESH, ownerSignedIn: true };
    const error = await refusedAt(runSiteImport(options(site)));
    expect(error.step).toBe('fresh-site');
    expect(site.calls).not.toContain('importContent');
  });

  it('refuses an empty object as the read-back', async () => {
    const site = new FakeSite();
    site.readBack = () => Promise.resolve('{}');
    const error = await refusedAt(runSiteImport(options(site)));
    expect(error.step).toBe('readback');
  });

  it('refuses a count that is not in the bundle as a number', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({ posts: 1, pages: 0 });
    // The site ends with one member more than the expected two: a counts refusal.
    site.counts = () => Promise.resolve({ posts: 1, pages: 1, members: 3 });
    const error = await refusedAt(runSiteImport(options(site, bundle)));
    expect(error.step).toBe('counts');
  });

  it('names the upload step when a referenced file is not carried', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      override: {
        'content_and_settings.json': JSON.stringify({
          db: [
            {
              meta: {},
              data: {
                posts: [{ id: 'p', type: 'post', html: '__GHOST_URL__/content/images/a.png' }],
              },
            },
          ],
        }),
      },
    });
    const error = await refusedAt(runSiteImport(options(site, bundle)));
    expect(error.step).toBe('upload');
    expect(site.calls).not.toContain('importContent');
  });
});

describe('the reader and the staff list', () => {
  it('keeps the reader as a member when the approval says it stays, and counts it', async () => {
    const site = new FakeSite();
    const report = await runSiteImport({
      ...options(site),
      reader: { address: 'member-one@example.test', stays: true },
    });
    expect(report.counts.members).toBe(3);
    expect(report.leftOut).toEqual({ members: 0 });
  });

  it('refuses a staff list that is not exactly the provisioned set, naming no address', async () => {
    const site = new FakeSite();
    site.staff = ['owner@example.test', 'support@example.test'];
    const error = await refusedAt(runSiteImport(options(site)));
    expect(error.step).toBe('staff');
    expect(error.reason).not.toContain('@');
  });

  it('accepts a staff list equal to the provisioned set in another letter case', async () => {
    const site = new FakeSite();
    site.staff = ['Owner@Example.test'];
    const report = await runSiteImport(options(site));
    expect(report.leftOut.members).toBe(1);
  });
});
