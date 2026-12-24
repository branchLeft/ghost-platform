/**
 * Sabotage pairs for the release adapter: each mutation of the real source must make the
 * scenario FAIL on the copy and PASS on the real module. A mutation that does not apply throws.
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as real from '../../src/releaseSource.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';
import {
  canonicalPayload,
  ENDPOINT,
  envelopeFor,
  fakeStore,
  keyPaths,
  NOW,
  recordOf,
  signer,
} from './helpers/releaseFixtures.js';
import { recordObjectKey } from '../../src/releaseRecord.js';

type Module = typeof real;
afterAll(() => cleanupSabotageTmp());

/** True when a record whose one signed byte was changed is refused (no release). */
async function changedByteIsRefused(mod: Module): Promise<boolean> {
  const signed = signer();
  const store = fakeStore();
  const record = recordOf();
  const tampered = canonicalPayload(record)
    .toString('utf8')
    .replace('notes.example.test', 'notes.example.tesu');
  const parsed = JSON.parse(
    envelopeFor(canonicalPayload(record), signed.keys.privateKey, signed.keys.publicKey)
  );
  parsed.payload = Buffer.from(tampered).toString('base64');
  store.objects.set(recordObjectKey(record), Buffer.from(JSON.stringify(parsed)));
  const paths = await keyPaths(signed.keys.publicKey);
  const read = mod.createReadRelease({
    endpoint: ENDPOINT,
    readerKeyFile: paths.readerKeyFile,
    publicKeyFile: paths.publicKeyFile,
    fetch: store.fetch,
    now: () => NOW,
  });
  return (await read()).status === 'refused';
}

const mutate = (file: string, find: string, replace: string): Mutation => ({ file, find, replace });

describe('release source sabotage pairs', () => {
  it('skipping the signature check lets a changed record through', async () => {
    const sabotaged = await importSabotaged<Module>('releaseSource.ts', [
      mutate(
        'releaseRecord.ts',
        'if (!verify(null, signedBytes(payload), trusted, signature)) {',
        'if (false) {'
      ),
    ]);
    expect(await changedByteIsRefused(sabotaged)).toBe(false);
    expect(await changedByteIsRefused(real)).toBe(true);
  });
});
