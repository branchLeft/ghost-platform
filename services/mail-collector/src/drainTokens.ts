import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import type { DrainTarget } from './descriptorTargets.js';

/** The slug charset render-core holds every descriptor to. Checked before any path is built from it. */
const SLUG_PATTERN = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
const MAX_SLUG_LENGTH = 63;
const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 256;
/** Printable ASCII with no space: a token is one bearer value, never a phrase. */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

/**
 * Why a host's drain token could not be found. Fixed strings only: a log line
 * names the host and the reason, never a token, a part of one or its length.
 */
export type DrainTokenRefusal =
  | 'slug-not-plain'
  | 'no-token-file'
  | 'token-file-not-regular'
  | 'token-file-unreadable'
  | 'token-file-empty'
  | 'token-file-too-long'
  | 'token-file-malformed'
  | 'sites-host-no-shared-token'
  | 'no-shared-token';

/** Thrown when a host must not be drained with the token it has. The host is held; other hosts go on. */
export class DrainTokenRefusedError extends Error {
  constructor(
    readonly slug: string,
    readonly reason: DrainTokenRefusal
  ) {
    super(`drain token refused for host "${slug}": ${reason}`);
    this.name = 'DrainTokenRefusedError';
  }
}

export interface DrainTokenSourceOptions {
  /** COLLECTOR_DRAIN_TOKEN_DIR. Unset, every host uses the shared token, as before (a sites host never does). */
  readonly dir?: string;
  /** COLLECTOR_DRAIN_TOKEN. Required unless `dir` is set. */
  readonly sharedToken?: string;
}

export type DrainTokenFor = (target: DrainTarget) => Promise<string>;

function isPlainSlug(slug: string): boolean {
  return slug.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(slug);
}

function refuse(slug: string, reason: DrainTokenRefusal): never {
  throw new DrainTokenRefusedError(slug, reason);
}

/**
 * Reads one host's token file. Returns undefined when there is no file. Never
 * follows a link: the path is checked with lstat, and the open refuses a link
 * too. Reads at most MAX_TOKEN_LENGTH + 2 bytes, so a huge file costs nothing.
 */
async function readTokenFile(dir: string, slug: string): Promise<string | undefined> {
  const file = path.join(dir, slug);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    refuse(slug, 'token-file-unreadable');
  }
  if (!info.isFile()) {
    refuse(slug, 'token-file-not-regular');
  }
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      refuse(slug, 'token-file-not-regular');
    }
    if (code === 'ENOENT') {
      return undefined;
    }
    refuse(slug, 'token-file-unreadable');
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      refuse(slug, 'token-file-not-regular');
    }
    const buffer = Buffer.alloc(MAX_TOKEN_LENGTH + 2);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_TOKEN_LENGTH + 1) {
      refuse(slug, 'token-file-too-long');
    }
    // One trailing newline is the file's own; any other byte is part of the value.
    let text = buffer.subarray(0, bytesRead).toString('latin1');
    if (text.endsWith('\n')) {
      text = text.slice(0, -1);
    }
    if (text.length === 0) {
      refuse(slug, 'token-file-empty');
    }
    if (
      text.length < MIN_TOKEN_LENGTH ||
      text.length > MAX_TOKEN_LENGTH ||
      !TOKEN_PATTERN.test(text)
    ) {
      refuse(slug, 'token-file-malformed');
    }
    return text;
  } finally {
    await handle.close();
  }
}

/**
 * The one place that decides which bearer token a host's drain calls send.
 * Read on every call, so a token file changed or added takes effect with no
 * restart. A host with a file always uses it; a file that is there but
 * unusable is never replaced by the shared token.
 */
export function createDrainTokenSource(opts: DrainTokenSourceOptions): DrainTokenFor {
  return async (target: DrainTarget): Promise<string> => {
    const slug = target.id;
    if (!isPlainSlug(slug)) {
      refuse('(invalid)', 'slug-not-plain');
    }
    const sites = target.sitesParent !== undefined;
    if (opts.dir === undefined) {
      if (sites) {
        refuse(slug, 'sites-host-no-shared-token');
      }
      if (opts.sharedToken === undefined) {
        refuse(slug, 'no-shared-token');
      }
      return opts.sharedToken;
    }
    const fromFile = await readTokenFile(opts.dir, slug);
    if (fromFile !== undefined) {
      return fromFile;
    }
    // Only a demo host falls back to the shared token: a sites host never does, and
    // a tenant with no file is held rather than given a token another host accepts.
    if (!sites && target.demo === true && opts.sharedToken !== undefined) {
      return opts.sharedToken;
    }
    refuse(slug, 'no-token-file');
  };
}
