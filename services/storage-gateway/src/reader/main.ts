/**
 * The picture reader: the second program of the gateway's image, started with
 * `node dist/reader/main.js`. It serves the picture contract (server.ts) over a
 * unix socket, and reads each file in a child of its own (fingerprint-pool.ts).
 * It holds no key; readerSettings refuses to start beside one.
 */
import { lstatSync, unlinkSync } from 'node:fs';
import { createFingerprintPool } from './fingerprint-pool.js';
import { readerSettings, ReaderConfigError } from './config.js';
import { createReaderServer, listenAt, selfTestSource } from './server.js';
import { samplePicture } from './self-test.js';

/** The most bytes one file may carry: the gateway's picture limit (64 MiB). */
export const MAX_PICTURE_BYTES = 64 * 1024 * 1024;

function main(): void {
  let settings: ReturnType<typeof readerSettings>;
  try {
    settings = readerSettings(process.env);
  } catch (error) {
    if (error instanceof ReaderConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  // A socket left by an earlier run is replaced; anything else at the path is not ours to remove.
  try {
    if (lstatSync(settings.socketPath).isSocket()) unlinkSync(settings.socketPath);
  } catch {
    // no earlier socket
  }

  const pool = createFingerprintPool();
  const server = createReaderServer({
    pool,
    maxBytes: MAX_PICTURE_BYTES,
    selfTest: selfTestSource(pool, samplePicture()),
  });
  listenAt(server, settings.socketPath).then(
    () => process.stdout.write('picture reader listening\n'),
    (error: unknown) => {
      process.stderr.write(`the picture reader cannot listen: ${String(error)}\n`);
      process.exitCode = 1;
    }
  );
  const stop = (): void => {
    pool.close();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  main();
}
