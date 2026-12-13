import { constants } from 'node:fs';
import { link, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { PermanentStepError } from './errors.js';

/**
 * The hostnames this controller has published on the tenant edge, and which slot holds each. It is
 * the controller's own record: the edge's descriptor directory is the edge's, and the controller
 * has no verb that reads it. The record is what lets the controller refuse, before it sends
 * anything, a name another tenant already holds.
 *
 * One file per hostname, named for it, holding the slot's name. A claim is made by linking a
 * finished file into place, so a name is never seen half-written and two controllers racing for one
 * name cannot both win. A file that holds anything but a slot name is read as held by someone
 * else: the record fails closed.
 */
export type HoldResult = 'held' | 'already' | 'taken';

export interface PublishedHostnames {
  /**
   * Records that `slot` holds `hostname`. `held` when it did not before, `already` when it did,
   * `taken` when another slot holds it (nothing is changed then).
   */
  hold(hostname: string, slot: string): Promise<HoldResult>;
  /** Removes the record of `hostname` when `slot` holds it, and never when another slot does. */
  unhold(hostname: string, slot: string): Promise<void>;
  /** The names `slot` holds, sorted. */
  heldBy(slot: string): Promise<string[]>;
}

const SLOT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_NAME = 253;
const MAX_RECORD_BYTES = 256;

const isHostname = (name: string): boolean =>
  name.length <= MAX_NAME && name.split('.').every((label) => LABEL.test(label));

type Handle = Awaited<ReturnType<typeof open>>;

const code = (e: unknown): string | undefined => (e as { code?: string }).code;

export class FileEdgeHostnames implements PublishedHostnames {
  /** `dir` is a directory the controller owns, inside its state directory. */
  constructor(private readonly dir: string) {}

  private check(hostname: string, slot: string): void {
    if (!isHostname(hostname)) {
      throw new PermanentStepError('the hostname is not one the record can hold');
    }
    if (!SLOT.test(slot)) throw new PermanentStepError('the slot is not a valid slot name');
  }

  async hold(hostname: string, slot: string): Promise<HoldResult> {
    this.check(hostname, slot);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const finished = join(this.dir, `.${randomBytes(8).toString('hex')}.tmp`);
    const file = await open(
      finished,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    try {
      await file.writeFile(`${slot}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(finished, join(this.dir, hostname));
      return 'held';
    } catch (e) {
      if (code(e) !== 'EEXIST') throw e;
      return (await this.holder(hostname)) === slot ? 'already' : 'taken';
    } finally {
      await unlink(finished).catch(() => undefined);
    }
  }

  async unhold(hostname: string, slot: string): Promise<void> {
    this.check(hostname, slot);
    if ((await this.holder(hostname)) !== slot) return;
    await unlink(join(this.dir, hostname)).catch((e: unknown) => {
      if (code(e) !== 'ENOENT') throw e;
    });
  }

  async heldBy(slot: string): Promise<string[]> {
    if (!SLOT.test(slot)) throw new PermanentStepError('the slot is not a valid slot name');
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if (code(e) === 'ENOENT') return [];
      throw e;
    }
    const held: string[] = [];
    for (const name of names.filter((n) => !n.startsWith('.')).sort()) {
      if ((await this.holder(name)) === slot) held.push(name);
    }
    return held;
  }

  /** The slot a name's file holds, `undefined` when there is no file, `''` when it holds nothing usable. */
  private async holder(hostname: string): Promise<string | undefined> {
    let file: Handle;
    try {
      file = await open(
        join(this.dir, hostname),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
    } catch (e) {
      if (code(e) === 'ENOENT') return undefined;
      return '';
    }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_RECORD_BYTES) return '';
      const text = (await file.readFile('utf8')).trim();
      return SLOT.test(text) ? text : '';
    } finally {
      await file.close();
    }
  }
}
