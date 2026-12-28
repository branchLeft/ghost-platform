// Usage: node holdWriteLock.ts <db path> <hold ms>
// Takes the database's write lock with an IMMEDIATE transaction and makes a committed
// write under it. Prints "held" only after that write has returned, holds the lock for
// <hold ms>, then commits. A reader that begins meanwhile is inside the holding time.
import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';

const [dbPath, holdMs] = process.argv.slice(2);
if (dbPath === undefined || holdMs === undefined) {
  throw new Error('usage: holdWriteLock.ts <db path> <hold ms>');
}
const client = new Database(dbPath, { timeout: 5000 });
client.pragma('journal_mode = WAL');
client.exec('BEGIN IMMEDIATE');
client.exec('CREATE TABLE IF NOT EXISTS lock_holder (n INTEGER)');
client.exec('INSERT INTO lock_holder (n) VALUES (1)');
// writeSync: an asynchronous stdout pipe would not flush while the wait below blocks.
writeSync(1, 'held\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
client.exec('COMMIT');
client.close();
