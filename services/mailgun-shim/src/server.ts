import { createApp, createDrainApp, createMailApp } from './app.js';
import { startCleanupScheduler } from './cleanup.js';
import { loadConfig } from './config.js';
import { createDrainWake } from './drainWake.js';
import { createLogger } from './log.js';
import { createSmtpFrontDoor } from './smtpFrontDoor.js';
import { createSqliteStore } from './store.js';
import { createThrottle } from './throttle.js';

const config = loadConfig();
const log = createLogger();
const store = createSqliteStore(config.dbPath);
const wake = createDrainWake();
const throttle = createThrottle({
  configPath: config.throttlePath,
  envMessagesPerHour: config.messagesPerHour,
  log,
});
const cleanup = startCleanupScheduler(store, log, {
  eventRetentionSeconds: config.eventRetentionDays * 24 * 3600,
});

const drainOptions = {
  holdMs: config.drainHoldMs,
  leaseSeconds: config.drainLeaseSeconds,
  batchLimit: config.drainBatchLimit,
  pollIntervalMs: config.drainPollIntervalMs,
  outcomesEnabled: config.drainOutcomesEnabled,
};

// With a drain port the handover has a listener of its own and the mail API
// listener has no /drain route; without one both share the single listener.
const app =
  config.drainPort === undefined
    ? createApp(store, wake, config.drainToken, drainOptions, throttle, log)
    : createMailApp(store, wake, log);
const drainApp =
  config.drainPort === undefined
    ? undefined
    : createDrainApp(store, wake, config.drainToken, drainOptions, throttle, log);

const smtpFrontDoor = createSmtpFrontDoor({
  store,
  wake,
  log,
  maxMessageBytes: config.smtpFrontDoor.maxMessageBytes,
  maxRecipientsPerMessage: config.maxRecipientsPerMessage,
  maxUnauthenticatedConnectionsPerSource:
    config.smtpFrontDoor.maxUnauthenticatedConnectionsPerSource,
  maxUnauthenticatedConnections: config.smtpFrontDoor.maxUnauthenticatedConnections,
  maxUnauthenticatedPerSourceWaitQueueDepth:
    config.smtpFrontDoor.maxUnauthenticatedPerSourceWaitQueueDepth,
  maxUnauthenticatedPerSourceWaitMs: config.smtpFrontDoor.maxUnauthenticatedPerSourceWaitMs,
  authDeadlineMs: config.smtpFrontDoor.authDeadlineMs,
  maxConcurrentDataPhases: config.smtpFrontDoor.maxConcurrentDataPhases,
  maxConcurrentDataPhasesPerSubmitter: config.smtpFrontDoor.maxConcurrentDataPhasesPerSubmitter,
  allowedSourceCidrs: config.smtpFrontDoor.allowedSourceCidrs,
  submitterMessagesPerMinute: config.smtpFrontDoor.submitterMessagesPerMinute,
});
// Awaited, so a taken SMTP port ends the process before the HTTP listener
// announces itself: an entrypoint that logs "listening" and then dies, or one
// that stays up with a listener missing, is not one a supervisor can trust.
await smtpFrontDoor.listen(config.smtpFrontDoor.port, config.smtpFrontDoor.host);

// loadConfig already refuses a drain port with no SHIM_DRAIN_HOST; this repeats
// it so the listen call below can never fall back to every interface.
if (config.drainPort !== undefined && config.drainHost === undefined) {
  throw new Error('SHIM_DRAIN_HOST is required when SHIM_DRAIN_PORT is set');
}
const drainServer =
  drainApp && config.drainPort !== undefined && config.drainHost !== undefined
    ? drainApp.listen(config.drainPort, config.drainHost, (err?: Error) => {
        // Express hands a failed bind (EADDRINUSE, EACCES) to this callback
        // rather than throwing it; ignored, the process logs success with no
        // listener behind it.
        if (err) throw err;
        log.info('worker_lifecycle', {
          event: 'drain_listening',
          host: config.drainHost,
          port: config.drainPort,
        });
      })
    : undefined;

const server = app.listen(config.port, (err?: Error) => {
  // Same as the drain listener above: a failed bind arrives here as `err`.
  if (err) throw err;
  log.info('worker_lifecycle', { event: 'listening', port: config.port });
});

function shutdown(signal: string): void {
  log.info('worker_lifecycle', { event: 'shutdown_start', signal });
  cleanup.stop();
  drainServer?.close();
  server.close(() => {
    void smtpFrontDoor.close().then(() => {
      store.close();
      log.info('worker_lifecycle', { event: 'shutdown_complete' });
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
