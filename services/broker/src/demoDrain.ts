import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { removeFileIfPresent, writeFileAtomic } from './atomicFile.js';
import { COLOUR_HEADER, COLOUR_UPSTREAM_ADDR } from './healthCheck.js';
import type { Colour } from './literals.js';
import { slotHealthPort, slotPort } from './slotPorts.js';

/**
 * The broker's own record of a demo drain: who made it, and which colour it
 * closed. Written before the drain flag is set and removed after the flag is
 * cleared, so a restart in between still knows the drain and its maker.
 * One file per slot, in the state directory.
 */
export interface DemoDrainRecord {
  readonly slot: string;
  /** The colour that was live when the drain was made. The only colour a drain may close while it was open. */
  readonly colour: Colour;
  /** The host the slot held when the drain was made (the broker's own slots file). */
  readonly host: string;
  readonly promotionId: string;
  /** Each colour's drain flag as it was before this drain, so undrain restores exactly that. */
  readonly prior: Readonly<Record<Colour, boolean>>;
}

/**
 * The shortest drain grace the broker accepts. The edge checks health every 2 s,
 * and on real Caddy a visitor still got through at 3.16 s, so a grace under
 * this is not a drain. The default is this value.
 */
export const EDGE_SETTLE_FLOOR_MS = 4_000;

/** The slots this interface serves. Any other slot is refused by name. */
export const DEMO_DRAIN_SLOTS: readonly string[] = ['0', '1', '2', '3', '4', '5'];

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordPath(stateDir: string, slot: SlotName): string {
  return join(stateDir, `${slot}.demo-drain.json`);
}

function isColour(value: unknown): value is Colour {
  return value === 'a' || value === 'b';
}

/** Anything not exactly this shape is refused by the caller: a record it cannot read is not a drain it may act on. */
function parseRecord(text: string): DemoDrainRecord {
  const value = JSON.parse(text) as Partial<DemoDrainRecord> | null;
  const prior = value?.prior as Partial<Record<Colour, unknown>> | undefined;
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof value.slot !== 'string' ||
    !isColour(value.colour) ||
    typeof value.host !== 'string' ||
    typeof value.promotionId !== 'string' ||
    typeof prior !== 'object' ||
    typeof prior.a !== 'boolean' ||
    typeof prior.b !== 'boolean'
  ) {
    throw new Error('demo drain record is not the expected shape');
  }
  return {
    slot: value.slot,
    colour: value.colour,
    host: value.host,
    promotionId: value.promotionId,
    prior: { a: prior.a, b: prior.b },
  };
}

/** Undefined when no drain is recorded. An unreadable record throws: the caller answers with an error rather than guessing. */
export async function readDemoDrain(
  stateDir: string,
  slot: SlotName
): Promise<DemoDrainRecord | undefined> {
  let text: string;
  try {
    text = await readFile(recordPath(stateDir, slot), 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return undefined;
    throw err;
  }
  return parseRecord(text);
}

export async function writeDemoDrain(
  stateDir: string,
  slot: SlotName,
  record: DemoDrainRecord
): Promise<void> {
  await writeFileAtomic(recordPath(stateDir, slot), JSON.stringify(record), 0o600);
}

export async function clearDemoDrain(stateDir: string, slot: SlotName): Promise<void> {
  await removeFileIfPresent(recordPath(stateDir, slot));
}

/**
 * Whether a colour's own sidecar reports its drain flag set. The sidecar
 * answers only through the slot's health router, which relays `/metrics`
 * for the one colour the header names. Never throws: anything but a clean
 * 200 carrying `drain_sidecar_drained 1` reads as not drained.
 */
export interface DrainReporter {
  isReportedDrained(slot: SlotName, colour: Colour): Promise<boolean>;
}

const DRAINED_LINE = /^drain_sidecar_drained 1$/m;

export function createHttpDrainReporter(
  host: string,
  timeoutMs: number,
  healthPortBase: number,
  appPortBase: number
): DrainReporter {
  return {
    async isReportedDrained(slot, colour) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(
          `http://${host}:${slotHealthPort(healthPortBase, slot)}/metrics`,
          {
            headers: {
              [COLOUR_HEADER]: `${COLOUR_UPSTREAM_ADDR}:${slotPort(appPortBase, slot, colour)}`,
            },
            redirect: 'manual',
            signal: controller.signal,
          }
        );
        if (response.status !== 200) {
          response.body?.cancel().catch(() => undefined);
          return false;
        }
        return DRAINED_LINE.test(await response.text());
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Polls `isDrained` until it answers true or `deadlineMs` passes. Returns
 * false on the deadline rather than throwing, so the route can say plainly
 * that the sidecar did not report drained in time.
 */
export async function waitUntilDrained(
  isDrained: () => Promise<boolean>,
  deadlineMs: number,
  pollIntervalMs = 200
): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (await isDrained()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}
