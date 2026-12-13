import { createServer } from 'node:http';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createPortalPool } from '../shell/pool.js';
import { createApprovalReconciler } from './approvalReconcile.js';
import { approvalRecorder } from './requestsScreen.js';
import { loadConsoleConfig } from './config.js';
import { createOwnerConsole } from './app.js';

/** How often an approval the database write lost is written again, without anyone opening a page. */
const RECONCILE_INTERVAL_MS = 60_000;

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const config = loadConsoleConfig(process.env);
const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
const db = new OwnerDb(pool);
const console_ = createOwnerConsole({
  ...config,
  db,
  onError: writeLine,
});
if (config.provisioning !== undefined) {
  const reconciler = createApprovalReconciler(
    config.provisioning,
    approvalRecorder(db, config.estate)
  );
  const timer = setInterval(() => {
    reconciler
      .run()
      .then((outcome) => {
        if (outcome.failed > 0) writeLine(`ApprovalReconcile ${String(outcome.failed)} unrecorded`);
      })
      // The error's name alone: its message can carry the database's or the API's text.
      .catch((error: unknown) =>
        writeLine(`ApprovalReconcile ${error instanceof Error ? error.name : 'Error'}`)
      );
  }, RECONCILE_INTERVAL_MS);
  timer.unref();
}
createServer((request, response) => void console_(request, response)).listen(config.port);
