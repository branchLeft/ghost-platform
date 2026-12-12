import { IdentityAttacherDb } from 'ghost-platform-portal-data/identity-attacher';
import { readText, requireEnv } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';
import { recordResults } from './attachRecord.js';
import { parseAwaitingAccounts } from './listedAccounts.js';

// Records the identity command's results: each organisation made is written against its account in
// the portal database. It runs as the identity attacher login and holds no identity credential. The
// work list, when named, bounds which accounts may be recorded. Exit 0 when the run was clean, 1
// otherwise. The log goes to standard error, with account ids and fixed words only.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<number> {
  const databaseUrl = readText(requireEnv(process.env, 'IDENTITY_DATABASE_URL_FILE')).trim();
  const results = readText(requireEnv(process.env, 'IDENTITY_RESULTS_FILE'));
  const listFile = process.env['IDENTITY_AWAITING_FILE'];
  const listed =
    listFile === undefined || listFile === ''
      ? undefined
      : parseAwaitingAccounts(readText(listFile));
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    const outcome = await recordResults(new IdentityAttacherDb(pool), results, writeLine, listed);
    writeLine(
      `identity: recorded ${outcome.summary.recorded}, not attachable ${outcome.summary.notAttachable}, ` +
        `drift ${outcome.summary.drift}, refused ${outcome.summary.refused}, failed ${outcome.summary.failed}`
    );
    return outcome.ok ? 0 : 1;
  } finally {
    await pool.end();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    writeLine(`identity: record failed: ${error instanceof Error ? error.name : typeof error}`);
    process.exitCode = 1;
  }
);
