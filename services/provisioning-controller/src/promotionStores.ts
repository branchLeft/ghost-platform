/**
 * The promotion's durable files, in the controller's own directory (workspace#5355):
 * - the ledger: one append-only line per fact, written and synced before the step goes on;
 * - the spool: the encrypted bundle, a file at a time, replaced whole and removed once the import passed;
 * - the failed marks: one line per promotion that stopped, naming the step;
 * - the demo bindings: which slots a demo is on, read from a file the portal's lifecycle places.
 *
 * Nothing here holds a key, a bundle in plain text or an address. A file that is not the
 * controller's own (a link, another user's, readable by others) is refused.
 */

import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  readdirSync,
  statfsSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { StepId } from './plan.js';
import {
  type AttemptEvent,
  type AttemptLedger,
  type BundleSpool,
  type DemoBinding,
  type LedgerStep,
  type PromotionMarks,
} from './promotionHosts.js';
import { MAX_BUNDLE_BYTES, isPromotionId } from './promotionImport.js';

export class PromotionStoreError extends Error {
  constructor(readonly problem: string) {
    super(`the promotion's files cannot be used: ${problem}`);
    this.name = 'PromotionStoreError';
  }
}

const OTHERS = 0o077;

function requirePromotionId(id: string): string {
  if (!isPromotionId(id)) throw new PromotionStoreError('a promotion id is not well formed');
  return id;
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Opens a regular file this user owns that others cannot reach, or says why not. */
function openOwn(path: string, flags: number): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW);
  const info = fstatSync(fd);
  if (!info.isFile()) {
    closeSync(fd);
    throw new PromotionStoreError('a file is not a regular file');
  }
  if (info.uid !== process.getuid?.() || (info.mode & OTHERS) !== 0) {
    closeSync(fd);
    throw new PromotionStoreError('a file is not private to the controller');
  }
  return fd;
}

const LEDGER_STEPS: readonly LedgerStep[] = [
  'import-key',
  'drain-asked',
  'failure',
  'failure-marked',
  'import-reset',
  'publishing-told',
  'reopen-refused',
  'stopped-after-publish',
  'person-needed',
  'drain-demo',
  'export-demo',
  'bundle-stored',
  'import-sent',
  'import-passed',
  'undrain-pending',
  'undrain',
  'demo-gone',
  'publish-attempt',
];

const zEvent = z.strictObject({
  promotionId: z.string().min(1),
  step: z.enum(LEDGER_STEPS as [LedgerStep, ...LedgerStep[]]),
  at: z.string().min(1),
  attemptId: z.string().min(1).optional(),
  recipient: z.string().min(1).optional(),
  drainSlot: z.string().min(1).optional(),
  hostname: z.string().min(1).optional(),
  failedStep: z.string().min(1).max(64).optional(),
  reason: z.string().max(200).optional(),
  approvalId: z.string().min(1).max(128).optional(),
});

/** One file per promotion, one JSON line per event. A last line with no newline was never confirmed and is not read. */
export class FileAttemptLedger implements AttemptLedger {
  constructor(private readonly dir: string) {}

  async promotions(): Promise<readonly string[]> {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .map((n) => /^ledger-(.+)\.jsonl$/.exec(n)?.[1])
      .filter((id): id is string => id !== undefined && isPromotionId(id));
  }

  private path(promotionId: string): string {
    return join(this.dir, `ledger-${requirePromotionId(promotionId)}.jsonl`);
  }

  async append(event: AttemptEvent): Promise<void> {
    const parsed = zEvent.safeParse(event);
    if (!parsed.success) throw new PromotionStoreError('a ledger event is not well formed');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = this.path(event.promotionId);
    const existed = (() => {
      try {
        closeSync(openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW));
        return true;
      } catch {
        return false;
      }
    })();
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600
    );
    try {
      // A line cut short by a crash was never confirmed: cut it off, or the next line joins onto it.
      const held = readFileSync(fd, 'utf8');
      const whole = held.endsWith('\n') ? held.length : held.lastIndexOf('\n') + 1;
      if (whole < held.length) {
        ftruncateSync(fd, Buffer.byteLength(held.slice(0, whole), 'utf8'));
        fsyncSync(fd);
      }
      writeSync(fd, `${JSON.stringify(parsed.data)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!existed) syncDirectory(this.dir);
  }

  async history(promotionId: string): Promise<readonly AttemptEvent[]> {
    const path = this.path(promotionId);
    let fd: number;
    try {
      fd = openOwn(path, constants.O_RDONLY);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return [];
      throw error;
    }
    let text: string;
    try {
      text = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
    const events: AttemptEvent[] = [];
    for (const line of complete.split('\n')) {
      if (line === '') continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        throw new PromotionStoreError('the ledger has a line that is not JSON');
      }
      const parsed = zEvent.safeParse(json);
      if (!parsed.success || parsed.data.promotionId !== promotionId) {
        throw new PromotionStoreError('the ledger has a line that is not this promotion’s event');
      }
      events.push(parsed.data);
    }
    return events;
  }
}

/** The bundle, encrypted, one file per promotion, replaced whole. */
export class FileBundleSpool implements BundleSpool {
  constructor(
    private readonly dir: string,
    private readonly ceiling: number = MAX_BUNDLE_BYTES
  ) {}

  private path(promotionId: string): string {
    return join(this.dir, `bundle-${requirePromotionId(promotionId)}.age`);
  }

  async put(promotionId: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength === 0 || bytes.byteLength > this.ceiling) {
      throw new PromotionStoreError('a bundle is empty or over the size ceiling');
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const free = statfsSync(this.dir);
    if (free.bavail * free.bsize < bytes.byteLength * 2) {
      throw new PromotionStoreError('there is not enough free space for the bundle');
    }
    const path = this.path(promotionId);
    const temporary = `${path}.${String(process.pid)}.tmp`;
    try {
      const fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        0o600
      );
      try {
        writeSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      syncDirectory(this.dir);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  async take(promotionId: string): Promise<Uint8Array | undefined> {
    let fd: number;
    try {
      fd = openOwn(this.path(promotionId), constants.O_RDONLY);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      return new Uint8Array(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  }

  async drop(promotionId: string): Promise<void> {
    rmSync(this.path(promotionId), { force: true });
    try {
      syncDirectory(this.dir);
    } catch {
      // The directory is not there yet: nothing was ever spooled.
    }
  }
}

/** One line per failed promotion, naming the step. PROMOTED is the store's, passed in. */
export class FileFailedMarks {
  constructor(private readonly dir: string) {}

  async markFailed(promotionId: string, step: StepId, at: string): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fd = openSync(
      join(this.dir, 'failed.jsonl'),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600
    );
    try {
      writeSync(
        fd,
        `${JSON.stringify({ promotionId: requirePromotionId(promotionId), step, at })}\n`
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

/** What a promotion's PROMOTED is recorded in: the store's `markPromoted` outcome. */
export interface PromotedRecord {
  markPromoted(promotionId: string): string;
  isPromoted(promotionId: string): boolean;
}

export function promotionMarks(
  failed: FileFailedMarks,
  promoted: PromotedRecord,
  now: () => Date
): PromotionMarks {
  return {
    markFailed: (promotionId, step) => failed.markFailed(promotionId, step, now().toISOString()),
    markPromoted: async (promotionId) => promoted.markPromoted(promotionId),
    isPromoted: async (promotionId) => promoted.isPromoted(promotionId),
  };
}

const zBindings = z.strictObject({
  bindings: z.array(
    z.strictObject({
      demoId: z.string().min(1),
      exportSlot: z.string().regex(/^demo-[0-9]{1,2}$/),
      drainSlot: z.string().regex(/^[0-5]$/),
    })
  ),
});

/**
 * Which slots a demo is on: the demo host's own name (`demo-3`) and the broker's number (`0` to
 * `5`), read from the file the portal's lifecycle places. The hostname is not here: it is the
 * demo's own address in the store, so a demo that has moved is a hostname the broker refuses.
 */
export function readDemoBindings(path: string): ReadonlyMap<string, Omit<DemoBinding, 'hostname'>> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new PromotionStoreError('the demo bindings file cannot be opened');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o022) !== 0) {
      throw new PromotionStoreError(
        'the demo bindings file is not a regular file only its owner can write'
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new PromotionStoreError('the demo bindings file is not JSON');
    }
    const parsed = zBindings.safeParse(json);
    if (!parsed.success)
      throw new PromotionStoreError('the demo bindings file has the wrong shape');
    const map = new Map<string, Omit<DemoBinding, 'hostname'>>();
    for (const entry of parsed.data.bindings) {
      if (map.has(entry.demoId)) throw new PromotionStoreError('a demo is bound twice');
      map.set(entry.demoId, { exportSlot: entry.exportSlot, drainSlot: entry.drainSlot });
    }
    return map;
  } finally {
    closeSync(fd);
  }
}
