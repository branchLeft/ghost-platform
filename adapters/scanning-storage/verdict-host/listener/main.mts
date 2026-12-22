// The listener's process entry. The egress guard is installed before the
// listener starts, and it lets through one kind of connect: a unix socket
// inside the hop root. Every TCP connect is refused.

import { createRequire } from 'node:module';
import path from 'node:path';
import { readListenerConfig } from './config.mts';
import { isPinnedHopPath, startListener } from './listener.mts';

const require = createRequire(import.meta.url);
const { installNoEgress } = require('../egress-guard.js') as {
  installNoEgress: (options: { allowUnixSocket: (socketPath: string) => boolean }) => unknown;
};

async function main(): Promise<void> {
  const config = readListenerConfig(process.env);
  const hopRoot = path.resolve(config.hopRoot);
  installNoEgress({
    // A hop socket inside the hop root, or a /proc/self/fd name the listener
    // itself pinned for one. Any other fd name is refused.
    allowUnixSocket: (socketPath) =>
      path.dirname(path.dirname(path.resolve(socketPath))) === hopRoot || isPinnedHopPath(socketPath),
  });
  const running = await startListener(config);
  // The pin is public data; nothing else about the identity is printed.
  console.log(
    `VERDICT_LISTENER_READY inbound=${running.address.address}:${running.address.port} tls_pin=${running.tlsPin}`
  );
  const stop = (): void => {
    running.close().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((err: unknown) => {
  // A listener that cannot start must not half-run: exit non-zero, and the
  // safety service's polls to this machine fail until it does.
  const message = err instanceof Error ? err.message : String(err);
  console.error(`VERDICT_LISTENER_START_FAILED ${message}`);
  process.exit(1);
});
