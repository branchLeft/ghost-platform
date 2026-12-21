import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// A failure that carries no error code (not an errno from the file system) still reaches the operator
// as the audit write's own refusal, with its message. Only `chmod` is made to fail here.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    chmod: vi.fn(async () => {
      throw new Error('the audit file refused the mode');
    }),
  };
});

const { AuditWriteError, createFileAuditLog } = await import('../../src/auditLog.js');

describe('the audit log says why a record could not be written, even without an errno code', () => {
  it('raises AuditWriteError carrying the failure message when the error has no code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'audit-nocode-'));
    const path = join(dir, 'audit.jsonl');
    const log = createFileAuditLog(path);
    const outcome = log.record({
      requestedBy: 'promotion-controller',
    } as Parameters<typeof log.record>[0]);
    await expect(outcome).rejects.toBeInstanceOf(AuditWriteError);
    await expect(outcome).rejects.toThrow('the audit file refused the mode');
    // The line was written before the mode step; nothing was lost silently.
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(1);
  });
});
