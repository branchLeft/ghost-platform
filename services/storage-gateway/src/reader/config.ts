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
}

/** The reader's settings from its environment. Throws when a key is present or the socket path is not absolute. */
export function readerSettings(env: Readonly<Record<string, string | undefined>>): ReaderSettings {
  const held = Object.keys(env).filter(
    (name) => KEY_ENVIRONMENT_NAMES.includes(name) || name.startsWith(GATEWAY_PREFIX)
  );
  if (held.length > 0) {
    throw new ReaderConfigError(`the picture reader refuses to start with ${held.join(', ')} set`);
  }
  const socketPath = env[SOCKET_ENV] ?? DEFAULT_SOCKET;
  if (!isAbsolute(socketPath))
    throw new ReaderConfigError(`${SOCKET_ENV} must be an absolute path`);
  return { socketPath };
}
