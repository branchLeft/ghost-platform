import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { readText, requireEnv } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';
import { erasuresWaitingLine } from './waiting.js';

// One read for the control host's monitoring, run inside the console container
// with the console's own database URL file. It prints one line on standard output
// and exits 0, or prints nothing there and exits 1, so a failed read is never a
// count of none.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<void> {
  const databaseUrl = readText(requireEnv(process.env, 'CONSOLE_DATABASE_URL_FILE')).trim();
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    process.stdout.write(`${await erasuresWaitingLine(new OwnerDb(pool))}\n`);
  } finally {
    await pool.end();
  }
}

run().catch((error: unknown) => {
  // The error's name alone: its message can carry connection details.
  writeLine(`erasure: waiting: ${error instanceof Error ? error.name : typeof error}`);
  process.exitCode = 1;
});
