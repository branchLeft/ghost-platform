import { describe, expect, it } from 'vitest';
import {
  nextMove,
  type HealthAnswer,
  type NextMove,
  type NextMoveInput,
  type NextMoveSettings,
  type Release,
  type SiteState,
} from '../../src/nextMove.js';

const OLD = 'sha256:old';
const NEW = 'sha256:new';
const RELEASE: Release = { digest: NEW, version: '6.90.0', releasedAt: 100 };
const SETTINGS: NextMoveSettings = { enabled: true, waitMs: 100, maxHealthAgeMs: 60 };
const UNKNOWN: HealthAnswer = { state: 'unknown', at: null };

function site(slug: string, overrides: Partial<SiteState> = {}): SiteState {
  return {
    slug,
    digest: OLD,
    previousDigest: null,
    movedAt: 0,
    runningReleasedAt: 50,
    health: UNKNOWN,
    held: false,
    refusedDigests: [],
    ...overrides,
  };
}

/** A site that moved to NEW at `movedAt`, with the given health answer. */
function moved(slug: string, movedAt: number, health: HealthAnswer = UNKNOWN): SiteState {
  return site(slug, { digest: NEW, previousDigest: OLD, movedAt, runningReleasedAt: 100, health });
}

function run(overrides: Partial<NextMoveInput>): NextMove {
  return nextMove({
    now: 1000,
    release: RELEASE,
    sites: [site('test'), site('b'), site('c')],
    settings: SETTINGS,
    ...overrides,
  });
}

describe('nextMove: the switch, the inputs and the defined edge cases', () => {
  it('does nothing when the switch is off, whatever the sites say', () => {
    const sick = [moved('test', 900, { state: 'unhealthy', at: 950 })];
    expect(run({ sites: sick, settings: { ...SETTINGS, enabled: false } })).toEqual({
      kind: 'nothing',
    });
  });

  it('does nothing when there is no release', () => {
    expect(run({ release: null })).toEqual({ kind: 'nothing' });
  });

  it('does nothing when there are no sites', () => {
    expect(run({ sites: [] })).toEqual({ kind: 'nothing' });
  });

  it('moves a single site at once and then does nothing once it is healthy', () => {
    expect(run({ sites: [site('only')] })).toEqual({ kind: 'move', site: 'only', digest: NEW });
    const after = [moved('only', 1000, { state: 'healthy', at: 1010 })];
    expect(run({ now: 1020, sites: after })).toEqual({ kind: 'nothing' });
  });

  it('stops on a repeated site', () => {
    expect(run({ sites: [site('test'), site('test')] })).toEqual({
      kind: 'stop',
      reason: 'duplicate-site',
      site: 'test',
    });
  });

  it('stops on settings that are not finite or are negative', () => {
    expect(run({ settings: { ...SETTINGS, waitMs: -1 } })).toEqual({
      kind: 'stop',
      reason: 'bad-settings',
      site: null,
    });
    expect(run({ settings: { ...SETTINGS, maxHealthAgeMs: Number.NaN } }).kind).toBe('stop');
  });

  it('is deterministic: the same input gives the same answer', () => {
    const input: NextMoveInput = {
      now: 1200,
      release: RELEASE,
      sites: [moved('test', 1000, { state: 'healthy', at: 1100 }), site('b')],
      settings: SETTINGS,
    };
    expect(nextMove(input)).toEqual(nextMove(input));
  });
});

describe('nextMove: moving sites in order', () => {
  it('moves the first site first, and never a later site before it', () => {
    expect(run({ sites: [site('test'), site('b')] })).toEqual({
      kind: 'move',
      site: 'test',
      digest: NEW,
    });
  });

  it('moves one site at a time: while the site just moved runs, it waits and the next does not move', () => {
    const sites = [moved('test', 1000), site('b')];
    expect(run({ now: 1050, sites })).toEqual({ kind: 'wait', site: 'test', until: 1100 });
  });

  it('waits for the wait after a site to pass even when health is already fresh', () => {
    const sites = [moved('test', 1000, { state: 'healthy', at: 1010 }), site('b')];
    expect(run({ now: 1099, sites })).toEqual({ kind: 'wait', site: 'test', until: 1100 });
  });

  it('does not move the next site on a healthy answer given before the move', () => {
    const sites = [moved('test', 1000, { state: 'healthy', at: 990 }), site('b')];
    expect(run({ now: 1150, sites })).toEqual({ kind: 'wait', site: 'test', until: 1160 });
  });

  it('does not move the next site on a stale healthy answer', () => {
    // answered at 1010, now 1150: age 140, longer than the 60 ms limit
    const sites = [moved('test', 1000, { state: 'healthy', at: 1010 }), site('b')];
    expect(run({ now: 1150, sites })).toEqual({ kind: 'wait', site: 'test', until: 1160 });
  });

  it('moves the next site on a fresh healthy answer given after the move', () => {
    const sites = [moved('test', 1000, { state: 'healthy', at: 1120 }), site('b')];
    expect(run({ now: 1130, sites })).toEqual({ kind: 'move', site: 'b', digest: NEW });
  });

  it('does not count a healthy answer dated in the future', () => {
    const sites = [moved('test', 1000, { state: 'healthy', at: 1200 }), site('b')];
    expect(run({ now: 1150, sites })).toEqual({ kind: 'wait', site: 'test', until: 1160 });
  });

  it('stops when a held next site would move', () => {
    const sites = [moved('test', 1000, { state: 'healthy', at: 1120 }), site('b', { held: true })];
    expect(run({ now: 1130, sites })).toEqual({ kind: 'stop', reason: 'held', site: 'b' });
  });

  it('does nothing when every site runs the release and the last one is healthy', () => {
    const sites = [
      moved('test', 1000, { state: 'healthy', at: 1120 }),
      moved('b', 1130, { state: 'healthy', at: 1240 }),
    ];
    expect(run({ now: 1400, sites })).toEqual({ kind: 'nothing' });
  });

  it('does not stop a finished release whose last health answer is merely old', () => {
    const sites = [moved('test', 1000, { state: 'unknown', at: null })];
    expect(run({ now: 999999, sites })).toEqual({ kind: 'nothing' });
  });
});

describe('nextMove: unknown and stale health is never healthy', () => {
  it('waits on unknown health, then stops at the limit', () => {
    const sites = [moved('test', 1000, UNKNOWN), site('b')];
    // limit: movedAt 1000 + wait 100 + max age 60 = 1160
    expect(run({ now: 1100, sites })).toEqual({ kind: 'wait', site: 'test', until: 1160 });
    expect(run({ now: 1160, sites })).toEqual({ kind: 'wait', site: 'test', until: 1160 });
    expect(run({ now: 1161, sites })).toEqual({
      kind: 'stop',
      reason: 'health-limit',
      site: 'test',
    });
  });

  it('a stale healthy answer that never refreshes stops at the limit', () => {
    const sites = [moved('test', 1000, { state: 'healthy', at: 1110 }), site('b')];
    // fresh until 1170; a stale answer at 1171 still waits to the limit at 1160, then stops
    expect(run({ now: 1171, sites })).toEqual({
      kind: 'stop',
      reason: 'health-limit',
      site: 'test',
    });
  });
});

describe('nextMove: a sick site goes back once, and the release is then refused', () => {
  it('sends an unhealthy site back to its previous digest', () => {
    const sites = [moved('test', 1000, { state: 'unhealthy', at: 1010 }), site('b')];
    expect(run({ now: 1020, sites })).toEqual({ kind: 'back', site: 'test', digest: OLD });
  });

  it('ignores an unhealthy answer given before the move', () => {
    const sites = [moved('test', 1000, { state: 'unhealthy', at: 900 }), site('b')];
    expect(run({ now: 1020, sites })).toEqual({ kind: 'wait', site: 'test', until: 1100 });
  });

  it('refuses the release for every site once a site has been sent back from it', () => {
    const backed = [site('test', { refusedDigests: [NEW] }), site('b'), site('c')];
    expect(run({ sites: backed })).toEqual({ kind: 'stop', reason: 'release-refused', site: null });
  });

  it('refuses a release for a site that never moved, when another site was sent back from it', () => {
    const sites = [site('test'), site('b', { refusedDigests: [NEW] })];
    expect(run({ sites })).toEqual({ kind: 'stop', reason: 'release-refused', site: null });
  });

  it('a newer release is not refused by an older refusal', () => {
    const sites = [site('test', { refusedDigests: [NEW] })];
    const newer = { digest: 'sha256:newer', version: '6.91.0', releasedAt: 200 };
    expect(run({ release: newer, sites })).toEqual({
      kind: 'move',
      site: 'test',
      digest: 'sha256:newer',
    });
  });

  it('sends back a sick last site when every site runs the release', () => {
    const sites = [
      moved('test', 1000, { state: 'healthy', at: 1120 }),
      moved('b', 1130, { state: 'unhealthy', at: 1200 }),
    ];
    expect(run({ now: 1210, sites })).toEqual({ kind: 'back', site: 'b', digest: OLD });
  });

  it('stops when a site with no previous digest would go back', () => {
    const sites = [
      { ...moved('test', 1000, { state: 'unhealthy', at: 1010 }), previousDigest: null },
    ];
    expect(run({ now: 1020, sites })).toEqual({
      kind: 'stop',
      reason: 'no-previous-digest',
      site: 'test',
    });
  });

  it('stops rather than send a held site back', () => {
    const sites = [{ ...moved('test', 1000, { state: 'unhealthy', at: 1010 }), held: true }];
    expect(run({ now: 1020, sites })).toEqual({ kind: 'stop', reason: 'held', site: 'test' });
  });
});

describe('nextMove: a release older than what a site runs never moves it', () => {
  it('stops when a site runs a release newer than this one', () => {
    const sites = [site('test', { runningReleasedAt: 500 })];
    expect(run({ sites })).toEqual({
      kind: 'stop',
      reason: 'release-older-than-running',
      site: 'test',
    });
  });

  it('a release as new as what a site runs is not older', () => {
    const sites = [site('test', { runningReleasedAt: RELEASE.releasedAt })];
    expect(run({ sites })).toEqual({ kind: 'move', site: 'test', digest: NEW });
  });
});

describe('nextMove: a held site stops the rollout before it', () => {
  it('stops on a held first site', () => {
    expect(run({ sites: [site('test', { held: true })] })).toEqual({
      kind: 'stop',
      reason: 'held',
      site: 'test',
    });
  });
});

describe('nextMove: a walk of three sites from release to all moved', () => {
  // The walk applies each move and back to the site list, and feeds each row's health answer
  // in before the pass. Each row states the answer the pass must give.
  type Row = {
    readonly now: number;
    readonly answer?: { readonly slug: string; readonly health: HealthAnswer };
    readonly expect: NextMove;
  };

  function walk(rows: readonly Row[]): void {
    let sites: SiteState[] = [site('test'), site('b'), site('c')];
    for (const row of rows) {
      if (row.answer !== undefined) {
        const { slug, health } = row.answer;
        sites = sites.map((s) => (s.slug === slug ? { ...s, health } : s));
      }
      const answer = nextMove({ now: row.now, release: RELEASE, sites, settings: SETTINGS });
      expect(answer, `at ${row.now}`).toEqual(row.expect);
      if (answer.kind === 'move') {
        sites = sites.map((s) =>
          s.slug === answer.site
            ? {
                ...s,
                digest: answer.digest,
                previousDigest: s.digest,
                movedAt: row.now,
                runningReleasedAt: RELEASE.releasedAt,
              }
            : s
        );
      }
    }
  }

  it('moves all three sites in order, each after its wait and a fresh healthy answer', () => {
    walk([
      { now: 1000, expect: { kind: 'move', site: 'test', digest: NEW } },
      { now: 1050, expect: { kind: 'wait', site: 'test', until: 1100 } },
      { now: 1100, expect: { kind: 'wait', site: 'test', until: 1160 } },
      {
        now: 1120,
        answer: { slug: 'test', health: { state: 'healthy', at: 1120 } },
        expect: { kind: 'move', site: 'b', digest: NEW },
      },
      { now: 1200, expect: { kind: 'wait', site: 'b', until: 1220 } },
      {
        now: 1240,
        answer: { slug: 'b', health: { state: 'healthy', at: 1240 } },
        expect: { kind: 'move', site: 'c', digest: NEW },
      },
      // c is the last site: every site runs the release, so nothing moves next.
      { now: 1250, expect: { kind: 'nothing' } },
      {
        now: 1300,
        answer: { slug: 'c', health: { state: 'healthy', at: 1300 } },
        expect: { kind: 'nothing' },
      },
    ]);
  });

  it('the second site turns sick: it goes back once, then the release is refused', () => {
    walk([
      { now: 1000, expect: { kind: 'move', site: 'test', digest: NEW } },
      {
        now: 1120,
        answer: { slug: 'test', health: { state: 'healthy', at: 1120 } },
        expect: { kind: 'move', site: 'b', digest: NEW },
      },
      {
        now: 1200,
        answer: { slug: 'b', health: { state: 'unhealthy', at: 1200 } },
        expect: { kind: 'back', site: 'b', digest: OLD },
      },
    ]);
    // The pass after the back: b runs its old digest and the release is refused.
    const sites = [
      site('test', {
        digest: NEW,
        previousDigest: OLD,
        movedAt: 1000,
        runningReleasedAt: 100,
        health: { state: 'healthy', at: 1120 },
      }),
      site('b', { digest: OLD, previousDigest: null, refusedDigests: [NEW] }),
      site('c'),
    ];
    expect(nextMove({ now: 1210, release: RELEASE, sites, settings: SETTINGS })).toEqual({
      kind: 'stop',
      reason: 'release-refused',
      site: null,
    });
  });
});
