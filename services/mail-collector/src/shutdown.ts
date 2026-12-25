import type { Logger } from './log.js';

/** The part of the process that receives signals. */
export interface SignalSource {
  on(event: 'SIGTERM', listener: () => void): unknown;
}

export interface ShutdownDeps {
  runtime: { stop(): Promise<void> };
  server: { close(callback: () => void): unknown };
  closeClients(): void;
  log: Logger;
  exit(code: number): void;
}

/**
 * Wires SIGTERM to a clean stop. The runtime's stop starts on the first SIGTERM,
 * not after the HTTP server has closed; a later SIGTERM adds nothing. The
 * process exits 0 once both the stop and the HTTP close have finished.
 */
export function installShutdown(signals: SignalSource, deps: ShutdownDeps): void {
  let stopping = false;
  signals.on('SIGTERM', () => {
    if (stopping) {
      return;
    }
    stopping = true;
    deps.log.info('worker_lifecycle', { event: 'shutdown_start', signal: 'SIGTERM' });
    const stopped = deps.runtime.stop();
    const closed = new Promise<void>((resolve) => deps.server.close(() => resolve()));
    void Promise.all([stopped, closed]).then(() => {
      deps.closeClients();
      deps.log.info('worker_lifecycle', { event: 'shutdown_complete' });
      deps.exit(0);
    });
  });
}
