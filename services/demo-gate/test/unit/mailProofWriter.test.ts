import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateLeaseId, validateSlotName } from '@branchleft/ghost-platform-render-core';
import { createMailProofReader, mailPathProved, mailProofFileName } from '../../src/mailProof.js';
import { withdrawMailProof, writeMailProof } from '../../src/mailProofWriter.js';

const SLOT = validateSlotName('0');
const LEASE = validateLeaseId('01J9F4Q7ZC3M8V2K6X0R5T1B9D');
const OTHER = validateLeaseId('01J9F4Q7ZC3M8V2K6X0R5T1B9E');
const NOW = 1_900_000_000;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'proof-writer-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('writeMailProof', () => {
  it('writes a record the gate reads back and counts as proved for that lease', async () => {
    await writeMailProof(dir, SLOT, LEASE, NOW);
    const proof = await createMailProofReader(dir)(SLOT);
    expect(proof).toEqual({ slot: SLOT, lease: LEASE, provedAt: NOW });
    expect(mailPathProved(proof, LEASE, NOW, 3600)).toBe(true);
    expect(mailPathProved(proof, OTHER, NOW, 3600)).toBe(false);
  });

  it('leaves no temporary file behind', async () => {
    await writeMailProof(dir, SLOT, LEASE, NOW);
    expect(readdirSync(dir)).toEqual([mailProofFileName(SLOT)]);
  });

  it('replaces a symlink at the final name without writing through it', async () => {
    const target = join(dir, 'victim.txt');
    writeFileSync(target, 'untouched');
    symlinkSync(target, join(dir, mailProofFileName(SLOT)));
    await writeMailProof(dir, SLOT, LEASE, NOW);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    await expect(createMailProofReader(dir)(SLOT)).resolves.toMatchObject({ lease: LEASE });
  });

  it('overwrites an earlier proof with a later one', async () => {
    await writeMailProof(dir, SLOT, LEASE, NOW);
    await writeMailProof(dir, SLOT, OTHER, NOW + 5);
    await expect(createMailProofReader(dir)(SLOT)).resolves.toMatchObject({
      lease: OTHER,
      provedAt: NOW + 5,
    });
  });

  it.each([
    ['a zero time', 0],
    ['a fractional time', 1.5],
    ['a negative time', -1],
  ])('refuses %s and writes nothing', async (_name, provedAt) => {
    await expect(writeMailProof(dir, SLOT, LEASE, provedAt)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('withdrawMailProof', () => {
  it('removes a written proof so the gate reads it as not proved', async () => {
    await writeMailProof(dir, SLOT, LEASE, NOW);
    await withdrawMailProof(dir, SLOT);
    expect(existsSync(join(dir, mailProofFileName(SLOT)))).toBe(false);
    await expect(createMailProofReader(dir)(SLOT)).rejects.toThrow();
  });

  it('is not an error when there is no proof to withdraw', async () => {
    await expect(withdrawMailProof(dir, SLOT)).resolves.toBeUndefined();
  });
});
