/**
 * Sabotage pairs for the promotion ledger. Each breaks one real line of the
 * source in a throwaway copy, asserts the property FAILS on that copy, then
 * asserts it HOLDS on the real module.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import * as realLedger from '../../src/promotionLedger.js';
import {
  ENTRIES,
  IMAGE_A,
  NOW,
  makeDir,
  makeKeys,
  recordingSink,
  removeDirs,
} from './helpers/ledgerFixtures.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

type Module = typeof realLedger;

const dirs: string[] = [];
afterEach(async () => {
  await removeDirs(dirs);
});
afterAll(() => {
  cleanupSabotageTmp();
});

const sabotaged = (...mutations: Mutation[]) =>
  importSabotaged<Module>('promotionLedger.ts', mutations);

async function expectPair(
  mutations: Mutation[],
  scenario: (mod: Module) => Promise<boolean>
): Promise<void> {
  expect(await scenario(await sabotaged(...mutations))).toBe(false);
  expect(await scenario(realLedger)).toBe(true);
}

const ledgerMutation = (find: string, replace: string): Mutation => ({
  file: 'promotionLedger.ts',
  find,
  replace,
});

const refused = async (action: () => unknown): Promise<boolean> => {
  try {
    await action();
    return false;
  } catch {
    return true;
  }
};

const content = (over: Partial<realLedger.LedgerContent> = {}): realLedger.LedgerContent => ({
  seq: 1,
  issued: NOW,
  expires: new Date(NOW.getTime() + 3_600_000),
  entries: ENTRIES,
  ...over,
});

describe('an unsigned or wrongly signed ledger is never published', () => {
  const skipSelfCheck = ledgerMutation(
    'if (!isLedgerSignature(body, signature, publicKey)) {',
    'if (false as boolean) {'
  );

  it('a signature that does not verify against the committed public key uploads nothing', async () => {
    await expectPair([skipSelfCheck], async (mod) => {
      const dir = await makeDir(dirs);
      const sink = recordingSink();
      const publisher = mod.createLedgerPublisher({
        seqPath: join(dir, 'seq.json'),
        privateKey: makeKeys().privateKey,
        publicKey: makeKeys().publicKey, // not the signer's
        sink,
        now: () => NOW,
      });
      const didRefuse = await refused(() => publisher.publish(ENTRIES));
      return didRefuse && sink.puts.length === 0;
    });
  });

  it('a signature over another body does not pass the check', async () => {
    const skipVerify: Mutation = {
      file: 'sshSignature.ts',
      find: 'if (!verify(null, signedData(message, namespace, hash), publicKey, signature)) {',
      replace: 'if (false as boolean) {',
    };
    await expectPair([skipVerify], async (mod) => {
      const keys = makeKeys();
      const body = mod.renderLedgerBody(content());
      const signature = mod.signLedgerBody(body, keys.privateKey);
      return (
        mod.isLedgerSignature(body, signature, keys.publicKey) &&
        !mod.isLedgerSignature(`${body} `, signature, keys.publicKey)
      );
    });
  });
});

describe('a ledger the host would refuse is never published', () => {
  const rendersNothing =
    (entries: realLedger.LedgerEntry[], over?: Partial<realLedger.LedgerContent>) =>
    async (mod: Module) =>
      refused(() => mod.renderLedgerBody(content({ entries, ...over })));

  it('a window over 36 hours', async () => {
    await expectPair(
      [ledgerMutation('expires - issued > LEDGER_MAX_VALIDITY_MS', 'false as boolean')],
      rendersNothing([], { expires: new Date(NOW.getTime() + 40 * 3_600_000) })
    );
  });

  it('a uid outside the host range', async () => {
    await expectPair(
      [ledgerMutation('entry.uid > LEDGER_UID_MAX', 'false as boolean')],
      rendersNothing([{ uid: 31000, image: IMAGE_A, version: '1.0.0' }])
    );
  });

  it('a uid twice', async () => {
    await expectPair(
      [
        ledgerMutation(
          "if (seen.has(entry.uid)) throw new LedgerRefusedError('duplicate-uid');",
          ''
        ),
      ],
      rendersNothing([
        { uid: 30001, image: IMAGE_A, version: '1.0.0' },
        { uid: 30001, image: IMAGE_A, version: '1.0.1' },
      ])
    );
  });

  it('an image named by a tag', async () => {
    await expectPair(
      [ledgerMutation('!IMAGE.test(entry.image)', 'false as boolean')],
      rendersNothing([{ uid: 30001, image: 'ghcr.io/branchleft/website:latest', version: '1.0.0' }])
    );
  });

  it('a version that is not MAJOR.MINOR.PATCH', async () => {
    await expectPair(
      [ledgerMutation('!VERSION.test(entry.version)', 'false as boolean')],
      rendersNothing([{ uid: 30001, image: IMAGE_A, version: 'latest' }])
    );
  });
});

describe('a seq is saved before anything is uploaded', () => {
  it('after a failed upload the next ledger has a higher seq, never the same one', async () => {
    const dropSave: Mutation = ledgerMutation(
      'await writeFileAtomic(seqPath, `${JSON.stringify({ seq })}\\n`);',
      ''
    );
    await expectPair([dropSave], async (mod) => {
      const dir = await makeDir(dirs);
      const keys = makeKeys();
      const seqPath = join(dir, 'seq.json');
      const make = (sink: realLedger.LedgerSink) =>
        mod.createLedgerPublisher({
          seqPath,
          privateKey: keys.privateKey,
          publicKey: keys.publicKey,
          sink,
          now: () => NOW,
        });
      const first = await refused(() => make(recordingSink(2)).publish(ENTRIES)); // body up, signature fails
      const second = await make(recordingSink()).publish(ENTRIES);
      return first && second.seq === Math.floor(NOW.getTime() / 1000) + 1;
    });
  });
});

describe('a lost seq file never sends the seq backwards', () => {
  it('the first seq after the file is lost is not below the last one published', async () => {
    const dropFloor = ledgerMutation(
      'Math.max((await readSeq(seqPath)) + 1, Math.floor(issued.getTime() / 1000))',
      '(await readSeq(seqPath)) + 1'
    );
    await expectPair([dropFloor], async (mod) => {
      const dir = await makeDir(dirs);
      const keys = makeKeys();
      const seqPath = join(dir, 'seq.json');
      const make = (now: Date) =>
        mod.createLedgerPublisher({
          seqPath,
          privateKey: keys.privateKey,
          publicKey: keys.publicKey,
          sink: recordingSink(),
          now: () => now,
        });
      const before = await make(NOW).publish(ENTRIES);
      await rm(seqPath);
      const after = await make(new Date(NOW.getTime() + 60_000)).publish(ENTRIES);
      return after.seq > before.seq;
    });
  });
});
