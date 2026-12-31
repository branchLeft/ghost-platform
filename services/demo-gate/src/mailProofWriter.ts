import { constants } from 'node:fs';
import { rename, rm, open, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { LeaseId, SlotName } from '@branchleft/ghost-platform-render-core';
import { mailProofFileName, parseMailProof } from './mailProof.js';

/**
 * The writer of `<slot>.mail.json`, the record mailProof.md describes. The
 * gate only reads it; this writes it, once a message from the slot's Ghost has
 * gone through the spool. The caller supplies the proof: this module does not
 * decide that mail arrived.
 *
 * The record is written to a fresh temporary name created exclusively, then
 * renamed over the final name. A rename replaces the directory entry, so a
 * symlink left at the final name is replaced rather than followed.
 */
export async function writeMailProof(
  dir: string,
  slot: SlotName,
  lease: LeaseId,
  provedAt: number
): Promise<void> {
  const body = JSON.stringify({ slot, lease, provedAt }) + '\n';
  // Refuses anything the gate would refuse to read back: a bad slot, lease or time.
  parseMailProof(body, slot);

  const finalPath = join(dir, mailProofFileName(slot));
  const tempPath = join(dir, `.${mailProofFileName(slot)}.${randomBytes(12).toString('hex')}.tmp`);
  const handle = await open(
    tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o644
  );
  try {
    await handle.writeFile(body, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(tempPath, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, finalPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

/** Withdraws a slot's proof, as the probe does when mail stops arriving. A missing record is not an error. */
export async function withdrawMailProof(dir: string, slot: SlotName): Promise<void> {
  try {
    await unlink(join(dir, mailProofFileName(slot)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
