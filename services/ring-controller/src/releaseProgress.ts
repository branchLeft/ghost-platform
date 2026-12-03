import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from './atomicFile.js';
import type { Held, HoldReason } from './ringController.js';
import { RING_ORDER } from './rings.js';

/**
 * Where one release has got to, saved after every step so the next tick
 * resumes there. See README.md in this directory for the step table and
 * for what each write-ahead value stands for.
 */

export const PROGRESS_FORMAT = 1;

export type ProgressPhase =
  'gates' | 'ring-enter' | 'ring-bump' | 'ring-bake' | 'ring-promote' | 'completed' | 'held';

/** `bumping` is written before the bump starts, so a stop inside it is never mistaken for "not started". */
export type BumpProgress = 'pending' | 'bumping' | 'done';

/** `recording` is written before the promotion record is appended; `recorded` after it, before the old colour is stopped. */
export type PromotionProgress = 'pending' | 'recording' | 'recorded' | 'closed';

export interface ProgressMember {
  tenantId: string;
  engine: 'sqlite' | 'mysql';
  bump: BumpProgress;
  promotion: PromotionProgress;
}

export interface ReleaseProgress {
  format: typeof PROGRESS_FORMAT;
  /** Counts saves, from 1. A load that finds it lower than the last one this process saw is a rolled-back file. */
  seq: number;
  digest: string;
  version: string;
  phase: ProgressPhase;
  /** Index into `RING_ORDER` of the ring being worked. Meaningful from `ring-enter` on. */
  ringIndex: number;
  /** True once a MySQL canary in the canary ring has been promoted. */
  mysqlCanaryReady: boolean;
  /** Epoch milliseconds from `clock.now()`: the controller's clock must be wall time, since it outlives the process. */
  ringStartedAt?: number;
  bakeEndsAt?: number;
  members: ProgressMember[];
  /** Only with `phase: 'held'`. */
  held?: Held;
  /** Only with `phase: 'held'`: the hold sink has accepted it. False means the next tick raises it again. */
  holdRaised?: boolean;
}

/** The saved progress cannot be trusted. The tick refuses to run; it never starts over. */
export class ReleaseProgressCorruptError extends Error {
  constructor(readonly why: string) {
    super(`release progress refused: ${why}`);
    this.name = 'ReleaseProgressCorruptError';
  }
}

export interface ReleaseProgressStore {
  /** `undefined` only when no progress was ever saved. Anything unreadable or untrusted throws `ReleaseProgressCorruptError`. */
  load(): Promise<ReleaseProgress | undefined>;
  save(progress: ReleaseProgress): Promise<void>;
}

const PHASES: ReadonlySet<string> = new Set<ProgressPhase>([
  'gates',
  'ring-enter',
  'ring-bump',
  'ring-bake',
  'ring-promote',
  'completed',
  'held',
]);
const BUMP: ReadonlySet<string> = new Set<BumpProgress>(['pending', 'bumping', 'done']);
const PROMOTION: ReadonlySet<string> = new Set<PromotionProgress>([
  'pending',
  'recording',
  'recorded',
  'closed',
]);
const HOLD_REASONS: ReadonlySet<string> = new Set<HoldReason>([
  'consent-required',
  'restore-drill-unmet',
  'version-not-eligible',
  'gate-red',
  'gate-digest-mismatch',
  'bump-not-done',
  'unhealthy',
  'reported-error',
  'probe-failed',
  'promotion-record-failed',
  'no-mysql-in-ring-0',
]);

function checksumOf(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/** The file's text: one JSON line of the progress, then the SHA-256 of that line. A torn or edited file fails the second. */
export function serialiseProgress(progress: ReleaseProgress): string {
  const body = JSON.stringify(progress);
  return `${body}\n${checksumOf(body)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function refuse(why: string): never {
  throw new ReleaseProgressCorruptError(why);
}

function parseMember(value: unknown, index: number): ProgressMember {
  if (!isRecord(value)) return refuse(`member ${index} is not an object`);
  const { tenantId, engine, bump, promotion } = value;
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    return refuse(`member ${index} has no tenant id`);
  }
  if (engine !== 'sqlite' && engine !== 'mysql') return refuse(`member ${index} has no engine`);
  if (typeof bump !== 'string' || !BUMP.has(bump)) return refuse(`member ${index} has a bad bump`);
  if (typeof promotion !== 'string' || !PROMOTION.has(promotion)) {
    return refuse(`member ${index} has a bad promotion`);
  }
  return { tenantId, engine, bump, promotion } as ProgressMember;
}

function parseHeld(value: unknown): Held {
  if (!isRecord(value)) return refuse('the held record is not an object');
  const { status, at, reason, digest, version, tenantId, detail } = value;
  const atOk =
    at === 'preflight' ||
    at === 'gates' ||
    (typeof at === 'string' && (RING_ORDER as readonly string[]).includes(at));
  if (status !== 'held' || !atOk) return refuse('the held record has a bad status or place');
  if (typeof reason !== 'string' || !HOLD_REASONS.has(reason)) {
    return refuse('the held record has an unknown reason');
  }
  if (typeof digest !== 'string' || typeof version !== 'string') {
    return refuse('the held record has no digest or version');
  }
  if (tenantId !== undefined && typeof tenantId !== 'string') return refuse('bad held tenant id');
  if (detail !== undefined && typeof detail !== 'string') return refuse('bad held detail');
  return {
    status: 'held',
    at,
    reason,
    digest,
    version,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(detail === undefined ? {} : { detail }),
  } as Held;
}

/**
 * Parses and checks a saved file. Throws `ReleaseProgressCorruptError` for
 * an empty or torn file, a checksum that does not match, JSON of the wrong
 * shape, a value outside its set, or fields that contradict the phase. Never
 * returns a guess.
 */
export function parseProgress(text: string): ReleaseProgress {
  const lines = text.split('\n');
  if (lines.length !== 3 || lines[2] !== '' || lines[0] === '' || lines[1] === '') {
    return refuse('the file is not one record and its checksum');
  }
  const [body, sum] = lines as [string, string, string];
  if (checksumOf(body) !== sum) return refuse('the checksum does not match');
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return refuse('the record is not JSON');
  }
  if (!isRecord(value)) return refuse('the record is not an object');
  if (value.format !== PROGRESS_FORMAT) return refuse('the format is not one this build reads');
  const { seq, digest, version, phase, ringIndex, mysqlCanaryReady, members } = value;
  if (!finiteNumber(seq) || !Number.isInteger(seq) || seq < 1) return refuse('bad seq');
  if (typeof digest !== 'string' || digest.length === 0) return refuse('no digest');
  if (typeof version !== 'string') return refuse('no version');
  if (typeof phase !== 'string' || !PHASES.has(phase)) return refuse('unknown phase');
  if (!Number.isInteger(ringIndex) || (ringIndex as number) < 0) return refuse('bad ring index');
  if ((ringIndex as number) >= RING_ORDER.length) return refuse('ring index outside the rings');
  if (typeof mysqlCanaryReady !== 'boolean') return refuse('bad mysqlCanaryReady');
  if (!Array.isArray(members)) return refuse('members is not a list');
  const parsedMembers = members.map(parseMember);
  const { ringStartedAt, bakeEndsAt, held, holdRaised } = value;
  if (ringStartedAt !== undefined && !finiteNumber(ringStartedAt))
    return refuse('bad ringStartedAt');
  if (bakeEndsAt !== undefined && !finiteNumber(bakeEndsAt)) return refuse('bad bakeEndsAt');
  if ((phase === 'held') !== (held !== undefined)) return refuse('held and phase disagree');
  if ((phase === 'held') !== (holdRaised !== undefined))
    return refuse('holdRaised and phase disagree');
  if (holdRaised !== undefined && typeof holdRaised !== 'boolean') return refuse('bad holdRaised');

  const ringPhase = phase === 'ring-bump' || phase === 'ring-bake' || phase === 'ring-promote';
  if (ringPhase && ringStartedAt === undefined) return refuse(`${phase} has no ringStartedAt`);
  if ((phase === 'ring-bake' || phase === 'ring-promote') && bakeEndsAt === undefined) {
    return refuse(`${phase} has no bakeEndsAt`);
  }
  const bumpsAllDone = parsedMembers.every((member) => member.bump === 'done');
  const promotionStarted = parsedMembers.some((member) => member.promotion !== 'pending');
  if (promotionStarted && !bumpsAllDone)
    return refuse('a promotion began before every bump was done');
  if (phase === 'ring-bump' && promotionStarted)
    return refuse('a promotion began during the bumps');
  if (phase === 'ring-promote' && !bumpsAllDone)
    return refuse('promoting before every bump was done');

  return {
    format: PROGRESS_FORMAT,
    seq,
    digest,
    version,
    phase: phase as ProgressPhase,
    ringIndex: ringIndex as number,
    mysqlCanaryReady,
    ...(ringStartedAt === undefined ? {} : { ringStartedAt }),
    ...(bakeEndsAt === undefined ? {} : { bakeEndsAt }),
    members: parsedMembers,
    ...(held === undefined ? {} : { held: parseHeld(held) }),
    ...(holdRaised === undefined ? {} : { holdRaised }),
  };
}

function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | undefined)?.code;
}

/**
 * The progress in one file, written atomically (temp file, fsync, rename,
 * fsync the directory). A file that is there but cannot be trusted is
 * refused, never replaced: a tick that started over could bump a ring twice.
 * `save` also refuses to go backwards, so a stale writer cannot undo a step.
 */
export function createFileReleaseProgressStore(path: string): ReleaseProgressStore {
  let lastSeq = 0;
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (err) {
        if (errorCode(err) === 'ENOENT') return undefined;
        throw err;
      }
      const progress = parseProgress(text);
      lastSeq = Math.max(lastSeq, progress.seq);
      return progress;
    },
    async save(progress) {
      if (progress.seq <= lastSeq) {
        throw new ReleaseProgressCorruptError(
          `refusing to save seq ${progress.seq} after seq ${lastSeq}`
        );
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, serialiseProgress(progress));
      lastSeq = progress.seq;
    },
  };
}

/** An in-memory store for tests and drills: the same refusals, no file. */
export function createMemoryReleaseProgressStore(
  initial?: ReleaseProgress
): ReleaseProgressStore & { text(): string | undefined; setText(text: string): void } {
  let text = initial === undefined ? undefined : serialiseProgress(initial);
  return {
    async load() {
      return text === undefined ? undefined : parseProgress(text);
    },
    async save(progress) {
      text = serialiseProgress(progress);
    },
    text: () => text,
    setText: (next) => {
      text = next;
    },
  };
}
