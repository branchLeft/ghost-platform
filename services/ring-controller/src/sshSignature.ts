import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * The `ssh-keygen -Y sign` signature format (OpenSSH PROTOCOL.sshsig), made and
 * checked in process with an Ed25519 key Node already holds. A signature in this
 * format is an ordinary Ed25519 signature over a short fixed blob, wrapped in an
 * armoured envelope, so the controller needs no second key, no key conversion
 * and no `ssh-keygen` on its host. The host's applier checks it with
 * `ssh-keygen -Y verify`. See README.md in this directory.
 */

const MAGIC = Buffer.from('SSHSIG', 'ascii');
const SIGNATURE_VERSION = 1;
const KEY_TYPE = 'ssh-ed25519';
const ARMOUR_BEGIN = '-----BEGIN SSH SIGNATURE-----';
const ARMOUR_END = '-----END SSH SIGNATURE-----';
/** ssh-keygen wraps its armour at 70 columns. */
const ARMOUR_WIDTH = 70;
/** The hash `ssh-keygen -Y sign` uses by default. `verify` takes either of the two. */
const SIGN_HASH = 'sha512';
const VERIFY_HASHES: readonly string[] = ['sha256', 'sha512'];
/** An armoured signature of one Ed25519 key is under 300 bytes; this bounds what is parsed. */
const MAX_ARMOURED_BYTES = 4096;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type SshSignatureFailure =
  | 'not-an-ed25519-key'
  | 'bad-namespace'
  | 'malformed'
  | 'wrong-key'
  | 'wrong-namespace'
  | 'unsupported-hash'
  | 'bad-signature';

/** Names the failure only: this error reaches logs and holds, and never carries key or message bytes. */
export class SshSignatureError extends Error {
  readonly code: SshSignatureFailure;

  constructor(code: SshSignatureFailure) {
    super(`ssh signature refused: ${code}`);
    this.name = 'SshSignatureError';
    this.code = code;
  }
}

const NAMESPACE = /^[A-Za-z0-9._-]{1,64}$/;

function assertEd25519(key: KeyObject, kind: 'private' | 'public'): void {
  if (key.type !== kind || key.asymmetricKeyType !== 'ed25519') {
    throw new SshSignatureError('not-an-ed25519-key');
  }
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

/** An SSH wire `string`: a four-byte length, then the bytes. */
function wireString(value: Buffer | string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([uint32(bytes.length), bytes]);
}

/** The 32 raw bytes of an Ed25519 public key. */
function rawPublicKey(publicKey: KeyObject): Buffer {
  assertEd25519(publicKey, 'public');
  const jwk = publicKey.export({ format: 'jwk' });
  return Buffer.from(jwk.x as string, 'base64url');
}

function publicKeyBlob(publicKey: KeyObject): Buffer {
  return Buffer.concat([wireString(KEY_TYPE), wireString(rawPublicKey(publicKey))]);
}

/**
 * The `authorized_keys`-style line for an Ed25519 public key: `ssh-ed25519`, a
 * space, the base64 of the key blob. It is what a host's allowed-signers file
 * and the `promote_host` role's signer input hold.
 */
export function sshPublicKeyLine(publicKey: KeyObject): string {
  return `${KEY_TYPE} ${publicKeyBlob(publicKey).toString('base64')}`;
}

/** The bytes the signature covers: the magic, the namespace, the hash name and the hash of the message. */
function signedData(message: Uint8Array, namespace: string, hash: string): Buffer {
  const digest = createHash(hash).update(message).digest();
  return Buffer.concat([
    MAGIC,
    wireString(namespace),
    wireString(''),
    wireString(hash),
    wireString(digest),
  ]);
}

/**
 * Signs `message` in `namespace` the way `ssh-keygen -Y sign -n namespace`
 * does, and returns the armoured signature (the text of a `.sig` file).
 */
export function signSshSignature(
  message: Uint8Array,
  privateKey: KeyObject,
  namespace: string
): string {
  assertEd25519(privateKey, 'private');
  if (!NAMESPACE.test(namespace)) throw new SshSignatureError('bad-namespace');
  const publicKey = createPublicKey(privateKey);
  const signature = sign(null, signedData(message, namespace, SIGN_HASH), privateKey);
  const envelope = Buffer.concat([
    MAGIC,
    uint32(SIGNATURE_VERSION),
    wireString(publicKeyBlob(publicKey)),
    wireString(namespace),
    wireString(''),
    wireString(SIGN_HASH),
    wireString(Buffer.concat([wireString(KEY_TYPE), wireString(signature)])),
  ]);
  const body = envelope.toString('base64');
  const lines: string[] = [];
  for (let at = 0; at < body.length; at += ARMOUR_WIDTH)
    lines.push(body.slice(at, at + ARMOUR_WIDTH));
  return `${ARMOUR_BEGIN}\n${lines.join('\n')}\n${ARMOUR_END}\n`;
}

/** Reads wire fields from a buffer, refusing anything that runs past the end. */
class WireReader {
  private at = 0;
  constructor(private readonly bytes: Buffer) {}

  take(length: number): Buffer {
    if (length < 0 || this.at + length > this.bytes.length) {
      throw new SshSignatureError('malformed');
    }
    const out = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return out;
  }

  uint32(): number {
    return this.take(4).readUInt32BE();
  }

  string(): Buffer {
    return this.take(this.uint32());
  }

  finish(): void {
    if (this.at !== this.bytes.length) throw new SshSignatureError('malformed');
  }
}

function dearmour(armoured: string): Buffer {
  if (armoured.length > MAX_ARMOURED_BYTES) throw new SshSignatureError('malformed');
  const lines = armoured.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length < 3 || lines[0] !== ARMOUR_BEGIN || lines[lines.length - 1] !== ARMOUR_END) {
    throw new SshSignatureError('malformed');
  }
  const text = lines.slice(1, -1).join('');
  if (!BASE64.test(text)) throw new SshSignatureError('malformed');
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text) throw new SshSignatureError('malformed');
  return bytes;
}

/**
 * Throws `SshSignatureError` unless `armoured` is a good signature over
 * `message`, in `namespace`, by `publicKey` itself. The key inside the envelope
 * is only compared with the expected key, never trusted.
 */
export function assertSshSignature(
  message: Uint8Array,
  armoured: string,
  publicKey: KeyObject,
  namespace: string
): void {
  assertEd25519(publicKey, 'public');
  const reader = new WireReader(dearmour(armoured));
  if (!reader.take(MAGIC.length).equals(MAGIC)) throw new SshSignatureError('malformed');
  if (reader.uint32() !== SIGNATURE_VERSION) throw new SshSignatureError('malformed');
  const keyInEnvelope = reader.string();
  const namespaceInEnvelope = reader.string().toString('utf8');
  const reserved = reader.string();
  const hash = reader.string().toString('utf8');
  const signatureBlob = reader.string();
  reader.finish();

  if (!keyInEnvelope.equals(publicKeyBlob(publicKey))) throw new SshSignatureError('wrong-key');
  if (namespaceInEnvelope !== namespace) throw new SshSignatureError('wrong-namespace');
  if (reserved.length !== 0) throw new SshSignatureError('malformed');
  if (!VERIFY_HASHES.includes(hash)) throw new SshSignatureError('unsupported-hash');

  const inner = new WireReader(signatureBlob);
  if (inner.string().toString('utf8') !== KEY_TYPE) throw new SshSignatureError('malformed');
  const signature = inner.string();
  inner.finish();
  if (signature.length !== 64) throw new SshSignatureError('malformed');

  if (!verify(null, signedData(message, namespace, hash), publicKey, signature)) {
    throw new SshSignatureError('bad-signature');
  }
}

/** True when `assertSshSignature` would not throw. */
export function isSshSignature(
  message: Uint8Array,
  armoured: string,
  publicKey: KeyObject,
  namespace: string
): boolean {
  try {
    assertSshSignature(message, armoured, publicKey, namespace);
    return true;
  } catch (error) {
    if (error instanceof SshSignatureError) return false;
    throw error;
  }
}
