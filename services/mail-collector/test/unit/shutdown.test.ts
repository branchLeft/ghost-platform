import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { installShutdown } from '../../src/shutdown.js';
import { createLogger } from '../../src/log.js';

// SIGTERM starts the runtime's stop at once, without waiting for the HTTP
// server to close. A second SIGTERM does nothing further.

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('shutdown -- SIGTERM starts the runtime stop without waiting for the HTTP server', () => {
  it('SIGTERM starts the runtime stop before the HTTP server has closed; a second SIGTERM adds nothing; exit 0 after both', async () => {
    const signals = new EventEmitter();
    let stopCalls = 0;
    let closeCallback: (() => void) | undefined;
    const exits: number[] = [];
    let finishStop!: () => void;
    installShutdown(signals, {
      runtime: {
        stop: () => {
          stopCalls += 1;
          return new Promise<void>((resolve) => (finishStop = resolve));
        },
      },
      server: {
        close: (callback) => {
          closeCallback = callback;
        },
      },
      closeClients: () => {},
      log: createLogger(() => {}),
      exit: (code) => exits.push(code),
    });

    signals.emit('SIGTERM');
    await tick();
    expect(
      stopCalls,
      'the runtime starts stopping on SIGTERM, before the HTTP server has closed'
    ).toBe(1);

    signals.emit('SIGTERM');
    closeCallback?.();
    await tick();
    expect(stopCalls, 'a second SIGTERM does not start a second stop').toBe(1);
    expect(exits, 'the process has not exited while the runtime is still stopping').toEqual([]);

    finishStop();
    await tick();
    await tick();
    expect(
      exits,
      'the process exits 0 once the stop and the HTTP close have both finished'
    ).toEqual([0]);
  });
});
