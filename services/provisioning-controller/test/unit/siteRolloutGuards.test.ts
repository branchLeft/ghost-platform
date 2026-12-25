import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StateRecord, StateStore } from '../../src/executePorts.js';
import type { TableRelease } from '../../src/nextMove.js';
import {
  busyFromSteps,
  foldHistory,
  parseSiteStatus,
  runRolloutPass,
  stateFileWriterProblem,
  type RolloutHost,
  type RolloutPorts,
  type RolloutSite,
  type RolloutSettings,
} from '../../src/siteRollout.js';

const F0 = `sha256:${'0'.repeat(64)}`;
const F1 = `sha256:${'1'.repeat(64)}`;
const T0 = Date.parse('2026-12-24T09:00:00Z');
const NOW_ISO = new Date(T0).toISOString();
const SETTINGS: RolloutSettings = { enabled: true, goBackAfterMs: 100 };
const RELEASE: TableRelease = {
  digest: F1,
  version: '6.85.1',
  releasedAt: T0 - 5000,
  goesBackTo: [F0],
};
const SITE: RolloutSite = { slug: 'site-a', tenantId: 'ta', status: 'ready', firstDigest: F0 };

/** Ports that record every call, so a test can say what the pass did not touch. */
function ports(over: Partial<RolloutPorts> & { readAll?: StateStore['readAll'] } = {}) {
  const calls: string[] = [];
  const host: RolloutHost = {
    status: async (slug) => {
      calls.push(`status ${slug}`);
      return `health=healthy\nrunning=${F0}\n`;
    },
    prepare: async () => {
      calls.push('prepare');
    },
    deploy: async () => {
      calls.push('deploy');
    },
  };
  const state: StateStore = {
    readAll: over.readAll ?? (async () => []),
    append: async () => {
      calls.push('append');
    },
  };
  const p: RolloutPorts = {
    host,
    state,
    now: () => NOW_ISO,
    newestRelease: async () => RELEASE,
    writerProblem: async () => undefined,
    keysProblem: async () => undefined,
    ...over,
  };
  return { p, calls };
}

const run = (sites: RolloutSite[], p: RolloutPorts, settings: RolloutSettings = SETTINGS) =>
  runRolloutPass({ now: T0, sites, settings }, p);

describe('runRolloutPass: the pass stops, or does nothing, before it reads a host', () => {
  it('a state file that cannot be read stops the pass as state-unreadable, and no host is asked', async () => {
    const { p, calls } = ports({
      readAll: async () => {
        throw new Error('EIO');
      },
    });
    const result = await run([SITE], p);
    expect(result).toMatchObject({ state: 'stopped', reason: 'state-unreadable', site: null });
    expect(calls).toEqual([]);
  });

  it('a listed site with no first digest stops the pass by its slug, and nothing is moved', async () => {
    const { p, calls } = ports();
    const result = await run([{ slug: 'site-a', tenantId: 'ta', status: 'ready' }], p);
    expect(result).toMatchObject({ state: 'stopped', reason: 'no-first-digest', site: 'site-a' });
    expect(calls).toEqual([]);
  });

  it('the switch off does nothing: no writer check, no key check, no read, no host', async () => {
    const { p, calls } = ports({
      writerProblem: async () => {
        calls.push('writer');
        return undefined;
      },
    });
    const result = await run([SITE], p, { ...SETTINGS, enabled: false });
    expect(result).toMatchObject({ state: 'idle', reason: null });
    expect(calls).toEqual([]);
  });

  it('no listed sites is idle, and nothing is read', async () => {
    const { p, calls } = ports();
    expect(await run([], p)).toMatchObject({ state: 'idle' });
    expect(calls).toEqual([]);
  });

  it('no accepted release on offer: no move is offered and nothing is written; a site is only read, to see any open move', async () => {
    const { p, calls } = ports({ newestRelease: async () => null });
    expect(await run([SITE], p)).toMatchObject({ state: 'idle', release: null, moved: 0 });
    expect(calls).toEqual(['status site-a']);
  });
});

describe('foldHistory: the records, read as the table needs them', () => {
  const at = '2026-12-24T08:00:00.000Z';
  const move = (over: Record<string, unknown>) => ({
    at,
    approvalId: 'site-rollout',
    event: 'image-move',
    imageMove: {
      slug: 'site-a',
      from: F0,
      to: F1,
      releasedAt: T0 - 5000,
      result: 'started',
      ...over,
    },
  });

  it('a site with no first-deploy record gets its first digest released at time 0', () => {
    const fold = foldHistory([], [SITE]);
    expect(fold.ok).toBe(true);
    if (!fold.ok) return;
    expect(fold.sites.get('site-a')?.releasedAt.get(F0)).toBe(0);
  });

  it('a site with a first-deploy record gets its first digest released at that record time', () => {
    const fold = foldHistory(
      [
        {
          at,
          approvalId: 'a',
          event: 'complete',
          key: 'ta/first-deploy',
          inputDigest: 'x',
        } as StateRecord,
      ],
      [SITE]
    );
    if (!fold.ok) throw new Error('fold refused');
    expect(fold.sites.get('site-a')?.releasedAt.get(F0)).toBe(Date.parse(at));
  });

  it('a record of unknown shape stops the fold, whichever field is wrong', () => {
    const bad: Record<string, unknown>[] = [
      { slug: 'site-a', from: F0, to: F1, releasedAt: T0, result: 'started', extra: 1 },
      { slug: '', from: F0, to: F1, releasedAt: T0, result: 'started' },
      { slug: 'site-a', from: 'nope', to: F1, releasedAt: T0, result: 'started' },
      { slug: 'site-a', from: F0, to: 'nope', releasedAt: T0, result: 'started' },
      { slug: 'site-a', from: F0, to: F0, releasedAt: T0, result: 'started' },
      { slug: 'site-a', from: F0, to: F1, releasedAt: NaN, result: 'started' },
      { slug: 'site-a', from: F0, to: F1, releasedAt: T0, result: 'bogus' },
    ];
    for (const imageMove of bad) {
      const fold = foldHistory(
        [
          {
            at,
            approvalId: 'site-rollout',
            event: 'image-move',
            imageMove,
          } as unknown as StateRecord,
        ],
        [SITE]
      );
      expect(fold, JSON.stringify(imageMove)).toEqual({
        ok: false,
        reason: 'bad-move-record',
        site: imageMove['slug'] === '' ? '' : (imageMove['slug'] as string),
      });
    }
  });

  it('a move record in another event, or with a bad time, stops the fold', () => {
    const wrongEvent = {
      at,
      approvalId: 'x',
      event: 'complete',
      imageMove: { slug: 'site-a', from: F0, to: F1, releasedAt: T0, result: 'started' },
    } as unknown as StateRecord;
    const badTime = { ...move({}), at: 'not a time' } as unknown as StateRecord;
    expect(foldHistory([wrongEvent], [SITE])).toMatchObject({
      ok: false,
      reason: 'bad-move-record',
    });
    expect(foldHistory([badTime], [SITE])).toMatchObject({ ok: false, reason: 'bad-move-record' });
  });

  it('a record for a site not listed, or with no move in it, is ignored', () => {
    const fold = foldHistory(
      [
        move({ slug: 'not-listed' }) as unknown as StateRecord,
        { at, approvalId: 'a', event: 'complete', key: 'ta/other' } as StateRecord,
      ],
      [SITE]
    );
    expect(fold.ok).toBe(true);
    if (fold.ok) expect(fold.sites.get('site-a')?.open).toBeNull();
  });

  it('a move that is started and then abandoned is closed, and the site is a candidate again', () => {
    const fold = foldHistory(
      [move({ result: 'started' }), move({ result: 'abandoned' })] as unknown as StateRecord[],
      [SITE]
    );
    if (!fold.ok) throw new Error('fold refused');
    expect(fold.sites.get('site-a')?.open).toBeNull();
  });
});

describe('parseSiteStatus: a reply that is not one clean answer is never healthy', () => {
  it('reads unhealthy as unhealthy', () => {
    expect(parseSiteStatus(`health=unhealthy\nrunning=${F0}\n`).health).toBe('unhealthy');
  });

  it('a repeated running line is no answer for the digest', () => {
    expect(parseSiteStatus(`health=healthy\nrunning=${F0}\nrunning=${F1}\n`)).toEqual({
      health: 'healthy',
      running: null,
    });
  });

  it('a running value that is not a digest is no answer for the digest', () => {
    expect(parseSiteStatus('health=healthy\nrunning=latest\n').running).toBeNull();
  });
});

describe('busyFromSteps: a site is busy only while one of its own steps is unfinished', () => {
  const rec = (key: string, event: string): StateRecord =>
    ({ at: NOW_ISO, approvalId: 'a', event, key }) as StateRecord;

  it('a site with no tenant id is never busy', () => {
    expect(busyFromSteps([rec('/first-deploy', 'started')], '')).toBe(false);
  });

  it("another tenant's unfinished step does not make this site busy", () => {
    expect(busyFromSteps([rec('tb/first-deploy', 'started')], 'ta')).toBe(false);
  });

  it('an unfinished step makes it busy; a finished or not-applicable one does not', () => {
    expect(busyFromSteps([rec('ta/first-deploy', 'started')], 'ta')).toBe(true);
    expect(busyFromSteps([rec('ta/first-deploy', 'complete')], 'ta')).toBe(false);
    expect(busyFromSteps([rec('ta/dns', 'not-applicable')], 'ta')).toBe(false);
  });
});

describe('stateFileWriterProblem: the file that decides who may write it', () => {
  it('a missing state file is no problem: the first record creates it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rollout-state-'));
    try {
      expect(
        await stateFileWriterProblem(join(dir, 'missing.json'), process.getuid!())
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a file that cannot be checked is named as such, never passed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rollout-state-'));
    try {
      const plain = join(dir, 'plain');
      await writeFile(plain, '');
      expect(await stateFileWriterProblem(join(plain, 'under-a-file'), process.getuid!())).toBe(
        'the state file cannot be checked'
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a file the group or others may write is refused; one only the owner writes is fine', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rollout-state-'));
    try {
      const file = join(dir, 'state.json');
      await writeFile(file, '');
      await chmod(file, 0o666);
      expect(await stateFileWriterProblem(file, process.getuid!())).toBe(
        'the state file is writable by group or others'
      );
      await chmod(file, 0o600);
      expect(await stateFileWriterProblem(file, process.getuid!())).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
