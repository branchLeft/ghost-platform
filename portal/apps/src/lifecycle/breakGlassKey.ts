import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The break-glass public key file named by the setting is unusable: it cannot be
 * read, or it holds no Ed25519 public key. The message names the setting and
 * nothing else: no path, no file text, no key.
 */
export class BreakGlassKeyError extends Error {
  constructor() {
    super('the break-glass public key file is unusable: LIFECYCLE_BREAK_GLASS_PUBLIC_KEY_FILE');
    this.name = 'BreakGlassKeyError';
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The public key in the form the adapter's `publicKey` takes: base64 of the
 * Ed25519 SPKI DER. Surrounding white space is ignored; nothing else is.
 *
 * @throws BreakGlassKeyError
 */
export function parseBreakGlassPublicKey(text: string): string {
  const key = text.trim();
  if (!BASE64.test(key)) throw new BreakGlassKeyError();
  let algorithm: string | undefined;
  try {
    algorithm = createPublicKey({
      key: Buffer.from(key, 'base64'),
      format: 'der',
      type: 'spki',
    }).asymmetricKeyType;
  } catch {
    throw new BreakGlassKeyError();
  }
  if (algorithm !== 'ed25519') throw new BreakGlassKeyError();
  return key;
}

/**
 * Reads and parses the file the setting names. A file that cannot be read is a
 * refusal, not an absent key: a named key that is missing must stop the start.
 *
 * @throws BreakGlassKeyError
 */
export function readBreakGlassPublicKey(
  path: string,
  read: (path: string) => string = (file) => readFileSync(file, 'utf8')
): string {
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new BreakGlassKeyError();
  }
  return parseBreakGlassPublicKey(text);
}
