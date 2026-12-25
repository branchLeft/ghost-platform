import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { slotDir } from './slotPorts.js';
import type { Artefact } from './render.js';

/** Ghost's three separate storage adapters; every one must name the source. */
const STORAGE_FEATURES = ['images', 'media', 'files'] as const;

/** The only value the scanning adapter treats as a real verdict source. */
const PRODUCTION = 'production';

const VERDICT_SOURCE_LINE =
  /^\s*["']?storage__(images|media|files)__verdictSource["']?\s*:\s*(.*?)\s*$/;

/** A scalar as render-core writes it: single-quoted, or bare. Anything else is no match. */
function scalarValue(raw: string): string | undefined {
  const quoted = /^'([^']*)'$/.exec(raw) ?? /^"([^"\\]*)"$/.exec(raw);
  if (quoted) return quoted[1];
  return /^[^\s'"#]+$/.test(raw) ? raw : undefined;
}

/**
 * Whether a rendered `compose.yml` names the production verdict source for
 * every storage feature. Fails closed: `true` only when each of `images`,
 * `media` and `files` has a `storage__<feature>__verdictSource` line and
 * every such line (a compose file carries one set per colour) is exactly
 * `production`. An absent key, any other value, an unparsable value and an
 * empty file are all `false`.
 */
export function composeNamesProductionVerdictSource(compose: string): boolean {
  const seen = new Map<string, string[]>();
  for (const line of compose.split('\n')) {
    const match = VERDICT_SOURCE_LINE.exec(line);
    const feature = match?.[1];
    if (feature === undefined) continue;
    const values = seen.get(feature) ?? [];
    values.push(scalarValue(match?.[2] ?? '') ?? '');
    seen.set(feature, values);
  }
  return STORAGE_FEATURES.every((feature) => {
    const values = seen.get(feature);
    return values !== undefined && values.length > 0 && values.every((v) => v === PRODUCTION);
  });
}

/**
 * What a claim on one slot would render, as `/reconcile` would write it: the
 * same descriptor builder and the same renderer. Supplied by the caller; the
 * reader only ever reads what it returns.
 */
export type ClaimProbe = (slot: SlotName) => Promise<readonly Artefact[]>;

/**
 * Whether the slot's `compose.yml` names the production source, or, for a slot
 * nobody has claimed (no file yet), whether a claim on it would name it.
 *
 * A rendered file is read as it is. A missing file is answered only by the
 * probe, and only when the probe renders a `compose.yml` that names production
 * for every feature; a probe that throws, renders no compose file or names
 * anything else is `false`. With no probe a missing file is `false`. A file
 * that exists but cannot be read is `false`.
 */
export async function slotNamesProductionVerdictSource(
  slotDirBase: string,
  slot: SlotName,
  probe?: ClaimProbe
): Promise<boolean> {
  let compose: string;
  try {
    compose = await readFile(join(slotDir(slotDirBase, slot), 'compose.yml'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || probe === undefined) return false;
    return probeNamesProductionVerdictSource(probe, slot);
  }
  return composeNamesProductionVerdictSource(compose);
}

async function probeNamesProductionVerdictSource(
  probe: ClaimProbe,
  slot: SlotName
): Promise<boolean> {
  try {
    const artefacts = await probe(slot);
    const compose = artefacts.find((a) => a.path === 'compose.yml');
    return compose !== undefined && composeNamesProductionVerdictSource(compose.content);
  } catch {
    return false;
  }
}
