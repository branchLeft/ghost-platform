import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermanentStepError } from '../../src/errors.js';
import type { StepRequest } from '../../src/executePorts.js';
import { FileGatewayHandOver, tenantOf } from '../../src/gatewayHandOver.js';
import { StorageGatewayAdmin, type AdminWireReply } from '../../src/storageGatewayAdmin.js';
import { StorageGatewayHost } from '../../src/storageGatewayHost.js';

/** Made up here; no gateway ever issued it. */
const CREDENTIAL = { keyId: 'TESTKEYID0123456', secret: 's'.repeat(43) };
const MINT = { folder: 'folder-0123456789', bucket: 'media-bucket', uploadCeilingMib: 512 };

let directory: string;
let copy: string;
let handOver: FileGatewayHandOver;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'gateway-refusals-'));
  chmodSync(directory, 0o700);
  copy = join(directory, 'gateway-handover-tenant-a.json');
  handOver = new FileGatewayHandOver(directory);
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const place = (text: string, mode = 0o600): void => {
  writeFileSync(copy, text, { mode });
  chmodSync(copy, mode);
};

const request = (over: Partial<StepRequest>): StepRequest =>
  ({
    id: 'mint-media-credential',
    key: 'tenant-a/mint-media-credential',
    inputs: { prefix: MINT.folder, bucket: MINT.bucket },
    ...over,
  }) as StepRequest;

/** What a promise was refused with; fails the test when it was not refused. */
async function refusal(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (e) {
    return e as Error;
  }
  throw new Error('nothing was refused');
}

describe('the held copy of a gateway credential', () => {
  it('is readable by its owner alone, is read back whole, and goes when discarded', async () => {
    expect(await handOver.has('tenant-a')).toBe(false);
    await handOver.store('tenant-a', CREDENTIAL);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(await handOver.read('tenant-a')).toEqual(CREDENTIAL);
    expect(await handOver.read('tenant-b')).toBeUndefined();
    await handOver.discard('tenant-a');
    expect(existsSync(copy)).toBe(false);
    await handOver.discard('tenant-a');
  });

  it('is never replaced', async () => {
    await handOver.store('tenant-a', CREDENTIAL);
    const second = { ...CREDENTIAL, secret: 'z'.repeat(43) };
    expect(await refusal(handOver.store('tenant-a', second))).toBeInstanceOf(PermanentStepError);
    expect(await handOver.read('tenant-a')).toEqual(CREDENTIAL);
  });

  it.each([
    ['cut off part-way', '{"keyId":"TESTKEYID0123456","sec'],
    ['not an object', '["TESTKEYID0123456"]'],
    ['with a third field', JSON.stringify({ ...CREDENTIAL, note: 'x' })],
    ['with a malformed key id', JSON.stringify({ ...CREDENTIAL, keyId: 'short' })],
    ['with a malformed secret', JSON.stringify({ ...CREDENTIAL, secret: 'short' })],
  ])('counts as not held when it is %s', async (_what, text) => {
    place(text);
    expect(await handOver.read('tenant-a')).toBeUndefined();
  });

  it('is not written when the credential is malformed', async () => {
    const work = handOver.store('tenant-a', { ...CREDENTIAL, keyId: 'short' });
    expect(await refusal(work)).toBeInstanceOf(PermanentStepError);
    expect(existsSync(copy)).toBe(false);
  });

  it('is refused when other users can reach it', async () => {
    place(JSON.stringify(CREDENTIAL), 0o640);
    expect((await refusal(handOver.read('tenant-a'))).message).toContain('other users');
  });

  it('is refused when it is a link, has a second name, is too large or is not a file', async () => {
    const elsewhere = join(directory, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify(CREDENTIAL), { mode: 0o600 });

    symlinkSync(elsewhere, copy);
    expect((await refusal(handOver.read('tenant-a'))).message).toContain('symbolic link');
    expect((await refusal(handOver.discard('tenant-a'))).message).toContain('regular file');
    rmSync(copy);

    linkSync(elsewhere, copy);
    expect((await refusal(handOver.read('tenant-a'))).message).toContain('more than one link');
    rmSync(copy);

    place('x'.repeat(4097));
    expect((await refusal(handOver.read('tenant-a'))).message).toContain('too large');
    rmSync(copy);

    mkdirSync(copy);
    expect((await refusal(handOver.read('tenant-a'))).message).toContain('regular file');
  });

  it('is refused when its directory is not the controller’s own', async () => {
    const of = async (path: string, owner = process.getuid?.()): Promise<string> =>
      (await refusal(new FileGatewayHandOver(path, owner).read('tenant-a'))).message;

    expect(await of(directory, (process.getuid?.() ?? 0) + 1)).toContain('another user');
    expect(await of(join(directory, 'missing'))).toContain('cannot be read');
    const file = join(directory, 'file');
    writeFileSync(file, '');
    expect(await of(file)).toContain('not a directory');
    const link = join(directory, 'link');
    symlinkSync(directory, link);
    expect(await of(link)).toContain('symbolic link');
    chmodSync(directory, 0o777);
    expect(await of(directory)).toContain('other users');
  });

  it('is only ever named after a tenant', async () => {
    expect(await refusal(handOver.read('../tenant-a'))).toBeInstanceOf(PermanentStepError);
    expect(tenantOf(request({}))).toBe('tenant-a');
    expect(() => tenantOf(request({ key: 'tenant-a/another-step' }))).toThrow('another step');
    expect(() => tenantOf(request({ key: '../x/mint-media-credential' }))).toThrow('no tenant');
  });
});

describe('the gateway admin client', () => {
  const keyFile = (): string => join(directory, 'controller-key.pem');
  const writeKey = (text: string): void => {
    writeFileSync(keyFile(), text, { mode: 0o600 });
  };
  const answering = (reply: AdminWireReply): StorageGatewayAdmin =>
    new StorageGatewayAdmin({
      wire: { send: () => Promise.resolve(reply) },
      keyFile: keyFile(),
      now: () => 0,
      nonce: () => 'nonce-0123456789',
    });

  beforeEach(() => {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeKey(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
  });

  it('takes a folder with no keys as already disabled', async () => {
    await answering({ status: 200, body: '' }).disableFolder(MINT.folder);
    await answering({ status: 404, body: '' }).disableFolder(MINT.folder);
  });

  it.each([
    [400, true],
    [403, true],
    [401, false],
    [409, false],
    [500, false],
  ])(
    'on HTTP %i, giving up for good is %s, and the answer is not quoted',
    async (status, final) => {
      const client = answering({ status, body: CREDENTIAL.secret });
      for (const call of [() => client.mint(MINT), () => client.disableFolder(MINT.folder)]) {
        const error = await refusal(call());
        expect(error instanceof PermanentStepError).toBe(final);
        expect(error.message).toContain(String(status));
        expect(error.message).not.toContain(CREDENTIAL.secret);
      }
    }
  );

  it.each([
    ['text that is not JSON', `<${CREDENTIAL.secret}>`, 'not JSON'],
    ['null', 'null', 'key id'],
    ['no key id', JSON.stringify({ secret: CREDENTIAL.secret }), 'key id'],
    ['a malformed secret', JSON.stringify({ ...CREDENTIAL, secret: 'short' }), 'secret'],
  ])('refuses a mint answered with %s, without quoting it', async (_what, body, named) => {
    const error = await refusal(answering({ status: 201, body }).mint(MINT));
    expect(error.message).toContain(named);
    expect(error.message).not.toContain(CREDENTIAL.secret);
  });

  it('refuses a key file that is missing, is not a key, or is another kind of key', async () => {
    const mint = (): Promise<unknown> =>
      answering({ status: 201, body: JSON.stringify(CREDENTIAL) }).mint(MINT);

    writeKey('not a key');
    expect((await refusal(mint())).message).toContain('not a PEM private key');
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    writeKey(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    expect((await refusal(mint())).message).toContain('not an Ed25519');
    rmSync(keyFile());
    expect(await refusal(mint())).toBeInstanceOf(PermanentStepError);
  });

  it('is not called for a folder or a bucket the gateway would not accept', async () => {
    let sent = 0;
    const admin = new StorageGatewayAdmin({
      wire: {
        send: () => {
          sent += 1;
          return Promise.resolve({ status: 500, body: '' });
        },
      },
      keyFile: keyFile(),
      now: () => 0,
      nonce: () => 'nonce-0123456789',
    });
    // Validation comes first: a folder or bucket the gateway would not accept never asks the app host.
    const appHost = {
      statusOf: (): Promise<never> => Promise.reject(new Error('the app host was asked')),
    };
    const host = new StorageGatewayHost({ admin, handOver, uploadCeilingMib: 512, appHost });
    const bad: StepRequest['inputs'][] = [
      { prefix: 'short', bucket: MINT.bucket },
      { prefix: MINT.folder, bucket: 'Not..A.Bucket' },
      {},
    ];
    for (const inputs of bad) {
      expect(await refusal(host.run(request({ inputs })))).toBeInstanceOf(PermanentStepError);
    }
    expect(sent).toBe(0);
  });
});
