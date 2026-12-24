// The process entry point: reads the environment, starts the SMTP front door and /healthz.
// No MySQL driver is in this repository's lockfiles yet, so the database is `unavailableDb`: every
// message is refused with a 4xx until a driver is wired in here. That is the fail-closed default.

import { loadConfig } from './config.js';
import { consoleLog } from './log.js';
import { createHealthServer } from './health.js';
import { createMailServer, createSpoolSender, newCounters } from './smtp.js';
import { unavailableDb } from './store.js';

const config = loadConfig(process.env);
const counters = newCounters();

const smtp = createMailServer({
  siteUrl: config.siteUrl,
  budgetMs: config.budgetMs,
  maxMessageBytes: config.maxMessageBytes,
  maxSessions: config.maxSessions,
  db: unavailableDb,
  spool: createSpoolSender({
    host: config.spoolHost,
    port: config.spoolPort,
    user: config.spoolUser,
    password: config.spoolPassword,
  }),
  fetch,
  log: consoleLog,
  counters,
});

const health = createHealthServer(counters);

smtp.listen(config.smtpPort, '0.0.0.0', () => consoleLog({ verdict: 'refused', class: 'started' }));
health.listen(config.healthPort, '127.0.0.1');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    smtp.close(() => health.close(() => process.exit(0)));
  });
}
