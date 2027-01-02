/**
 * Sabotage pairs for the release reader. Each one breaks one real line of `src/` in a throwaway copy,
 * asserts the property FAILS on that copy, then asserts it HOLDS on the real module.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import * as real from '../../src/releaseSource.js';
import { removeAll } from './helpers/chainFixtures.js';
import {
  BUCKET,
  ENDPOINT,
  REGION,
  digestOf,
  envelopeFor,
  keyOf,
  makeFakeStore,
  makeRig,
  makeSigner,
  recordFor,
} from './helpers/releaseRecords.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

type Module = typeof real;

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});
afterAll(() => {
  cleanupSabotageTmp();
});

/** A good, signed record with its payload then altered: the signature no longer covers it. */
async function tamperedRun(mod: Module): Promise<{ status: string; urls: string[] }> {
  const signer = makeSigner();
  const rig = await makeRig([signer]);
  dirs.push(rig.dir);
  const record = recordFor('v1.4.0', digestOf('a'));
  const tampered = JSON.parse(envelopeFor(record, signer)) as { payload: string };
  tampered.payload = Buffer.from(JSON.stringify(recordFor('v1.4.0', digestOf('b')))).toString(
    'base64'
  );
  const store = makeFakeStore();
  store.objects.set(
    keyOf(recordFor('v1.4.0', digestOf('b'))),
    Buffer.from(JSON.stringify(tampered))
  );
  const reading = await mod.createReadRelease({
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: REGION,
    readerCredentialFile: rig.readerCredentialFile,
    trustedKeysFile: rig.trustedKeysFile,
    fetch: store.fetch,
    now: () => new Date('2027-01-02T12:00:00Z'),
  })();
  return { status: reading.status, urls: store.urls };
}

const mutate = (file: string, find: string, replace: string): Mutation => ({ file, find, replace });

describe('release reader sabotage pairs', () => {
  it('a wrongly-signed record is refused; with the signature check removed it is taken', async () => {
    const sabotaged = await importSabotaged<Module>('releaseSource.ts', [
      mutate(
        'releaseRecord.ts',
        'if (!verify(null, signedBytes(payload), trusted, signature)) {',
        'if (false) {'
      ),
    ]);
    expect((await tamperedRun(sabotaged)).status).toBe('release');
    expect((await tamperedRun(real)).status).toBe('refused');
  });

  it('no request goes to GitHub; with the read pointed at github.com the request is sent there', async () => {
    const sabotaged = await importSabotaged<Module>('releaseSource.ts', [
      mutate(
        'releaseObjectStore.ts',
        'const url = `https://${host}${path}',
        'const url = `https://github.com${path}'
      ),
    ]);
    const onSabotaged = await tamperedRun(sabotaged);
    expect(onSabotaged.urls.some((u) => new URL(u).hostname === 'github.com')).toBe(true);
    const onReal = await tamperedRun(real);
    expect(onReal.urls.some((u) => new URL(u).hostname === 'github.com')).toBe(false);
  });
});
