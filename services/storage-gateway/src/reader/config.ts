import { isAbsolute } from 'node:path';

/**
 * The reader's own settings, and the refusal to start beside a key. The reader
 * reads one variable, its socket path, and nothing that holds a key. It refuses
 * to start when a key-holding variable of the gateway, or of AWS, is set in its
 * environment: such a variable means the container was given a secret it must
 * not have. The message names the variable and never its value.
 */

export const SOCKET_ENV = 'PICTURE_READER_SOCKET';
export const DEFAULT_SOCKET = '/run/picture-reader/reader.sock';
/**
 * Two numbers, `uid,uid`: the users the reader's children run as, one for each place (gid = uid). Set by the
 * host on the container, and only ever read here. See `childUidsFor` for when it is required and when it is refused.
 */
export const CHILD_UIDS_ENV = 'PICTURE_READER_CHILD_UIDS';
/** The largest user number a child may be given: a 32-bit id, short of the -1 that means "no change" to some system calls. */
const MAX_UID = 2 ** 31 - 2;

/** Variables that hold a key or secret. Their names only: the reader never reads their values. */
export const KEY_ENVIRONMENT_NAMES: readonly string[] = [
  'STORAGE_GATEWAY_UPSTREAM_KEY_ID_FILE',
  'STORAGE_GATEWAY_UPSTREAM_SECRET_FILE',
  'STORAGE_GATEWAY_ADMIN_KEYS_FILE',
  'STORAGE_GATEWAY_TLS_KEY_FILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
];

/** Every variable whose name begins with this belongs to the gateway, never to the reader. */
const GATEWAY_PREFIX = 'STORAGE_GATEWAY_';

export class ReaderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReaderConfigError';
  }
}

export interface ReaderSettings {
  readonly socketPath: string;
  /**
   * The two users the children run as, or undefined when the reader runs its children as its own user (a run
   * outside the container, on a Mac or in CI, where the reader is not user 0).
   */
  readonly childUids: readonly [number, number] | undefined;
}

/**
 * The child users from the setting, decided by the user the reader runs as (`uid`). The rules:
 *  - setting missing, reader not user 0: no child users; the children run as the reader's own user, as before.
 *  - setting missing, reader user 0: refused. A container that runs the reader as root without the setting
 *    would run every child as root, so it must not start.
 *  - setting present, reader not user 0: refused. Only user 0 may give a child another user; a reader that
 *    cannot do so must not fall back to running its children as itself without anyone seeing it.
 *  - setting present, user 0: two decimal numbers separated by one comma, each 1 to MAX_UID, neither equal to
 *    the reader's own number (0), neither equal to the other. Anything else is refused.
 * The gateway's own number is not visible from the reader's container; the host's role checks it against these.
 */
export function childUidsFor(
  env: Readonly<Record<string, string | undefined>>,
  uid: number
): readonly [number, number] | undefined {
  const raw = env[CHILD_UIDS_ENV];
  if (raw === undefined) {
    if (uid === 0) {
      throw new ReaderConfigError(
        `the picture reader refuses to run as user 0 without ${CHILD_UIDS_ENV}`
      );
    }
    return undefined;
  }
  if (uid !== 0) {
    throw new ReaderConfigError(
      `${CHILD_UIDS_ENV} is set, but the reader is not user 0, so it cannot give its children their own users`
    );
  }
  const match = /^(\d{1,10}),(\d{1,10})$/.exec(raw);
  if (match === null)
    throw new ReaderConfigError(`${CHILD_UIDS_ENV} must be two numbers separated by a comma`);
  const first = Number(match[1]);
  const second = Number(match[2]);
  // 0 is the reader's own number when it is user 0 (the only case here), so it is refused with the range.
  for (const value of [first, second]) {
    if (value < 1 || value > MAX_UID || value === uid) {
      throw new ReaderConfigError(
        `${CHILD_UIDS_ENV} holds a number that is not a child user (0, the reader's own, or out of range)`
      );
    }
  }
  if (first === second)
    throw new ReaderConfigError(`${CHILD_UIDS_ENV} must hold two different numbers`);
  return [first, second];
}

/** The reader's own user number, or -1 where the platform has none (then it is not user 0). */
export function currentUid(): number {
  return process.getuid?.() ?? -1;
}

/**
 * The reader's settings from its environment and the user it runs as. Throws when a key is present, the socket
 * path is not absolute, or the child users are refused (see childUidsFor).
 */
export function readerSettings(
  env: Readonly<Record<string, string | undefined>>,
  uid: number = currentUid()
): ReaderSettings {
  const held = Object.keys(env).filter(
    (name) => KEY_ENVIRONMENT_NAMES.includes(name) || name.startsWith(GATEWAY_PREFIX)
  );
  if (held.length > 0) {
    throw new ReaderConfigError(`the picture reader refuses to start with ${held.join(', ')} set`);
  }
  const socketPath = env[SOCKET_ENV] ?? DEFAULT_SOCKET;
  if (!isAbsolute(socketPath))
    throw new ReaderConfigError(`${SOCKET_ENV} must be an absolute path`);
  return { socketPath, childUids: childUidsFor(env, uid) };
}
