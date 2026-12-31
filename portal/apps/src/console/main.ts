import { createServer } from 'node:http';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createPortalPool } from '../shell/pool.js';
import { createOwnerMailer } from '../lifecycle/ownerMailer.js';
import { createApprovalMailSender } from './approvalMail.js';
import { createApprovalReconciler } from './approvalReconcile.js';
import { approvalRecorder } from './requestsScreen.js';
import { createSignupExpiry } from './signupExpiry.js';
import { createSignupLock } from './signupLock.js';
import { eraseEndedTrials } from './trialErasure.js';
import { loadConsoleConfig } from './config.js';
import { createOwnerConsole } from './app.js';

/** How often an approval the database write lost is written again, without anyone opening a page. */
const RECONCILE_INTERVAL_MS = 60_000;

/** How often abandoned sign-ups are looked for. The term itself is the database function's. */
const SIGNUP_EXPIRY_INTERVAL_MS = 15 * 60_000;

/** How often records of ended trials are looked for. The term itself is the database function's. */
const TRIAL_ERASURE_INTERVAL_MS = 15 * 60_000;

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const config = loadConsoleConfig(process.env);
const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
const db = new OwnerDb(pool);
const signupLock = createSignupLock();
const { approvalMail: approvalMailOptions, ...consoleConfig } = config;
// One sender for both the Approve click and the reconcile, so the approval mail is the same either way.
const approvalMail =
  approvalMailOptions === undefined
    ? undefined
    : createApprovalMailSender({ mailer: createOwnerMailer(approvalMailOptions), log: writeLine });
const console_ = createOwnerConsole({
  ...consoleConfig,
  db,
  signupLock,
  onError: writeLine,
  ...(approvalMail === undefined ? {} : { approvalMail }),
});
// Needs no approval API: who became a customer is in this database, written as they signed up.
const eraseTrials = (): void => void eraseEndedTrials(db, writeLine);
eraseTrials();
setInterval(eraseTrials, TRIAL_ERASURE_INTERVAL_MS).unref();
if (config.provisioning !== undefined) {
  const reconciler = createApprovalReconciler(
    config.provisioning,
    approvalRecorder(db, config.estate),
    writeLine,
    approvalMail === undefined
      ? undefined
      : {
          send: approvalMail,
          addressOf: async (demoId) => (await db.demoRequest(demoId))?.verifiedAddress,
        }
  );
  const timer = setInterval(() => {
    reconciler
      .run()
      .then((outcome) => {
        const waiting = outcome.failed + outcome.missing;
        if (waiting > 0) writeLine(`ApprovalReconcile ${String(waiting)} unrecorded`);
      })
      // The error's name alone: its message can carry the database's or the API's text.
      .catch((error: unknown) =>
        writeLine(`ApprovalReconcile ${error instanceof Error ? error.name : 'Error'}`)
      );
  }, RECONCILE_INTERVAL_MS);
  timer.unref();
  // Abandoned sign-ups are freed only where the approval API is configured, because a tick
  // first reads everything it holds (see signupExpiry.ts): with none to read, nothing is freed.
  const signupExpiry = createSignupExpiry(db, reconciler, signupLock, writeLine);
  const expireSignups = (): void =>
    void signupExpiry
      .run()
      // The error's name alone: its message can carry the database's text.
      .catch((error: unknown) =>
        writeLine(`SignupExpiry ${error instanceof Error ? error.name : 'Error'}`)
      );
  expireSignups();
  setInterval(expireSignups, SIGNUP_EXPIRY_INTERVAL_MS).unref();
}
createServer((request, response) => void console_(request, response)).listen(config.port);
