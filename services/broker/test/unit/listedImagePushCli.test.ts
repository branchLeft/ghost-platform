import { describe, expect, it } from 'vitest';
import type { ListedOutcome, ListedPushArgs } from '../../src/listedImagePush.js';
import { runListedPush, type ListedCliDeps } from '../../src/listedImagePushCli.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const SIGNER = 'branchLeft/ghost-platform/.github/workflows/demo-edge-image.yml';
const LIST = JSON.stringify({
  images: [
    {
      name: 'demo-edge',
      repository: 'ghcr.io/branchleft/demo-edge',
      digest: DIGEST,
      repo: 'branchLeft/ghost-platform',
      signer: SIGNER,
    },
  ],
});
const EMPTY = JSON.stringify({
  images: [
    {
      name: 'demo-edge',
      repository: 'ghcr.io/branchleft/demo-edge',
      digest: '',
      repo: 'branchLeft/ghost-platform',
      signer: SIGNER,
    },
  ],
});

const ENV: Record<string, string | undefined> = {
  LISTED_IMAGES_FILE: '/lists/carried.json',
  PUSH_BASE_URL: 'https://demo1.example.test',
  PUSH_KEY_PATH: '/keys/push.key',
  VERIFY_SCRIPT: '/checkout/verify.sh',
  LISTED_IMAGES_WORK_DIR: '/work',
  LISTED_IMAGES_LEDGER: '/state/ledger.json',
};

interface Calls {
  keyReads: string[];
  pushes: ListedPushArgs[];
}

function fakeDeps(list: string, outcomes: ListedOutcome[]): { cli: ListedCliDeps; calls: Calls } {
  const calls: Calls = { keyReads: [], pushes: [] };
  const cli: ListedCliDeps = {
    readListFile: () => list,
    readKey: async (path) => {
      calls.keyReads.push(path);
      return Buffer.alloc(32, 9);
    },
    provenance: (verifyScript) => ({ verifyScript }) as never,
    ledger: () => ({ has: () => false, record: () => undefined }),
    push: async (args) => {
      calls.pushes.push(args);
      return outcomes;
    },
  };
  return { cli, calls };
}

describe('runListedPush (the listed-image CLI)', () => {
  it('with nothing listed prints {"listed":0}, exits 0, and reads neither the key nor the script', async () => {
    const { cli, calls } = fakeDeps(EMPTY, []);
    const result = await runListedPush(ENV, cli);
    expect(result).toEqual({ exitCode: 0, lines: ['{"listed":0}'] });
    expect(calls.keyReads).toEqual([]);
    expect(calls.pushes).toEqual([]);
  });

  it('sends the listed image to the host, prints one line per outcome, and exits 0 when all are sent', async () => {
    const sent: ListedOutcome[] = [{ name: 'demo-edge', outcome: 'sent', status: 200 }];
    const { cli, calls } = fakeDeps(LIST, sent);
    const result = await runListedPush(ENV, cli);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([JSON.stringify(sent[0])]);
    expect(calls.keyReads).toEqual(['/keys/push.key']);
    expect(calls.pushes[0]?.host).toBe('demo1');
    expect(calls.pushes[0]?.baseUrl).toBe('https://demo1.example.test');
    expect(calls.pushes[0]?.images.map((image) => image.name)).toEqual(['demo-edge']);
  });

  it('exits 1 when any image was refused, and says so on its line', async () => {
    const refused: ListedOutcome[] = [
      { name: 'demo-edge', outcome: 'refused', reason: 'the receiver answered 507' },
    ];
    const result = await runListedPush(ENV, fakeDeps(LIST, refused).cli);
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toContain('the receiver answered 507');
  });

  it('uses LISTED_IMAGES_HOST as the ledger host when it is set', async () => {
    const { cli, calls } = fakeDeps(LIST, []);
    await runListedPush({ ...ENV, LISTED_IMAGES_HOST: 'demo2' }, cli);
    expect(calls.pushes[0]?.host).toBe('demo2');
  });

  it.each(Object.keys(ENV))(
    'refuses to run with %s unset, once something is listed',
    async (name) => {
      const env: Record<string, string | undefined> = { ...ENV, [name]: undefined };
      const { cli } = fakeDeps(LIST, []);
      await expect(runListedPush(env, cli)).rejects.toThrow(`${name} is not set`);
    }
  );
});
