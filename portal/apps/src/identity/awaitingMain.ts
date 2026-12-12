import { IdentityAttacherDb } from 'ghost-platform-portal-data/identity-attacher';
import { readText, requireEnv } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';
import { writeAwaitingList } from './awaitingList.js';

// Writes the work list for the identity command: the sign-ups waiting for an organisation. It runs
// as the identity attacher login, whose connection file it names, and holds no identity credential.
// Exit 0 when the file was written; 1 otherwise. The log goes to standard error, with counts only.
const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(): Promise<number> {
  const databaseUrl = readText(requireEnv(process.env, 'IDENTITY_DATABASE_URL_FILE')).trim();
  const path = requireEnv(process.env, 'IDENTITY_AWAITING_FILE');
  const pool = createPortalPool({ connectionString: databaseUrl, onError: writeLine });
  try {
    await writeAwaitingList(new IdentityAttacherDb(pool), path, writeLine);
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
    writeLine(`identity: list failed: ${error instanceof Error ? error.name : typeof error}`);
    process.exitCode = 1;
  }
);
