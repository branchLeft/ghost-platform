import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createPortalPool } from '../shell/pool.js';
import { readText, requireEnv } from '../shell/config.js';
import { renderHealthTargets } from './healthTargets.js';

// The first half of one run of the health collector: the native program on ops1
// runs this in the console container, and reads the tenants the portal places
// from standard output (the container has no route to a host, and the database
// publishes no port, so only here can the placement be read). It holds no
// credential the console does not already hold: the console's own database URL
// file, which the container is given. Standard error carries the run's one
// failure line. Exit 0 when the list was written; 1 otherwise.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<number> {
  const databaseUrl = readText(requireEnv(process.env, 'CONSOLE_DATABASE_URL_FILE')).trim();
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    process.stdout.write(await renderHealthTargets(new OwnerDb(pool)));
    return 0;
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
    writeLine(`health-targets: run failed: ${error instanceof Error ? error.name : typeof error}`);
    process.exitCode = 1;
  }
);
