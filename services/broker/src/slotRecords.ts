/**
 * The slot record file the export reads: one file, keyed by the export's slot
 * name, with the demo UUID, the live colour's port, the hostname and the colour.
 *
 * Every field comes from the broker's own state (`SlotState`), so a rebuild at
 * start gives the same file as the last write. The whole file is written to a
 * temp file and swapped in by rename (`writeFileAtomic`), mode 0644, so the
 * export, which reads it as root, never sees a half-written file.
 *
 * Writes run one at a time inside this process, so two slots publishing at once
 * cannot overwrite each other with a view that misses the other's latest state.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomicFile.js';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { Colour } from './literals.js';
import { slotPort } from './slotPorts.js';
import { readSlotState, type SlotState } from './stateStore.js';

/** The format version written at the top of the file. */
export const SLOT_RECORDS_VERSION = 1;

/** The file name, inside the records directory. Fixed: the export reads this name. */
export const SLOT_RECORDS_FILE = 'slot-records.json';

export interface SlotRecordEntry {
  /** The demo's UUID. Absent when the reconcile that set the slot sent no `demoId`. */
  readonly demo_id?: string;
  /** The app port of the live colour. */
  readonly port: number;
  readonly hostname: string;
  /** The live colour. */
  readonly colour: string;
  /** UTC, `YYYY-MM-DDTHH:MM:SSZ`. Moves only when the entry's content changes. */
  readonly updated_at: string;
}

/** The export's name for a broker slot: broker slot `3` is export slot `demo-3`. */
export function exportSlotName(slot: string): string {
  return `demo-${slot}`;
}

export interface SlotRecordsConfig {
  readonly stateDir: string;
  readonly recordsDir: string;
  readonly slotLiterals: readonly string[];
  readonly appPortBase: number;
  /** The colour a fresh deploy runs in; the claim's record names it before the colour is set. */
  readonly freshColour: Colour;
  readonly now: () => Date;
  /** Writes the file. Defaults to an atomic rename at mode 0644; a test may inject a failing one. */
  readonly write?: (path: string, content: string) => Promise<void>;
  /** Leaves this slot out of the file: used when its record could not be written, so the export refuses it. */
  readonly withhold?: string;
}

/** What one slot's record says, from its state, or `undefined` when it has none. */
export function entryFor(
  state: SlotState,
  slot: string,
  config: Pick<SlotRecordsConfig, 'appPortBase' | 'freshColour'>
): Omit<SlotRecordEntry, 'updated_at'> | undefined {
  if (state.phase === 'free' || state.hostname === undefined) return undefined;
  const colour: Colour | undefined =
    state.colour ?? (state.phase === 'preparing' ? config.freshColour : undefined);
  if (colour === undefined) return undefined;
  const port = slotPort(config.appPortBase, slot as SlotName, colour);
  return {
    ...(state.demoId === undefined ? {} : { demo_id: state.demoId }),
    port,
    hostname: state.hostname,
    colour,
  };
}

let queue: Promise<void> = Promise.resolve();

/**
 * Rebuilds the whole file from the broker's state and swaps it in. Called after
 * each state change that moves a record, and once at start.
 */
export function publishSlotRecords(config: SlotRecordsConfig): Promise<void> {
  const run = queue.then(() => writeRecords(config));
  queue = run.catch(() => undefined);
  return run;
}

type Document = Record<string, SlotRecordEntry | number>;

async function readPrevious(recordsDir: string): Promise<Record<string, SlotRecordEntry>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(recordsDir, SLOT_RECORDS_FILE), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    return parsed as Record<string, SlotRecordEntry>;
  } catch {
    return {};
  }
}

function sameContent(
  a: SlotRecordEntry | undefined,
  b: Omit<SlotRecordEntry, 'updated_at'>
): boolean {
  return (
    a !== undefined &&
    a.demo_id === b.demo_id &&
    a.port === b.port &&
    a.hostname === b.hostname &&
    a.colour === b.colour
  );
}

async function writeRecords(config: SlotRecordsConfig): Promise<void> {
  const previous = await readPrevious(config.recordsDir);
  const now = config
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
  const doc: Document = { version: SLOT_RECORDS_VERSION };
  for (const slot of config.slotLiterals) {
    if (slot === config.withhold) continue;
    const state = await readSlotState(config.stateDir, slot as SlotName);
    const entry = entryFor(state, slot, config);
    if (entry === undefined) continue;
    const name = exportSlotName(slot);
    const prior = previous[name];
    doc[name] = {
      ...entry,
      updated_at: sameContent(prior, entry) && prior !== undefined ? prior.updated_at : now,
    };
  }
  await mkdir(config.recordsDir, { recursive: true, mode: 0o755 });
  const path = join(config.recordsDir, SLOT_RECORDS_FILE);
  const content = JSON.stringify(doc);
  await (config.write ?? ((p, c) => writeFileAtomic(p, c, 0o644)))(path, content);
}
