import { describe, expect, it } from 'vitest';
import { SiteImportError, type SiteState } from '../../src/siteImportGuard.js';
import {
  runSiteImport,
  type SiteDatabase,
  type SiteHttp,
  type StartMarker,
} from '../../src/siteImportRunner.js';
import { parseCsv } from '../../src/bundleReader.js';
import type { UploadAnswer, UploadRequest } from '../../src/promotionUpload.js';
import { bundleTar, type MemberFixture } from '../helpers/promotionBundle.ts';

const MEDIA_BASE = 'https://tenant.example.test/content';
const DEMO = 'https://demo.example.test/';

/** A set-up, never-used site, as the owner step leaves it. */
const FRESH: SiteState = { members: 0, posts: 0, pages: 1, ownerSignedIn: false };

interface Pending {
  remaining: number;
  apply: () => void;
}

/** A member as Ghost's own importer stores them: complimentary status, tier names, newsletters by slug. */
interface Stored {
  comped: boolean;
  tiers: string[];
  newsletters: string[];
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
  /** The site's newsletters: Ghost keeps its own ids, so the runner must map by slug. */
  newsletters: { id: string; slug: string }[] = [
    { id: 'site-default', slug: 'default-newsletter' },
  ];
  /** Every upload request, by route and path. */
  readonly uploads: { route: string; rel: string }[] = [];
  /** The content as the site last imported it: what the read-back shows. */
  private importedContent = JSON.stringify({ db: [{ data: { posts: [] } }] });
  private pending: Pending[] = [];
  readonly uploader = (request: UploadRequest): Promise<UploadAnswer> => {
    this.uploads.push({ route: request.route, rel: request.rel });
    return Promise.resolve({ ok: true, url: `${MEDIA_BASE}/${request.rel}` });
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

  rowBaseline() {
    return Promise.resolve({ posts: [], tags: [], newsletters: [], labels: [] });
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
  newsletterRows() {
    return Promise.resolve(this.newsletters.map((n) => ({ ...n })));
  }
  staffEmails() {
    return Promise.resolve([...this.staff]);
  }
  memberStates() {
    this.tick();
    return Promise.resolve(
      [...this.members].map(([email, m]) => ({
        id: email,
        email,
        comped: m.comped,
        tiers: [...m.tiers],
        newsletters: [...m.newsletters],
      }))
    );
  }
  setMemberNewsletters(
    assignments: readonly { memberId: string; newsletterIds: readonly string[] }[]
  ) {
    this.calls.push('setNewsletters');
    for (const { memberId, newsletterIds } of assignments) {
      const member = this.members.get(memberId);
      if (member === undefined) return Promise.reject(new Error('no such member'));
      member.newsletters = newsletterIds.map((id) => {
        const found = this.newsletters.find((n) => n.id === id);
        if (found === undefined) throw new Error('no such newsletter');
        return found.slug;
      });
    }
    return Promise.resolve();
  }
  readBack() {
    return Promise.resolve(this.importedContent);
  }
  importContent(bytes: Buffer) {
    this.calls.push('importContent');
    this.importedContent = bytes.toString('utf8');
    const data = (
      JSON.parse(bytes.toString('utf8')) as {
        db: { data: { posts: { type: string }[]; newsletters?: { slug: string }[] } }[];
      }
    ).db[0]!.data;
    const rows = data.posts;
    this.schedule(this.contentDelay, () => {
      this.state.pages += rows.filter((r) => r.type === 'page').length;
      this.state.posts += rows.filter((r) => r.type !== 'page').length;
      // Ghost creates the newsletters with its own ids, not the source's.
      for (const n of data.newsletters ?? []) {
        if (!this.newsletters.some((have) => have.slug === n.slug)) {
          this.newsletters.push({ id: `site-${n.slug}`, slug: n.slug });
        }
      }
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
      // Ghost reads any `subscribed` cell other than 'false' as subscribed, on the default newsletter.
      const subscribed = col(row, 'subscribed') !== 'false';
      return [
        col(row, 'email'),
        {
          comped: !this.dropComped && col(row, 'complimentary_plan') === 'true',
          tiers: !this.dropTier && tier !== '' ? [tier] : [],
          newsletters: subscribed ? ['default-newsletter'] : [],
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
    markPassed: () => {
      site.calls.push('passed');
      return Promise.resolve();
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
  it('a stop told during the content import imports no members, and refuses at stopped', async () => {
    const site = new FakeSite();
    const stop = new AbortController();
    const importContent = site.importContent.bind(site);
    site.importContent = (bytes: Buffer) => {
      const done = importContent(bytes);
      stop.abort();
      return done;
    };
    const error = await refusedAt(
      runSiteImport({ ...lagging(site, bundleTar()), signal: stop.signal })
    );
    expect(error.step).toBe('stopped');
    expect(site.calls).not.toContain('importMembers');
  });

  it.each(['ownerId', 'importContent', 'importMembersCsv'] as const)(
    'a stop told at %s, then a second run, ends in the same site with nothing doubled',
    async (point) => {
      const site = new FakeSite();
      const stop = new AbortController();
      const original = site[point].bind(site) as (...args: never[]) => Promise<unknown>;
      (site as unknown as Record<string, unknown>)[point] = (...args: never[]) => {
        const done = original(...args);
        stop.abort();
        return done;
      };
      const stopped = await refusedAt(
        runSiteImport({ ...lagging(site, bundleTar()), signal: stop.signal })
      );
      expect(stopped.step).toBe('stopped');
      const posts = site.state.posts;
      const members = site.members.size;
      const contentImports = site.calls.filter((c) => c === 'importContent').length;
      expect(contentImports).toBeLessThanOrEqual(1);

      const again = await refusedAt(runSiteImport(lagging(site, bundleTar())));
      expect(['fresh-site', 'marker-check']).toContain(again.step);
      expect(site.state.posts).toBe(posts);
      expect(site.members.size).toBe(members);
      expect(site.calls.filter((c) => c === 'importContent').length).toBe(contentImports);
    }
  );

  it('imports 1,200 members whose import runs in the background, and reads the true result', async () => {
    const site = new FakeSite();
    site.membersDelay = 4;
    const bundle = bundleTar({ posts: 1, pages: 0, members: many(1200) });
    const report = await runSiteImport(lagging(site, bundle));
    expect(report.counts.members).toBe(1200);
    expect(report.members.suppressed).toBe(120);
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
      newsletters: [{ id: 'src-default', slug: 'default-newsletter' }],
      members: [
        { email: 'a@example.test', newsletters: ['src-default'] },
        { email: 'b@example.test', subscribed: false },
      ],
    });
    const report = await runSiteImport(lagging(site, bundle));
    expect(report.members).toEqual({ in: 2, out: 2, suppressed: 1, leftOut: 0 });
    expect(site.members.get('b@example.test')?.newsletters).toEqual([]);
    expect(site.members.get('a@example.test')?.newsletters).toEqual(['default-newsletter']);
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
      newsletters: [{ id: 'src-default', slug: 'default-newsletter' }],
      members: [
        { email: 'gold@example.test', tiers: ['Gold'], comped: true, newsletters: ['src-default'] },
      ],
    });
    await runSiteImport(lagging(site, bundle));
    expect(site.members.get('gold@example.test')).toEqual({
      comped: true,
      tiers: ['Gold'],
      newsletters: ['default-newsletter'],
    });
  });

  it("gives each member exactly their own newsletters, set by the site's ids", async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      newsletters: [
        { id: 'src-weekly', slug: 'weekly' },
        { id: 'src-daily', slug: 'daily' },
      ],
      members: [
        { email: 'both@example.test', newsletters: ['src-weekly', 'src-daily'] },
        { email: 'weekly@example.test', newsletters: ['src-weekly'] },
        { email: 'none@example.test', subscribed: false },
      ],
    });
    const report = await runSiteImport(lagging(site, bundle));
    expect(site.members.get('both@example.test')?.newsletters.sort()).toEqual(['daily', 'weekly']);
    expect(site.members.get('weekly@example.test')?.newsletters).toEqual(['weekly']);
    expect(site.members.get('none@example.test')?.newsletters).toEqual([]);
    expect(site.calls.filter((c) => c === 'setNewsletters')).toHaveLength(1);
    expect(report.members).toEqual({ in: 3, out: 3, suppressed: 1, leftOut: 0 });
  });

  it('refuses a member on a newsletter the bundle does not carry, before any write', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      newsletters: [{ id: 'src-weekly', slug: 'weekly' }],
      members: [{ email: 'lost@example.test', newsletters: ['src-gone'] }],
    });
    const error = await refusedAt(runSiteImport(lagging(site, bundle)));
    expect(error.step).toBe('import-members');
    expect(error.reason).toContain('newsletter');
    expect(site.calls).not.toContain('importContent');
  });

  it('uploads video, audio and file media through the route each kind goes to', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 1,
      pages: 0,
      media: [
        { rel: 'media/2026/11/clip.mp4', data: Buffer.from('VIDEO') },
        { rel: 'media/2026/11/theme.mp3', data: Buffer.from('AUDIO') },
        { rel: 'files/2026/11/a.pdf', data: Buffer.from('PDF') },
        { rel: 'images/2026/11/hero.png', data: Buffer.from('PNG') },
      ],
      override: {
        'content_and_settings.json': JSON.stringify({
          db: [
            {
              meta: {},
              data: {
                posts: [
                  {
                    id: 'p',
                    type: 'post',
                    slug: 'media-post',
                    html:
                      '<video src="__GHOST_URL__/content/media/2026/11/clip.mp4"></video>' +
                      '<audio src="__GHOST_URL__/content/media/2026/11/theme.mp3"></audio>' +
                      '<a href="__GHOST_URL__/content/files/2026/11/a.pdf">pdf</a>' +
                      '<img src="__GHOST_URL__/content/images/2026/11/hero.png">',
                  },
                ],
              },
            },
          ],
        }),
      },
    });
    const report = await runSiteImport(lagging(site, bundle));
    expect(site.uploads.map((u) => `${u.route}:${u.rel}`).sort()).toEqual([
      'files:files/2026/11/a.pdf',
      'images:images/2026/11/hero.png',
      'media:media/2026/11/clip.mp4',
      'media:media/2026/11/theme.mp3',
    ]);
    expect(Object.keys(report.uploads)).toHaveLength(4);
    expect(site.calls).toContain('importContent');
  });

  it('imports on past a file the source did not hold, and reports it by count and post', async () => {
    const site = new FakeSite();
    const bundle = bundleTar({
      posts: 0,
      pages: 0,
      danglingReferences: ['content/images/2026/11/gone.png'],
      override: {
        'content_and_settings.json': JSON.stringify({
          db: [
            {
              meta: {},
              data: {
                posts: [
                  {
                    id: 'p',
                    type: 'post',
                    slug: 'gone-post',
                    html: '<img src="__GHOST_URL__/content/images/2026/11/gone.png">',
                  },
                ],
              },
            },
          ],
        }),
      },
    });
    const report = await runSiteImport(lagging(site, bundle));
    expect(report.missingMedia).toEqual({ count: 1, posts: ['gone-post'] });
    expect(site.calls).toContain('importContent');
  });
});

describe('the reader and the staff list', () => {
  it('leaves the reader out of the members, counts it as left out, and keeps the rest', async () => {
    const site = new FakeSite();
    const report = await runSiteImport({
      ...options(site),
      reader: { address: 'member-one@example.test', stays: false },
    });
    expect(report.counts.members).toBe(2);
    expect(report.members.leftOut).toBe(1);
    expect(site.members.has('member-one@example.test')).toBe(false);
  });

  it('keeps the reader as a member when the approval says it stays', async () => {
    const site = new FakeSite();
    const report = await runSiteImport({
      ...options(site),
      reader: { address: 'member-one@example.test', stays: true },
    });
    expect(report.counts.members).toBe(3);
    expect(report.members.leftOut).toBe(0);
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
    expect(report.members.leftOut).toBe(0);
  });
});
