import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { readScrape } from '../collector/readScrape.js';
import { createPortalPool } from '../shell/pool.js';
import { readText, requireEnv } from '../shell/config.js';
import { MAX_REPORT_BYTES, recordPlacement } from './recordPlacement.js';

// One run of the placement recorder: the program on ops1 that checked the controller's report file
// sends its bytes on standard input, and the run's lines go to standard error. It holds no
// credential the console does not already hold: the console's own database URL file. Exit 0 when
// the report was read and every claim was recorded, already there or skipped (a tenant the register
// does not hold yet, which the next run may find); 1 otherwise, including a claim the register
// refused, which a person is to look at.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<number> {
  const databaseUrl = readText(requireEnv(process.env, 'CONSOLE_DATABASE_URL_FILE')).trim();
  const report = await readScrape(process.stdin, MAX_REPORT_BYTES);
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    const summary = await recordPlacement({ sink: new OwnerDb(pool), report, log: writeLine });
    return summary.accepted && summary.refused === 0 && summary.failed === 0 ? 0 : 1;
  } finally {
    await pool.end();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // The error's name alone: its message can carry connection details.
    writeLine(`placement: run failed: ${error instanceof Error ? error.name : typeof error}`);
    process.exitCode = 1;
  }
);
