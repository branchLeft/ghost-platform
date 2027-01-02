import { readFileSync } from 'node:fs';
import { FileMailSink } from 'ghost-platform-broker/mail-sink-files';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createPortalPool } from '../shell/pool.js';
import { LIFECYCLE_VARIABLES, LifecycleConfigError, loadLifecycleConfig } from './config.js';
import { EstateFileError, parseEstate } from './estate.js';
import { createOwnerMailer } from './ownerMailer.js';
import { createReminderSend } from './reminderSend.js';
import { sweepTrialReminders, type ReminderTrial } from './trialReminderSweep.js';

// One pass of the trial reminder sweep, then exit. Nothing in this repo schedules it: the
// timer that runs it again lives outside this repo and is not yet added.
// Exit 0 when the pass reached its end; 2 when the configuration or the estate is
// unusable; 1 when the pass itself failed. Every line carries a name or a code, never
// a value: not an address, a hostname, a passphrase or a database URL.

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_DAYS = 2;
const MAX_DAYS = 366;

// Held until self-serve extension is mounted: frontdoor/main.ts passes no `extension`, so the
// first wording's "extend it once yourself" line would point at a page that is not there.
const REMINDER_FIRST_WORDING_OPEN = false;

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'non-error');

async function main(): Promise<number> {
  let config: ReturnType<typeof loadLifecycleConfig>;
  let estate: ReturnType<typeof parseEstate>;
  try {
    config = loadLifecycleConfig(process.env);
    estate = parseEstate(readFileSync(config.estateFile, 'utf8'));
  } catch (error) {
    const names =
      error instanceof LifecycleConfigError
        ? error.variables
        : error instanceof EstateFileError
          ? error.keys
          : [];
    writeLine(JSON.stringify({ event: 'reminder_inputs_unusable', error: nameOf(error), names }));
    return 2;
  }
  // The reminder's "Your trial" link is required: without it the mail would have no page to point at.
  if (config.trialPageUrl === undefined) {
    writeLine(
      JSON.stringify({
        event: 'reminder_inputs_unusable',
        error: 'missing',
        names: [LIFECYCLE_VARIABLES.trialPageUrl],
      })
    );
    return 2;
  }
  const trialPageUrl = config.trialPageUrl;
  const mailer = createOwnerMailer(config.smtp);
  const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
  try {
    const db = new ProvisionerDb(pool);
    await sweepTrialReminders({
      trials: async () => {
        const candidates = await db.reminderCandidates();
        const trials: ReminderTrial[] = [];
        for (const c of candidates) {
          // A trial with no hostname has no site to remind of: left out, not sent.
          if (c.hostname === null) continue;
          const days = Math.round((c.endsAt.getTime() - c.issuedAt.getTime()) / DAY_MS);
          trials.push({
            trialId: c.demoId,
            endsAt: c.endsAt,
            customerEmail: c.customerEmail,
            askedToEnd: c.askedToEnd,
            movingToPlan: c.movingToPlan,
            noEndDate: c.noEndDate,
            extended: c.state === 'EXTENDED',
            siteUrl: `https://${c.hostname}.${estate.zones.demoZone}`,
            portalUrl: trialPageUrl,
            totalDays: Math.min(MAX_DAYS, Math.max(MIN_DAYS, days)),
          });
        }
        return trials;
      },
      now: () => new Date(),
      firstWordingOpen: REMINDER_FIRST_WORDING_OPEN,
      claim: (trialId, endsAt) => db.claimReminder(trialId, endsAt),
      release: (trialId, endsAt) => db.releaseReminder(trialId, endsAt),
      send: createReminderSend({
        sink: new FileMailSink(config.sinkDir, Date.now),
        mailer,
        accepts: config.arrivalAccepts,
        log: writeLine,
      }),
      log: writeLine,
    });
    return 0;
  } catch (error) {
    writeLine(JSON.stringify({ event: 'trial_reminder_sweep_failed', error: nameOf(error) }));
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// An explicit exit: a kept-alive connection to the database must not hold the pass open.
process.exit(await main());
