import { createHash } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './atomicFile.js';
import { isSshSignature, signSshSignature } from './sshSignature.js';

/**
 * The signed promotion ledger the controller publishes for app hosts, which
 * `promote_host` reads. The body's schema, the signer's name and the namespace
 * are the host applier's (`hetzner/provision/branchleft_promote.py` in
 * shared-infra); this file refuses to hand on anything that applier would
 * refuse. See README.md in this directory.
 */

/** The namespace `ssh-keygen -Y verify -n` is given on the host. */
export const LEDGER_NAMESPACE = 'branchleft-promotion-ledger';
/** The principal `ssh-keygen -Y verify -I` is given on the host. */
export const LEDGER_PRINCIPAL = 'ring-controller';
export const LEDGER_SCHEMA_VERSION = 1;
/** The host's slot range, inclusive. */
export const LEDGER_UID_MIN = 30000;
export const LEDGER_UID_MAX = 30999;
/** The longest `expires - issued` the host accepts. */
export const LEDGER_MAX_VALIDITY_MS = 36 * 60 * 60 * 1000;
/** The largest body the host fetches. */
export const LEDGER_MAX_BYTES = 1 << 20;
/** The two objects the controller publishes, in the order it writes them. */
export const LEDGER_BODY_NAME = 'ledger.json';
export const LEDGER_SIGNATURE_NAME = 'ledger.json.sig';

/** One slot's move. The slot is an opaque number; the host's own slot map says which stack it is. */
export interface LedgerEntry {
  uid: number;
  /** `name@sha256:<64 hex>`: no tag, no registry port. */
  image: string;
  /** `MAJOR.MINOR.PATCH`. */
  version: string;
}

export interface LedgerContent {
  seq: number;
  issued: Date;
  expires: Date;
  entries: readonly LedgerEntry[];
}

export type LedgerFailure =
  | 'bad-seq'
  | 'bad-window'
  | 'too-many-entries'
  | 'bad-uid'
  | 'duplicate-uid'
  | 'bad-image'
  | 'bad-version'
  | 'too-large'
  | 'bad-key'
  | 'signature-did-not-verify'
  | 'seq-state-malformed'
  | 'seq-state-unwritable'
  | 'upload-failed';

/** Names the refusal and never a value: this error reaches logs and holds. */
export class LedgerRefusedError extends Error {
  readonly code: LedgerFailure;

  constructor(code: LedgerFailure) {
    super(`promotion ledger refused: ${code}`);
    this.name = 'LedgerRefusedError';
    this.code = code;
  }
}

const IMAGE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[0-9a-f]{64}$/;
const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

function wholeSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000) * 1000;
}

/** `YYYY-MM-DDTHH:MM:SSZ`: the only time form the host reads. */
function stamp(date: Date): string {
  return new Date(wholeSeconds(date)).toISOString().replace('.000Z', 'Z');
}

/**
 * Renders the body the host reads, or throws `LedgerRefusedError` for
 * anything the host's strict schema would refuse whole. Fixed key order, no
 * whitespace, entries by uid: the same input is always the same bytes.
 */
export function renderLedgerBody(content: LedgerContent): string {
  if (!Number.isSafeInteger(content.seq) || content.seq < 1)
    throw new LedgerRefusedError('bad-seq');
  const issued = wholeSeconds(content.issued);
  const expires = wholeSeconds(content.expires);
  if (
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    !(issued < expires) ||
    expires - issued > LEDGER_MAX_VALIDITY_MS
  ) {
    throw new LedgerRefusedError('bad-window');
  }
  if (content.entries.length > LEDGER_UID_MAX - LEDGER_UID_MIN + 1) {
    throw new LedgerRefusedError('too-many-entries');
  }
  const seen = new Set<number>();
  for (const entry of content.entries) {
    if (
      !Number.isSafeInteger(entry.uid) ||
      entry.uid < LEDGER_UID_MIN ||
      entry.uid > LEDGER_UID_MAX
    ) {
      throw new LedgerRefusedError('bad-uid');
    }
    if (seen.has(entry.uid)) throw new LedgerRefusedError('duplicate-uid');
    seen.add(entry.uid);
    if (typeof entry.image !== 'string' || !IMAGE.test(entry.image)) {
      throw new LedgerRefusedError('bad-image');
    }
    if (typeof entry.version !== 'string' || !VERSION.test(entry.version)) {
      throw new LedgerRefusedError('bad-version');
    }
  }
  const entries = [...content.entries]
    .sort((a, b) => a.uid - b.uid)
    .map(({ uid, image, version }) => ({ uid, image, version }));
  const body = JSON.stringify({
    v: LEDGER_SCHEMA_VERSION,
    seq: content.seq,
    issued: stamp(content.issued),
    expires: stamp(content.expires),
    entries,
  });
  if (Buffer.byteLength(body, 'utf8') > LEDGER_MAX_BYTES) throw new LedgerRefusedError('too-large');
  return body;
}

/**
 * Signs a rendered body as the host verifies it: the `ssh-keygen -Y sign`
 * format, in the ledger namespace.
 */
export function signLedgerBody(body: string, privateKey: KeyObject): string {
  return signSshSignature(Buffer.from(body, 'utf8'), privateKey, LEDGER_NAMESPACE);
}

/** True when `signature` is a good signature over `body` by `publicKey`, in the ledger namespace. */
export function isLedgerSignature(body: string, signature: string, publicKey: KeyObject): boolean {
  return isSshSignature(Buffer.from(body, 'utf8'), signature, publicKey, LEDGER_NAMESPACE);
}

/**
 * Where a ledger is written. `put` resolves only when the object is stored; a
 * throw means it may not be. The controller writes the body, then the signature.
 */
export interface LedgerSink {
  put(name: typeof LEDGER_BODY_NAME | typeof LEDGER_SIGNATURE_NAME, bytes: Buffer): Promise<void>;
}

export interface PublishedLedger {
  seq: number;
  issued: string;
  expires: string;
  /** The SHA-256 of the body, hex: what a log line may carry in place of the body. */
  bodySha256: string;
}

export interface LedgerPublisherOptions {
  /** The file the last published `seq` is kept in. */
  seqPath: string;
  /** The record-signing private key (Ed25519). Used only to sign. */
  privateKey: KeyObject;
  /** The committed public half of the same key (Ed25519). Used to check every signature before it is sent. */
  publicKey: KeyObject;
  sink: LedgerSink;
  /** Injected so a test drives time. */
  now: () => Date;
  /** How long a ledger lasts. Defaults to, and is at most, 36 hours. */
  validityMs?: number;
}

export interface LedgerPublisher {
  /**
   * Publishes the whole current set of entries as one signed ledger. Refuses,
   * uploading nothing, when an entry is one the host would refuse or the
   * signature does not verify against the committed public key. The `seq` is
   * saved before anything is uploaded, so a failed upload can skip a number and
   * never reuse one.
   */
  publish(entries: readonly LedgerEntry[]): Promise<PublishedLedger>;
}

async function readSeq(path: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return 0;
    throw new LedgerRefusedError('seq-state-malformed');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new LedgerRefusedError('seq-state-malformed');
  }
  const seq = (value as { seq?: unknown } | null)?.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new LedgerRefusedError('seq-state-malformed');
  }
  if (`${JSON.stringify({ seq })}\n` !== text) throw new LedgerRefusedError('seq-state-malformed');
  return seq;
}

export function createLedgerPublisher(options: LedgerPublisherOptions): LedgerPublisher {
  const { seqPath, privateKey, publicKey, sink, now } = options;
  const validityMs = options.validityMs ?? LEDGER_MAX_VALIDITY_MS;
  if (
    privateKey.type !== 'private' ||
    privateKey.asymmetricKeyType !== 'ed25519' ||
    publicKey.type !== 'public' ||
    publicKey.asymmetricKeyType !== 'ed25519'
  ) {
    throw new LedgerRefusedError('bad-key');
  }
  // One publish at a time inside this process; the process lock keeps it to one process.
  let tail: Promise<unknown> = Promise.resolve();

  async function publishOne(entries: readonly LedgerEntry[]): Promise<PublishedLedger> {
    const issued = now();
    // One more than the last, and never below the clock in whole seconds: a lost seq file
    // restarts at the clock, which is above every seq this controller has issued (it
    // issues at most one a second), so the host never sees a number go back.
    const seq = Math.max((await readSeq(seqPath)) + 1, Math.floor(issued.getTime() / 1000));
    const body = renderLedgerBody({
      seq,
      issued,
      expires: new Date(issued.getTime() + validityMs),
      entries,
    });
    const signature = signLedgerBody(body, privateKey);
    if (!isLedgerSignature(body, signature, publicKey)) {
      throw new LedgerRefusedError('signature-did-not-verify');
    }
    try {
      await writeFileAtomic(seqPath, `${JSON.stringify({ seq })}\n`);
    } catch {
      throw new LedgerRefusedError('seq-state-unwritable');
    }
    try {
      await sink.put(LEDGER_BODY_NAME, Buffer.from(body, 'utf8'));
      await sink.put(LEDGER_SIGNATURE_NAME, Buffer.from(signature, 'utf8'));
    } catch {
      throw new LedgerRefusedError('upload-failed');
    }
    return {
      seq,
      issued: stamp(issued),
      expires: stamp(new Date(issued.getTime() + validityMs)),
      bodySha256: createHash('sha256').update(body, 'utf8').digest('hex'),
    };
  }

  return {
    publish(entries) {
      const run = tail.then(() => publishOne(entries));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}
