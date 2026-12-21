import { writeFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsCliProofStore } from '../../src/index.js';
import type { AttestationStoreSettings } from '../../src/offlineProof.js';

/**
 * The aws CLI is replaced by a scripted fake: each call takes the next reply from `replies`.
 * A reply is either stdout text or an error with an exit code.
 */
type Reply = { stdout: string } | { code: number };
const replies: Reply[] = [];
const calls: { args: string[]; env: Record<string, string> }[] = [];

vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    args: string[],
    opts: { env: Record<string, string> },
    cb: (error: { code?: number } | null, stdout: string) => void
  ) => {
    calls.push({ args, env: opts.env });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('no scripted reply');
    // get-object writes its bytes to the last argument (the target file).
    if (args.includes('get-object') && 'stdout' in reply) {
      writeFileSync(args[args.length - 1] ?? '', 'bytes-from-bucket');
    }
    if ('code' in reply) cb({ code: reply.code }, '');
    else cb(null, reply.stdout);
  },
}));

const SETTINGS: AttestationStoreSettings = {
  endpoint: 'https://objects.example.invalid',
  bucket: 'release-records',
  region: 'eu-west-2',
  credentialsFile: '/etc/controller/reader.cred',
};

beforeEach(() => {
  replies.length = 0;
  calls.length = 0;
});

describe('AwsCliProofStore', () => {
  it('lists keys under the prefix and keeps only strings', async () => {
    replies.push({ stdout: '["a/one.json", 7, "a/two.json"]' });
    const store = new AwsCliProofStore(SETTINGS);
    expect(await store.list('a/')).toEqual(['a/one.json', 'a/two.json']);
    await store.close();
  });

  it('lists nothing when the bucket answers null or empty', async () => {
    replies.push({ stdout: 'null\n' });
    replies.push({ stdout: '' });
    const store = new AwsCliProofStore(SETTINGS);
    expect(await store.list('a/')).toEqual([]);
    expect(await store.list('a/')).toEqual([]);
    await store.close();
  });

  it('lists nothing when the answer is not a list', async () => {
    replies.push({ stdout: '{"not":"a list"}' });
    const store = new AwsCliProofStore(SETTINGS);
    expect(await store.list('a/')).toEqual([]);
    await store.close();
  });

  it('reads the size of an object', async () => {
    replies.push({ stdout: '1234' });
    const store = new AwsCliProofStore(SETTINGS);
    expect(await store.size('a/one.json')).toBe(1234);
    await store.close();
  });

  it('refuses a size that is not a number', async () => {
    replies.push({ stdout: '"unknown"' });
    const store = new AwsCliProofStore(SETTINGS);
    await expect(store.size('a/one.json')).rejects.toThrow('storage read failed (no size)');
    await store.close();
  });

  it('fetches an object through a file and returns its bytes', async () => {
    replies.push({ stdout: '' });
    const store = new AwsCliProofStore(SETTINGS);
    const bytes = await store.get('a/one.json');
    expect(bytes.toString('utf8')).toBe('bytes-from-bucket');
    await store.close();
  });

  it('names only the exit status when the CLI fails, and passes the reader credentials only', async () => {
    replies.push({ code: 254 });
    const store = new AwsCliProofStore(SETTINGS);
    await expect(store.list('a/')).rejects.toThrow('storage read failed (exit 254)');
    expect(calls[0]?.env['AWS_SHARED_CREDENTIALS_FILE']).toBe(SETTINGS.credentialsFile);
    expect(calls[0]?.env['AWS_CONFIG_FILE']).toBe('/dev/null');
    await store.close();
  });

  it('names a signal when the CLI has no exit code', async () => {
    replies.push({ code: undefined as unknown as number });
    const store = new AwsCliProofStore(SETTINGS);
    await expect(store.size('a/one.json')).rejects.toThrow('storage read failed (exit signal)');
    await store.close();
  });
});
