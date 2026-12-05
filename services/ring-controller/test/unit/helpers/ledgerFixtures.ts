import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LedgerEntry, LedgerSink } from '../../../src/promotionLedger.js';

export const NOW = new Date('2026-12-05T03:00:00.123Z');
export const IMAGE_A = `ghcr.io/branchleft/website@sha256:${'a'.repeat(64)}`;
export const IMAGE_B = `ghcr.io/branchleft/ghost-tenant@sha256:${'b'.repeat(64)}`;

export const ENTRIES: readonly LedgerEntry[] = [
  { uid: 30999, image: IMAGE_A, version: '1.4.0' },
  { uid: 30001, image: IMAGE_B, version: '6.2.1' },
];

export function makeKeys() {
  return generateKeyPairSync('ed25519');
}

/** A sink that records what it was given, and can be made to fail on the nth put (1-based). */
export interface RecordingSink extends LedgerSink {
  puts: { name: string; text: string }[];
}

export function recordingSink(failOnPut?: number): RecordingSink {
  const puts: { name: string; text: string }[] = [];
  let count = 0;
  return {
    puts,
    async put(name, bytes) {
      count += 1;
      if (count === failOnPut) throw new Error('the store is unreachable');
      puts.push({ name, text: bytes.toString('utf8') });
    },
  };
}

export async function makeDir(dirs: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ring-controller-ledger-'));
  dirs.push(dir);
  return dir;
}

export async function removeDirs(dirs: string[]): Promise<void> {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
}
