import { describe, expect, it } from 'vitest';
import { createRunningEngineReader } from '../../src/runningEngineReader.js';
import { RingAssignmentError } from '../../src/ringMembership.js';
import { engineFromClient, SourceUnavailableError } from '../../src/registerRingMembership.js';

describe('createRunningEngineReader', () => {
  it('returns the client the running site reports for the tenant it asked about', async () => {
    const asked: string[] = [];
    const reader = createRunningEngineReader(async (tenantId) => {
      asked.push(tenantId);
      return 'mysql2';
    });
    await expect(reader.readDatabaseClient('tenant-a')).resolves.toBe('mysql2');
    expect(asked).toEqual(['tenant-a']);
  });

  it('throws SourceUnavailableError when the site does not answer, never a guessed client', async () => {
    const reader = createRunningEngineReader(async () => {
      throw new Error('connection refused');
    });
    await expect(reader.readDatabaseClient('tenant-a')).rejects.toBeInstanceOf(
      SourceUnavailableError
    );
  });

  it.each([
    ['a number', 42],
    ['null', null],
    ['an object', { client: 'mysql' }],
    ['an empty string', ''],
  ])('refuses a reply that is %s', async (_name, reply) => {
    const reader = createRunningEngineReader(async () => reply);
    await expect(reader.readDatabaseClient('tenant-a')).rejects.toBeInstanceOf(RingAssignmentError);
  });

  it.each(['', ' padded', '../escape', 'a/b', 'a?b=c'])(
    'refuses a tenant id that is not a plain id (%j) before asking the site',
    async (tenantId) => {
      let called = false;
      const reader = createRunningEngineReader(async () => {
        called = true;
        return 'mysql';
      });
      await expect(reader.readDatabaseClient(tenantId)).rejects.toBeInstanceOf(RingAssignmentError);
      expect(called).toBe(false);
    }
  );

  it.each(['.', '..'])(
    'refuses the dot-segment id %j before the site is asked',
    async (tenantId) => {
      const asked: string[] = [];
      const reader = createRunningEngineReader(async (id) => {
        asked.push(id);
        return 'sqlite3';
      });
      await expect(reader.readDatabaseClient(tenantId)).rejects.toBeInstanceOf(RingAssignmentError);
      expect(asked).toEqual([]);
    }
  );

  it('does not echo the tenant id or the site reply in its errors', async () => {
    const reader = createRunningEngineReader(async () => ({ secret: 'tok-123' }));
    const error = await reader.readDatabaseClient('tenant-secret-id').then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain('tenant-secret-id');
    expect(String((error as Error).message)).not.toContain('tok-123');
  });

  it('feeds engineFromClient: a reported sqlite3 client is the sqlite engine', async () => {
    const reader = createRunningEngineReader(async () => 'sqlite3');
    expect(engineFromClient(await reader.readDatabaseClient('demo-1'))).toBe('sqlite');
  });
});
