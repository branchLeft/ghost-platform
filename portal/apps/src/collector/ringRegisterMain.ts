import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createPortalPool } from '../shell/pool.js';
import { readText, requireEnv } from '../shell/config.js';
import { renderRingRegister } from './ringRegister.js';

// The program on ops1 that writes the tenant register for the ring controller: it runs in the
// console container, and reads the register from standard output (the container has no route to a
// host, and the database publishes no port, so only here can the register be read). It holds no
// credential the console does not already hold: the console's own database URL file. Standard error
// carries the run's one failure line. Exit 0 when the register was written; 1 otherwise.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<number> {
  const databaseUrl = readText(requireEnv(process.env, 'CONSOLE_DATABASE_URL_FILE')).trim();
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    process.stdout.write(await renderRingRegister(new OwnerDb(pool)));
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
    writeLine(`ring-register: run failed: ${error instanceof Error ? error.name : typeof error}`);
    process.exitCode = 1;
  }
);
