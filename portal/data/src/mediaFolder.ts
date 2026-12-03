import { randomBytes } from 'node:crypto';

/** Bytes of randomness in a folder: 128 bits, drawn whole. */
export const MEDIA_FOLDER_BYTES = 16;

/** Draws that may be refused before minting gives up. A refusal at 128 bits is a fault, not bad luck. */
export const MEDIA_FOLDER_ATTEMPTS = 8;

/** A source of random bytes. The default is the operating system's; a test injects its own. */
export type RandomSource = (bytes: number) => Uint8Array;

/** Every draw was refused. Nothing was recorded. */
export class MediaFolderUnavailableError extends Error {
  constructor() {
    super(`no media folder was accepted in ${MEDIA_FOLDER_ATTEMPTS} draws`);
    this.name = 'MediaFolderUnavailableError';
  }
}

/**
 * A gateway tenant's media folder: `MEDIA_FOLDER_BYTES` bytes from the random
 * source, base64url (22 letters, digits, `_` or `-`, inside the gateway's own
 * 16 to 128 rule). The folder is written into every published media URL, so it
 * must not be guessable from, or linked to, the tenant.
 *
 * It takes no tenant input, the slug included: nothing here can derive a
 * folder from a tenant. `acceptable` only refuses a draw (a folder already in
 * the register, or one that spells the slug, which the render core refuses
 * too); a refused draw is thrown away and drawn again, never edited.
 *
 * @throws MediaFolderUnavailableError
 */
export function mintMediaFolder(
  acceptable: (folder: string) => boolean,
  random: RandomSource = randomBytes
): string {
  for (let attempt = 0; attempt < MEDIA_FOLDER_ATTEMPTS; attempt += 1) {
    const bytes = random(MEDIA_FOLDER_BYTES);
    if (bytes.length !== MEDIA_FOLDER_BYTES) {
      throw new RangeError(
        `the random source gave ${bytes.length} bytes, not ${MEDIA_FOLDER_BYTES}`
      );
    }
    const folder = Buffer.from(bytes).toString('base64url');
    if (acceptable(folder)) return folder;
  }
  throw new MediaFolderUnavailableError();
}
