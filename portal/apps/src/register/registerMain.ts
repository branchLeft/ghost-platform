import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { readScrape } from '../collector/readScrape.js';
import { loadEstate } from '../console/config.js';
import { readText, requireEnv } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';
import { MAX_ENTRY_BYTES, runRegister } from './registerEntry.js';

// One run of the register entry program: the native step on ops1 that holds the committed entry
// pipes it to this program inside the console container, and the run's one line goes to standard
// error. It holds no credential the console does not already hold: the console's own database URL
// file. Exit 0 when the register holds the entry; 1 otherwise.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<number> {
  const databaseUrl = readText(requireEnv(process.env, 'CONSOLE_DATABASE_URL_FILE')).trim();
  const text = await readScrape(process.stdin, MAX_ENTRY_BYTES);
  if (text === null) {
    writeLine('register: refused ENTRY_INVALID');
    return 1;
  }
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    // The estate's per-host limit, when the console has one: a registration takes a place on its
    // host like any tenant, so a full host refuses it. With no estate settings, no limit applies.
    const estate = loadEstate(process.env, readText);
    return await runRegister(text, new OwnerDb(pool), writeLine, estate?.perHostLimit);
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
    writeLine(`register: failed ${error instanceof Error ? error.name : typeof error}`);
    process.exitCode = 1;
  }
);
