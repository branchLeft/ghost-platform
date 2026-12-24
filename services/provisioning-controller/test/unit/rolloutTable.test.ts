import { describe, expect, it } from 'vitest';
import {
  decide,
  type Decision,
  type OpenMove,
  type TableRelease,
  type TableSettings,
  type TableSite,
} from '../../src/nextMove.js';

/**
 * The decided table (workspace#6140, the lead's note of 09:20Z 24 Dec), one case per row. "From"
 * is what the move started from, "to" the newest release. Times are epoch ms; the limit is 100.
 */

const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const OTHER = `sha256:${'d'.repeat(64)}`;
const OLDER_REFUSED = `sha256:${'c'.repeat(64)}`;
const NOW = 1000;
const RELEASE: TableRelease = {
  digest: NEW,
  version: '6.90.0',
  releasedAt: 100,
  goesBackTo: [OLD],
};
const SETTINGS: TableSettings = { enabled: true, goBackAfterMs: 100 };

function site(slug: string, over: Partial<TableSite> = {}): TableSite {
  return {
    slug,
    status: 'ready',
    running: OLD,
    health: 'healthy',
    runningReleasedAt: 50,
    open: null,
    refused: [],
    ...over,
  };
}

/** A site that runs the release. */
function onNew(slug: string, over: Partial<TableSite> = {}): TableSite {
  return site(slug, { running: NEW, runningReleasedAt: 100, ...over });
}

function move(over: Partial<OpenMove> = {}): OpenMove {
  const at = over.at ?? 900;
  return {
    kind: 'move',
    from: OLD,
    to: NEW,
    releasedAt: 100,
    at,
    deployedAt: at,
    starts: 1,
    ...over,
  };
}

function pass(sites: TableSite[], settings: TableSettings = SETTINGS): Decision {
  return decide({ now: NOW, release: RELEASE, sites, settings, heldBack: false });
}

interface Row {
  readonly row: string;
  readonly decision: () => Decision;
  readonly expected: Partial<Decision>;
}

const ROWS: Row[] = [
  {
    row: 'runs the release, healthy, nothing open: nothing to close; the next site may move',
    decision: () => pass([onNew('a'), site('b')]),
    expected: {
      stop: null,
      closes: [],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'runs the release, healthy, move open: written healthy, then the next site moves',
    decision: () => pass([onNew('a', { open: move() }), site('b')]),
    expected: {
      stop: null,
      closes: [{ slug: 'a', result: 'healthy' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'runs a newer release with a record of its own, not on the list: skipped newer-release, the others go on',
    decision: () => pass([site('a', { running: OTHER, runningReleasedAt: 200 }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'newer-release' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'older, healthy, no move open: moves',
    decision: () => pass([site('a')]),
    expected: { stop: null, action: { kind: 'move', site: 'a', from: OLD, digest: NEW } },
  },
  {
    row: 'older, healthy, but another site has a move open: waits on that site',
    decision: () => pass([onNew('x', { health: 'unhealthy', open: move({ at: 990 }) }), site('a')]),
    expected: { stop: null, action: { kind: 'wait', site: 'x' } },
  },
  {
    row: 'older, unhealthy, nothing open: skipped before any move, the next site moves',
    decision: () => pass([site('a', { health: 'unhealthy' }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'sick-or-unknown' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'older, unknown health, nothing open: skipped, the next site moves',
    decision: () => pass([site('a', { health: 'unknown' }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'sick-or-unknown' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'being created, moved or erased: skipped, the next site moves',
    decision: () => pass([site('a', { status: 'busy' }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'busy' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'erased (or a slug the register no longer lists): skipped, the next site moves',
    decision: () => pass([site('a', { status: 'erased' }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'erased' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'cannot be read, nothing open: skipped, the next site moves',
    decision: () => pass([site('a', { running: null, health: 'unknown' }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'sick-or-unknown' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'the first healthy older site in order moves, after held and sick ones',
    decision: () =>
      pass([site('a', { status: 'busy' }), site('b', { health: 'unknown' }), site('c'), site('d')]),
    expected: { stop: null, action: { kind: 'move', site: 'c', from: OLD, digest: NEW } },
  },
  {
    row: 'move open, runs from (deploy failed or stopped before it): the same deploy again',
    decision: () => pass([site('a', { open: move({ starts: 1 }) }), site('b')]),
    expected: { stop: null, action: { kind: 'move', site: 'a', from: OLD, digest: NEW } },
  },
  {
    row: 'move open, runs from, second start: the same deploy again',
    decision: () => pass([site('a', { open: move({ starts: 2 }) }), site('b')]),
    expected: { stop: null, action: { kind: 'move', site: 'a', from: OLD, digest: NEW } },
  },
  {
    row: 'move open, runs from, third start done: stopped deploy-failed, the release not blamed',
    decision: () => pass([site('a', { open: move({ starts: 3 }) }), site('b')]),
    expected: {
      stop: { reason: 'deploy-failed', site: 'a' },
      action: { kind: 'wait', site: 'a' },
    },
  },
  {
    row: 'move open, runs to, not healthy, under the limit: waits, nothing else moves',
    decision: () => pass([onNew('a', { health: 'unhealthy', open: move({ at: 950 }) }), site('b')]),
    expected: { stop: null, action: { kind: 'wait', site: 'a' } },
  },
  {
    row: 'move open, runs to, not healthy past the limit: goes back, written first; release refused',
    decision: () => pass([onNew('a', { health: 'unhealthy', open: move({ at: 800 }) }), site('b')]),
    expected: {
      stop: { reason: 'release-refused', site: 'a' },
      action: { kind: 'back', site: 'a', from: NEW, digest: OLD, record: true },
    },
  },
  {
    row: 'going back open, runs to: goes back again, no new record, stopped',
    decision: () =>
      pass([onNew('a', { health: 'unhealthy', open: move({ kind: 'back', at: 800 }) }), site('b')]),
    expected: {
      stop: { reason: 'release-refused', site: 'a' },
      action: { kind: 'back', site: 'a', from: NEW, digest: OLD, record: false },
    },
  },
  {
    row: 'going back open, nothing readable: goes back again, stopped, never forward',
    decision: () =>
      pass([
        site('a', { running: null, health: 'unknown', open: move({ kind: 'back', at: 800 }) }),
        site('b'),
      ]),
    expected: {
      stop: { reason: 'release-refused', site: 'a' },
      action: { kind: 'back', site: 'a', from: NEW, digest: OLD, record: false },
    },
  },
  {
    row: 'going back open, runs from and healthy: written sent-back, stopped',
    decision: () => pass([site('a', { open: move({ kind: 'back', at: 800 }) }), site('b')]),
    expected: {
      stop: { reason: 'release-refused', site: 'a' },
      closes: [{ slug: 'a', result: 'sent-back' }],
      action: { kind: 'nothing' },
    },
  },
  {
    row: 'move open, cannot be read, under the limit: waits',
    decision: () =>
      pass([site('a', { running: null, health: 'unknown', open: move({ at: 950 }) }), site('b')]),
    expected: { stop: null, action: { kind: 'wait', site: 'a' } },
  },
  {
    row: 'move open, cannot be read, past the limit: treated as not healthy, goes back',
    decision: () =>
      pass([site('a', { running: null, health: 'unknown', open: move({ at: 800 }) }), site('b')]),
    expected: {
      stop: { reason: 'release-refused', site: 'a' },
      action: { kind: 'back', site: 'a', from: NEW, digest: OLD, record: true },
    },
  },
  {
    row: 'a site refused this release for any site: stopped, nothing moves',
    decision: () => pass([site('a', { refused: [NEW] }), site('b')]),
    expected: { stop: { reason: 'release-refused', site: null }, action: { kind: 'nothing' } },
  },
  {
    row: 'an older refusal does not refuse a newer release',
    decision: () => pass([site('a', { refused: [OLDER_REFUSED] })]),
    expected: { stop: null, action: { kind: 'move', site: 'a', from: OLD, digest: NEW } },
  },
  {
    row: 'runs the release, sick, nothing open: skipped sick, the others go on',
    decision: () => pass([onNew('a', { health: 'unhealthy' }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'sick' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'going back, runs from, sick, under the limit from the end of the deploy: waits, no stop',
    decision: () =>
      pass([site('a', { health: 'unhealthy', open: move({ kind: 'back', at: 950 }) }), site('b')]),
    expected: { stop: null, action: { kind: 'wait', site: 'a' } },
  },
  {
    row: 'going back, runs from, sick, past the limit: stopped sent-back-sick',
    decision: () =>
      pass([site('a', { health: 'unhealthy', open: move({ kind: 'back', at: 800 }) }), site('b')]),
    expected: { stop: { reason: 'sent-back-sick', site: 'a' } },
  },
  {
    row: 'going back, runs from, sick, no end of deploy written: writes it now and waits',
    decision: () =>
      pass([
        site('a', { health: 'unhealthy', open: move({ kind: 'back', at: 800, deployedAt: null }) }),
        site('b'),
      ]),
    expected: { stop: null, stamp: 'a', action: { kind: 'wait', site: 'a' } },
  },
  {
    row: 'move open, runs to, sick, no end of deploy written: writes it now and waits',
    decision: () =>
      pass([
        onNew('a', { health: 'unhealthy', open: move({ at: 800, deployedAt: null }) }),
        site('b'),
      ]),
    expected: { stop: null, stamp: 'a', action: { kind: 'wait', site: 'a' } },
  },
  {
    row: 'move open, runs to, sick: the limit counts from the end of the deploy, not the step',
    decision: () =>
      pass([
        onNew('a', { health: 'unhealthy', open: move({ at: 800, deployedAt: 950 }) }),
        site('b'),
      ]),
    expected: { stop: null, stamp: null, action: { kind: 'wait', site: 'a' } },
  },
  {
    row: 'move open, runs to, sick, past the limit from the end of the deploy: goes back',
    decision: () =>
      pass([
        onNew('a', { health: 'unhealthy', open: move({ at: 100, deployedAt: 800 }) }),
        site('b'),
      ]),
    expected: {
      stop: { reason: 'release-refused', site: 'a' },
      action: { kind: 'back', site: 'a', from: NEW, digest: OLD, record: true },
    },
  },
  {
    row: 'move open, runs neither from nor to: stopped unexpected-image, nothing deployed',
    decision: () =>
      pass([site('a', { running: OTHER, runningReleasedAt: null, open: move() }), site('b')]),
    expected: { stop: { reason: 'unexpected-image', site: 'a' }, action: { kind: 'nothing' } },
  },
  {
    row: 'going back open, runs neither from nor to: stopped unexpected-image, nothing deployed',
    decision: () =>
      pass([
        site('a', { running: OTHER, runningReleasedAt: null, open: move({ kind: 'back' }) }),
        site('b'),
      ]),
    expected: { stop: { reason: 'unexpected-image', site: 'a' }, action: { kind: 'nothing' } },
  },
  {
    row: 'nothing open, a digest that is not a known release: skipped unknown-image, the next moves',
    decision: () => pass([site('a', { running: OTHER, runningReleasedAt: null }), site('b')]),
    expected: {
      stop: null,
      skipped: [{ slug: 'a', reason: 'unknown-image' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'older, healthy, digest not on the list of "to": skipped no-way-back, waiting, nothing moves',
    decision: () =>
      decide({
        heldBack: false,
        now: NOW,
        release: { ...RELEASE, goesBackTo: [] },
        sites: [site('a'), site('b')],
        settings: SETTINGS,
      }),
    expected: {
      stop: null,
      waiting: true,
      action: { kind: 'nothing' },
      skipped: [
        { slug: 'a', reason: 'no-way-back' },
        { slug: 'b', reason: 'no-way-back' },
      ],
    },
  },
  {
    row: 'a site not on the list is skipped no-way-back, and the next that is on it moves',
    decision: () => pass([site('a', { running: OTHER, runningReleasedAt: 50 }), site('b')]),
    expected: {
      stop: null,
      waiting: false,
      skipped: [{ slug: 'a', reason: 'no-way-back' }],
      action: { kind: 'move', site: 'b', from: OLD, digest: NEW },
    },
  },
  {
    row: 'a list naming only another digest: no site moves by itself, waiting',
    decision: () =>
      decide({
        heldBack: false,
        now: NOW,
        release: { ...RELEASE, goesBackTo: [OTHER] },
        sites: [site('a')],
        settings: SETTINGS,
      }),
    expected: { stop: null, waiting: true, action: { kind: 'nothing' } },
  },
  {
    row: 'the switch is off: nothing, whatever the sites say',
    decision: () => pass([site('a')], { ...SETTINGS, enabled: false }),
    expected: { stop: null, action: { kind: 'nothing' } },
  },
  {
    row: 'every site runs the release and is healthy: nothing',
    decision: () => pass([onNew('a'), onNew('b')]),
    expected: { stop: null, action: { kind: 'nothing' } },
  },
];

describe('the decided table: one case per row', () => {
  it.each(ROWS.map((r) => [r.row, r] as const))('%s', (_name, r) => {
    expect(r.decision()).toMatchObject(r.expected);
  });
});

describe('the dates choose only the word (change 2)', () => {
  it('a site first deployed after the release was signed still moves, when its digest is on the list', () => {
    const d = pass([site('a', { runningReleasedAt: 200 }), site('b')]);
    expect(d.stop).toBeNull();
    expect(d.skipped).toEqual([]);
    expect(d.action).toEqual({ kind: 'move', site: 'a', from: OLD, digest: NEW });
  });

  it('a newer record on a digest not on the list is newer-release, and is not waiting', () => {
    const d = pass([site('a', { running: OTHER, runningReleasedAt: 200 })]);
    expect(d.skipped).toEqual([{ slug: 'a', reason: 'newer-release' }]);
    expect(d.waiting).toBe(false);
    expect(d.action.kind).toBe('nothing');
  });

  it('a digest not on the list with no record is unknown-image, and never a move', () => {
    const d = pass([site('a', { running: OTHER, runningReleasedAt: null })]);
    expect(d.skipped).toEqual([{ slug: 'a', reason: 'unknown-image' }]);
    expect(d.action.kind).toBe('nothing');
  });

  it('a digest not on the list with an older record is no-way-back, and waiting', () => {
    const d = pass([site('a', { running: OTHER, runningReleasedAt: 50 })]);
    expect(d.skipped).toEqual([{ slug: 'a', reason: 'no-way-back' }]);
    expect(d.waiting).toBe(true);
  });
});

describe('deploy-failed is not for ever (change 4)', () => {
  const NEWER = `sha256:${'e'.repeat(64)}`;
  it('a newer release than the open move to: the old move is abandoned, and the site is a candidate for the newer', () => {
    const newer: TableRelease = { ...RELEASE, digest: NEWER, releasedAt: 300, goesBackTo: [OLD] };
    const d = decide({
      heldBack: false,
      now: NOW,
      release: newer,
      sites: [site('a', { open: move({ starts: 3, at: 900, deployedAt: null }) }), site('b')],
      settings: SETTINGS,
    });
    expect(d.stop).toBeNull();
    expect(d.closes).toEqual([{ slug: 'a', result: 'abandoned' }]);
    expect(d.action).toEqual({ kind: 'move', site: 'a', from: OLD, digest: NEWER });
  });

  it('the same release again, after three starts: still stopped deploy-failed', () => {
    const d = pass([site('a', { open: move({ starts: 3, at: 900, deployedAt: null }) })]);
    expect(d.stop).toEqual({ reason: 'deploy-failed', site: 'a' });
  });
});

describe('a site erased while its move is open (change 3)', () => {
  it('its open move is closed with result erased, and the next site moves', () => {
    const d = pass([site('a', { status: 'erased', open: move({ at: 900 }) }), site('b')]);
    expect(d.stop).toBeNull();
    expect(d.closes).toEqual([{ slug: 'a', result: 'erased' }]);
    expect(d.skipped).toEqual([{ slug: 'a', reason: 'erased' }]);
    expect(d.action).toEqual({ kind: 'move', site: 'b', from: OLD, digest: NEW });
  });
});

describe('the decided table: rows that need the whole decision', () => {
  it('a closed healthy move is never taken back a week later', () => {
    const d = pass([onNew('a', { health: 'unhealthy', open: null }), site('b')]);
    expect(d.action.kind).not.toBe('back');
    expect(d.stop).toBeNull();
  });

  it('a go-back is the image only: the action names the digest and nothing else', () => {
    const d = pass([onNew('a', { health: 'unhealthy', open: move({ at: 800 }) })]);
    expect(Object.keys(d.action).sort()).toEqual(['digest', 'from', 'kind', 'record', 'site']);
  });

  it('is deterministic: the same input gives the same decision', () => {
    const sites = [onNew('a', { open: move() }), site('b')];
    expect(pass(sites)).toEqual(pass(sites));
  });
});

/** Review of 9e2744d9: no release readable, and a release held by a site the list does not name. */
describe('no release readable: open moves are still read (review, finding 2)', () => {
  const noRelease = (sites: TableSite[]): Decision =>
    decide({ now: NOW, release: null, sites, settings: SETTINGS, heldBack: false });

  it('a sick move past the limit goes back on the image it came from, with no release, and stops', () => {
    const d = noRelease([onNew('a', { health: 'unhealthy', open: move({ at: 800 }) })]);
    expect(d.action).toEqual({
      kind: 'back',
      site: 'a',
      from: NEW,
      digest: OLD,
      record: true,
    });
    expect(d.stop).toEqual({ reason: 'release-refused', site: 'a' });
  });

  it('a move open that runs its from, with fewer than three starts, is deployed again with no release', () => {
    const d = noRelease([site('a', { open: move({ at: 900 }) })]);
    expect(d.action).toEqual({ kind: 'move', site: 'a', from: OLD, digest: NEW });
    expect(d.stop).toBeNull();
  });

  it('a going-back that is healthy on its from is closed sent-back and stops, with no release', () => {
    const d = noRelease([
      site('a', {
        open: {
          kind: 'back',
          from: OLD,
          to: NEW,
          releasedAt: 100,
          at: 800,
          deployedAt: 800,
          starts: 1,
        },
      }),
    ]);
    expect(d.closes).toEqual([{ slug: 'a', result: 'sent-back' }]);
    expect(d.stop).toEqual({ reason: 'release-refused', site: 'a' });
  });

  it('a site with nothing open and no release is left as it is: nothing to do, nothing skipped', () => {
    const d = noRelease([site('a'), site('b')]);
    expect(d.action).toEqual({ kind: 'nothing' });
    expect(d.skipped).toEqual([]);
    expect(d.stop).toBeNull();
  });
});

describe('a release held by a site the list does not name (review, finding 3)', () => {
  const held = (sites: TableSite[]): Decision =>
    decide({ now: NOW, release: RELEASE, sites, settings: SETTINGS, heldBack: true });

  it('no listed site is moved to a release held elsewhere; the stop names no site', () => {
    const d = held([site('a'), site('b')]);
    expect(d.action).toEqual({ kind: 'nothing' });
    expect(d.stop).toEqual({ reason: 'release-refused', site: null });
  });

  it('a site already running the release is still left as it is', () => {
    const d = held([onNew('a'), site('b')]);
    expect(d.action).toEqual({ kind: 'nothing' });
    expect(d.skipped).toEqual([]);
  });
});

/** Review of 3814a4ce (workspace#6140), finding 3: a busy site is not read, so its move is timed. */
describe('a busy site with a move open (review, finding 3)', () => {
  it('a move open longer than the limit is stopped move-too-long, naming the site, and nothing moves', () => {
    const d = pass([site('a', { status: 'busy', open: move({ at: 800 }) }), site('b')]);
    expect(d.stop).toEqual({ reason: 'move-too-long', site: 'a' });
    expect(d.action.kind).not.toBe('move');
    expect(d.action.kind).not.toBe('back');
  });

  it('a ready site on its from, a move open past the limit that no row closes or sends back, is stopped move-too-long, not redeployed', () => {
    const d = pass([site('a', { open: move({ at: 800 }) }), site('b')]);
    expect(d.stop).toEqual({ reason: 'move-too-long', site: 'a' });
    expect(d.action.kind).not.toBe('move');
  });

  it('a move open within the limit is skipped busy, with no stop', () => {
    const d = pass([site('a', { status: 'busy', open: move({ at: 950 }) }), site('b')]);
    expect(d.stop).toBeNull();
    expect(d.skipped).toEqual([{ slug: 'a', reason: 'busy' }]);
  });
});

// Review of 05e8dd82: every open row past the limit is stopped, whatever its kind and the site's
// state, and a stop is never cleared. Each cell is written out: kind × state × {under the limit,
// past it}. A row that names its own stop keeps the name; the others are move-too-long.
describe('every open row past the limit is stopped, whatever its kind and state (review, 05e8dd82)', () => {
  const WHEN = { under: NOW - 99, past: NOW - 101 }; // elapsed 99 and 101 against a limit of 100
  type Timing = keyof typeof WHEN;
  const openRow = (kind: 'forward' | 'back', at: number): OpenMove =>
    kind === 'back'
      ? move({ kind: 'back', from: OLD, to: NEW, at, deployedAt: at })
      : move({ at, deployedAt: at });

  interface Cell {
    readonly kind: 'forward' | 'back';
    readonly state: 'ready' | 'busy' | 'sick' | 'gone';
    readonly build: (open: OpenMove) => TableSite;
    readonly under: Decision['stop'];
    readonly past: Decision['stop'];
  }
  const CELLS: Cell[] = [
    // A forward move on a ready site that runs "from": redeployed within the limit, stuck past it.
    {
      kind: 'forward',
      state: 'ready',
      build: (open) => site('a', { running: OLD, open }),
      under: null,
      past: { reason: 'move-too-long', site: 'a' },
    },
    {
      kind: 'forward',
      state: 'busy',
      build: (open) => site('a', { status: 'busy', running: OLD, open }),
      under: null,
      past: { reason: 'move-too-long', site: 'a' },
    },
    // A forward move on a sick site that runs "to": waits within the limit, goes back past it.
    {
      kind: 'forward',
      state: 'sick',
      build: (open) => site('a', { running: NEW, health: 'unhealthy', open }),
      under: null,
      past: { reason: 'release-refused', site: 'a' },
    },
    {
      kind: 'forward',
      state: 'gone',
      build: (open) => site('a', { status: 'erased', running: OLD, open }),
      under: null,
      past: null,
    },
    // A going-back on a ready site that runs the bad release: going back again, at once.
    {
      kind: 'back',
      state: 'ready',
      build: (open) => site('a', { running: NEW, open }),
      under: { reason: 'release-refused', site: 'a' },
      past: { reason: 'release-refused', site: 'a' },
    },
    {
      kind: 'back',
      state: 'busy',
      build: (open) => site('a', { status: 'busy', running: OLD, open }),
      under: null,
      past: { reason: 'move-too-long', site: 'a' },
    },
    // A going-back on a sick site that runs "from": waits within the limit, sent-back-sick past it.
    {
      kind: 'back',
      state: 'sick',
      build: (open) => site('a', { running: OLD, health: 'unhealthy', open }),
      under: null,
      past: { reason: 'sent-back-sick', site: 'a' },
    },
    {
      kind: 'back',
      state: 'gone',
      build: (open) => site('a', { status: 'erased', running: OLD, open }),
      under: null,
      past: null,
    },
  ];

  for (const cell of CELLS) {
    for (const timing of ['under', 'past'] as Timing[]) {
      const expected = cell[timing];
      it(`${cell.kind}, ${cell.state}, ${timing} the limit: stop ${expected === null ? 'none' : expected.reason}`, () => {
        const open = openRow(cell.kind, WHEN[timing]);
        const d = pass([cell.build(open)]);
        expect(d.stop).toEqual(expected);
        if (cell.state === 'gone') expect(d.closes).toEqual([{ slug: 'a', result: 'erased' }]);
      });
    }
  }
});
