import { readFileSync } from 'node:fs';
import { FileMailSink } from 'ghost-platform-broker/mail-sink-files';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createPortalPool } from '../shell/pool.js';
import { LifecycleConfigError, loadLifecycleConfig } from './config.js';
import { EstateFileError, parseEstate } from './estate.js';
import { createTrialEndedSender } from './endedMail.js';
import { createOwnerMailer } from './ownerMailer.js';
import { sweepTrialEnded, type EndedTrial } from './trialEndedSweep.js';

// One pass of the ended-trial sweep, then exit. Nothing in this repo schedules it: the timer
// that runs it again lives outside this repo and is not yet added. Like the reminder, a real
// address is mailed only when LIFECYCLE_ARRIVAL_ACCOUNTS lists it; a `.invalid` test address is held.
// Exit 0 when the pass reached its end; 2 when the configuration or the estate is
// unusable; 1 when the pass itself failed. Every line carries a name or a code, never
// a value: not an address, a hostname, a passphrase or a database URL.

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'non-error');

async function main(): Promise<number> {
  let config: ReturnType<typeof loadLifecycleConfig>;
  try {
    config = loadLifecycleConfig(process.env);
    parseEstate(readFileSync(config.estateFile, 'utf8'));
  } catch (error) {
    const names =
      error instanceof LifecycleConfigError
        ? error.variables
        : error instanceof EstateFileError
          ? error.keys
          : [];
    writeLine(JSON.stringify({ event: 'ended_inputs_unusable', error: nameOf(error), names }));
    return 2;
  }
  const mailer = createOwnerMailer(config.smtp);
  const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
  try {
    const db = new ProvisionerDb(pool);
    const send = createTrialEndedSender({
      mailer,
      sink: new FileMailSink(config.sinkDir, Date.now),
      accepts: config.arrivalAccepts,
      log: writeLine,
    });
    await sweepTrialEnded({
      trials: async () => {
        const candidates = await db.endedCandidates();
        const trials: EndedTrial[] = candidates.map((c) => ({
          trialId: c.demoId,
          endsAt: c.endsAt,
          customerEmail: c.customerEmail,
          movingToPlan: c.movingToPlan,
          noEndDate: c.noEndDate,
          termPassed: c.termPassed,
        }));
        return trials;
      },
      claim: (trialId, endsAt) => db.claimEndedMail(trialId, endsAt),
      release: (trialId, endsAt) => db.releaseEndedMail(trialId, endsAt),
      send: (to) => send(to),
      log: writeLine,
    });
    return 0;
  } catch (error) {
    writeLine(JSON.stringify({ event: 'trial_ended_sweep_failed', error: nameOf(error) }));
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// An explicit exit: a kept-alive connection to the database must not hold the pass open.
process.exit(await main());
