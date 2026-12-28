// Usage: node holdWriteLock.mjs <db path> <hold ms>
// Takes the database's write lock with an IMMEDIATE transaction, prints "locked",
// holds it for <hold ms>, then commits. A second connection asking for the lock
// meanwhile must wait for it, not fail at once.
import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';

const [dbPath, holdMs] = process.argv.slice(2);
const client = new Database(dbPath, { timeout: 5000 });
client.pragma('journal_mode = WAL');
client.exec('BEGIN IMMEDIATE');
// writeSync: an asynchronous stdout pipe would not flush while the wait below blocks.
writeSync(1, 'locked\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
client.exec('COMMIT');
client.close();
