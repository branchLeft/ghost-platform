import { mkdtempSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSinkEntries } from '../test-local/sinkLog.js';

interface Entry {
  event: string;
}

const fresh = (): string => join(mkdtempSync(join(tmpdir(), 'sink-log-')), 'sink.ndjson');

describe('readSinkEntries', () => {
  it('gives the entries before a cut last line', () => {
    const path = fresh();
    writeFileSync(path, '{"event":"a"}\n{"event":"b"}\n{"event":"c');
    expect(readSinkEntries<Entry>(path)).toEqual([{ event: 'a' }, { event: 'b' }]);
  });

  it('gives all entries once the cut line is completed', () => {
    const path = fresh();
    writeFileSync(path, '{"event":"a"}\n{"event":"b"}\n{"event":"c');
    appendFileSync(path, '"}\n');
    expect(readSinkEntries<Entry>(path)).toEqual([{ event: 'a' }, { event: 'b' }, { event: 'c' }]);
  });

  it('gives nothing for a file with only a half-written line', () => {
    const path = fresh();
    writeFileSync(path, '{"event":"a');
    expect(readSinkEntries<Entry>(path)).toEqual([]);
  });

  it('gives nothing for a missing file', () => {
    expect(readSinkEntries<Entry>(join(tmpdir(), 'no-such-sink-log.ndjson'))).toEqual([]);
  });

  it('throws on a complete line that is not JSON', () => {
    const path = fresh();
    writeFileSync(path, '{"event":"a"}\nnot json\n{"event":"c"}\n');
    expect(() => readSinkEntries<Entry>(path)).toThrow();
  });
});
