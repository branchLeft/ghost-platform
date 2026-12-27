import { existsSync, readFileSync } from 'node:fs';

/**
 * Every complete entry of the mail sink's NDJSON log: the lines up to the last
 * newline. The sink appends while a test reads, so the last line may be half
 * written; that part has no newline yet and waits for the next read. A complete
 * line that is not JSON still throws.
 */
export function readSinkEntries<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline < 0) return [];
  return text
    .slice(0, lastNewline)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}
