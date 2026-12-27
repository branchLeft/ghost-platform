// Usage: node holdWriteLock.ts <db path> <hold ms>
// Takes the database's write lock with an immediate transaction. Prints "held" once the
// lock is taken, holds it for <hold ms>, then ends the transaction. A reader that begins
// meanwhile is inside the holding time.
import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';

const [dbPath, holdMs] = process.argv.slice(2);
if (dbPath === undefined || holdMs === undefined) {
  throw new Error('usage: holdWriteLock.ts <db path> <hold ms>');
}
const client = new Database(dbPath, { timeout: 5000 });
client.pragma('journal_mode = WAL');
const holdTheLock = client.transaction(() => {
  // writeSync: an asynchronous stdout pipe would not flush while the wait below blocks.
  writeSync(1, 'held\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
});
holdTheLock.immediate();
client.close();
