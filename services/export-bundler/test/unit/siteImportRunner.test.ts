import { describe, expect, it } from 'vitest';
import { SiteImportError, type SiteState } from '../../src/siteImportGuard.js';
import {
  runSiteImport,
  type SiteDatabase,
  type SiteHttp,
  type StartMarker,
} from '../../src/siteImportRunner.js';
import { parseCsv } from '../../src/bundleReader.js';
import { bundleTar, type MemberFixture } from '../helpers/promotionBundle.ts';

const MEDIA_BASE = 'https://tenant.example.test/content';
const DEMO = 'https://demo.example.test/';

/** A set-up, never-used site, as the owner step leaves it. */
const FRESH: SiteState = { members: 0, posts: 0, pages: 1, ownerSignedIn: false };

interface Pending {
  remaining: number;
  apply: () => void;
}

/** A member as Ghost's own importer stores them: complimentary status, tier names, one subscription flag. */
interface Stored {
  comped: boolean;
  tiers: string[];
  subscribed: boolean;
}

/**
 * Ghost's import, in-process. Background work (content, members) lands only after `delay` reads of
 * the counts, as Ghost's own jobs do. `dropComped` and `dropTier` reproduce a site that loses that state.
 */
class FakeSite implements SiteDatabase, SiteHttp {
  state: { members: number; posts: number; pages: number; ownerSignedIn: boolean } = {
    ...FRESH,
  };
  readonly calls: string[] = [];
  marker = false;
  failMembers = false;
  contentDelay = 0;
  membersDelay = 0;
  dropComped = false;
  staff: string[] = ['owner@example.test'];
  dropTier = false;
  /** Members imported while content was still landing: a race the runner must not allow. */
  raced = false;
  readonly members = new Map<string, Stored>();
  private pending: Pending[] = [];
  readonly uploader = async (): Promise<never> => {
    throw new Error('no upload expected');
  };

  private schedule(delay: number, apply: () => void): void {
    if (delay <= 0) apply();
    else this.pending.push({ remaining: delay, apply });
  }

  private tick(): void {
    for (const job of this.pending) job.remaining -= 1;
    const due = this.pending.filter((job) => job.remaining <= 0);
    this.pending = this.pending.filter((job) => job.remaining > 0);
    for (const job of due) job.apply();
  }

  siteState() {
    this.calls.push('state');
    return Promise.resolve({ ...this.state });
  }
  ownerId() {
    return Promise.resolve('owner-id');
  }
  counts() {
    this.calls.push('counts');
    this.tick();
    return Promise.resolve({
      posts: this.state.posts,
      pages: this.state.pages,
      members: this.members.size,
    });
  }
  staffEmails() {
    return Promise.resolve([...this.staff]);
  }
  memberStates() {
    return Promise.resolve(
      [...this.members].map(([email, m]) => ({ email, ...m, tiers: [...m.tiers] }))
    );
  }
  readBack() {
    return Promise.resolve(JSON.stringify({ db: [{ data: { posts: [] } }] }));
  }
  importContent(bytes: Buffer) {
    this.calls.push('importContent');
    const rows = (
      JSON.parse(bytes.toString('utf8')) as { db: { data: { posts: { type: string }[] } }[] }
    ).db[0]!.data.posts;
    this.schedule(this.contentDelay, () => {
      this.state.pages += rows.filter((r) => r.type === 'page').length;
      this.state.posts += rows.filter((r) => r.type !== 'page').length;
    });
    return Promise.resolve();
  }
  importMembersCsv(bytes: Buffer) {
    this.calls.push('importMembers');
    if (this.failMembers) return Promise.reject(new Error('connection reset'));
    if (this.pending.some((job) => job.apply !== undefined)) this.raced = true;
    const [header = [], ...records] = parseCsv(bytes.toString('utf8'));
    const col = (row: string[], name: string) => row[header.indexOf(name)] ?? '';
    const stored = records.map((row) => {
      const tier = col(row, 'import_tier');
      return [
        col(row, 'email'),
        {
          comped: !this.dropComped && col(row, 'complimentary_plan') === 'true',
          tiers: !this.dropTier && tier !== '' ? [tier] : [],
          // Ghost reads any `subscribed` cell other than 'false' as subscribed.
          subscribed: col(row, 'subscribed') !== 'false',
        },
      ] as const;
    });
    this.schedule(this.membersDelay, () => {
      for (const [email, m] of stored) this.members.set(email, m);
    });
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
    // Default: no reader in the bundle, so nothing is left out unless a test says so.
    reader: { address: 'reader-not-in-bundle@example.test', stays: false },
    provisionedStaff: ['owner@example.test'],
    settle: { timeoutMs: 0, intervalMs: 1 },
  };
}

function lagging(site: FakeSite, bundle: Buffer) {
  return { ...options(site, bundle), settle: LAGGING };
}

function many(count: number): MemberFixture[] {
  return Array.from({ length: count }, (_, i) => ({
    email: `member-${String(i)}@example.test`,
    subscribed: i % 10 !== 0,
  }));
}

const LAGGING = { timeoutMs: 60_000, intervalMs: 0 } as const;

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
    expect(report.counts).toEqual({ posts: 3, pages: 3, members: 3 });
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
    // The site ends with one member fewer than the bundle carries: a counts refusal.
    site.counts = () => Promise.resolve({ posts: 1, pages: 1, members: 2 });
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
  it('imports 1,200 members whose import runs in the background, and reads the true result', async () => {
    const site = new FakeSite();
    site.membersDelay = 4;
    const bundle = bundleTar({ posts: 1, pages: 0, members: many(1200) });
    const report = await runSiteImport(lagging(site, bundle));
    expect(report.counts.members).toBe(1200);
    expect(report.unmailable).toBe(120);
    expect(site.members.size).toBe(1200);
  });

  it('starts the members import only after the content has landed', async () => {
    const site = new FakeSite();
    site.contentDelay = 3;
    const report = await runSiteImport(lagging(site, bundleTar({ posts: 3, pages: 2 })));
    expect(site.raced).toBe(false);
    expect(report.counts).toEqual({ posts: 3, pages: 3, members: 3 });
  });

  it('refuses a run whose content never lands, naming the content step', async () => {
    const site = new FakeSite();
    site.contentDelay = 1_000_000;
    const error = await refusedAt(
      runSiteImport({ ...options(site), settle: { timeoutMs: 0, intervalMs: 0 } })
    );
    expect(error.step).toBe('import-content');
    expect(site.calls).not.toContain('importMembers');
  });

  it('refuses a member whose complimentary status the site did not keep', async () => {
    const site = new FakeSite();
    site.dropComped = true;
    const error = await refusedAt(runSiteImport(lagging(site, bundleTar())));
    expect(error.step).toBe('import-members');
    expect(error.reason).toContain('complimentary status');
  });

  it('refuses a member whose tier the site did not keep', async () => {
    const site = new FakeSite();
    site.dropTier = true;
    const error = await refusedAt(runSiteImport(lagging(site, bundleTar())));
    expect(error.step).toBe('import-members');
    expect(error.reason).toContain('tier');
  });

  it('imports a suppressed member unsubscribed, and counts them', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      members: [{ email: 'a@example.test' }, { email: 'b@example.test', subscribed: false }],
    });
    const report = await runSiteImport(lagging(site, bundle));
    expect(report.unmailable).toBe(1);
    expect(site.members.get('b@example.test')?.subscribed).toBe(false);
    expect(site.members.get('a@example.test')?.subscribed).toBe(true);
  });

  it('refuses a paid member before any content is written', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      members: [{ email: 'paid@example.test', tiers: ['Gold'], comped: false }],
    });
    const error = await refusedAt(runSiteImport(lagging(site, bundle)));
    expect(error.step).toBe('import-members');
    expect(error.reason).toContain('paid member');
    expect(site.calls).not.toContain('importContent');
  });

  it('carries a complimentary member on their tier exactly', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      members: [{ email: 'gold@example.test', tiers: ['Gold'], comped: true }],
    });
    await runSiteImport(lagging(site, bundle));
    expect(site.members.get('gold@example.test')).toEqual({
      comped: true,
      tiers: ['Gold'],
      subscribed: true,
    });
  });
});

describe('the reader and the staff list', () => {
  it('leaves the reader out of the members, counts it, and keeps the rest', async () => {
    const site = new FakeSite();
    const report = await runSiteImport({
      ...options(site),
      reader: { address: 'member-one@example.test', stays: false },
    });
    expect(report.counts.members).toBe(2);
    expect(report.leftOut).toEqual({ members: 1 });
    expect(site.members.has('member-one@example.test')).toBe(false);
  });

  it('keeps the reader as a member when the approval says it stays', async () => {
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
    expect(report.leftOut.members).toBe(0);
  });
});
