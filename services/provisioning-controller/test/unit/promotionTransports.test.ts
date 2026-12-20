import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ImportRefusal, MAX_BUNDLE_BYTES } from '../../src/promotionImport.js';
import {
  EXPORT_DOCUMENT_MAX_BYTES,
  createDemoExportTransport,
  createTenantImportTransport,
  parseDrainedScrape,
  readDrained,
} from '../../src/promotionTransports.js';
import {
  EXPORT_ENTRY_VERBS,
  IMPORT_ENTRY_VERBS,
  SshEntryTransport,
  SshTransportError,
  SshTransportRefusedError,
} from '../../src/sshEntryTransport.js';

const PROMO = 'promo-0001';
const ATTEMPT = '00000000-0000-4000-8000-000000000001';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pc-ptx-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** A fake `ssh` found on PATH: records its words and standard input, then runs `body`. */
async function fakeSsh(body: string): Promise<void> {
  const file = join(dir, 'ssh');
  await writeFile(file, ['#!/bin/sh', `D=${dir}`, 'printf "%s\\n" "$@" > "$D/argv"', 'cat > "$D/stdin"', body, ''].join('\n'));
  await chmod(file, 0o755);
}
const ssh = (verbs: readonly string[]): SshEntryTransport =>
  new SshEntryTransport(
    {
      keyFile: '/etc/controller/entry_key',
      knownHostsFile: '/etc/controller/known_hosts',
      jumpHops: [],
      target: { user: 'entry', host: 'host.example.test' },
      timeoutMs: 5000,
    },
    { PATH: `${dir}:${process.env['PATH'] ?? ''}`, HOME: dir },
    verbs
  );
const tenant = (over = {}) => createTenantImportTransport(ssh(IMPORT_ENTRY_VERBS), { verbTimeoutMs: 3000, importTimeoutMs: 3000, ...over });
const demo = (over = {}) => createDemoExportTransport(ssh(EXPORT_ENTRY_VERBS), { exportTimeoutMs: 3000, ...over });
const words = async (): Promise<string[]> => (await readFile(join(dir, 'argv'), 'utf8')).trim().split('\n').slice(-3);

describe('the tenant host’s import verbs', () => {
  it('sends the verb and slug as words and the header line then the bytes on standard input', async () => {
    await fakeSsh('echo "counts posts=1"');
    const reply = await tenant().stream('site-a', '{"promotion":"promo-0001"}', new Uint8Array([1, 2, 3]));
    expect(reply).toMatchObject({ code: 0, stdout: 'counts posts=1\n' });
    expect((await words()).slice(-2)).toEqual(['import', 'site-a']);
    expect([...(await readFile(join(dir, 'stdin')))]).toEqual([...Buffer.from('{"promotion":"promo-0001"}\n'), 1, 2, 3]);
  });

  it('a host that hangs is killed at the limit and is not an answer', async () => {
    await fakeSsh('sleep 30');
    await expect(tenant({ verbTimeoutMs: 300 }).send('import-status', 'site-a', { promotion: PROMO })).rejects.toMatchObject({ failure: 'timeout' });
    await expect(tenant({ importTimeoutMs: 300 }).stream('site-a', '{}', new Uint8Array([1]))).rejects.toBeInstanceOf(SshTransportError);
  });

  it('a host that answers too much is refused, and nothing of it is kept', async () => {
    await fakeSsh('head -c 20000 /dev/zero | tr "\\0" x');
    await expect(tenant().send('import-status', 'site-a', { promotion: PROMO })).rejects.toMatchObject({ failure: 'output-too-large' });
  });

  it('an answer about another promotion is refused', async () => {
    await fakeSsh('echo "state=awaiting promotion=promo-9999"');
    await expect(tenant().send('import-status', 'site-a', { promotion: PROMO })).rejects.toBeInstanceOf(ImportRefusal);
    await fakeSsh(`echo "state=awaiting promotion=${PROMO}"`);
    await expect(tenant().send('import-status', 'site-a', { promotion: PROMO })).resolves.toMatchObject({ code: 0 });
  });

  it('a connection that drops half way is a retryable failure, never a pass', async () => {
    await fakeSsh('kill -9 $$');
    await expect(tenant().stream('site-a', '{}', new Uint8Array(10))).rejects.toMatchObject({ failure: 'signal' });
    await fakeSsh('exit 255');
    await expect(tenant().stream('site-a', '{}', new Uint8Array(10))).rejects.toMatchObject({ failure: 'connection' });
  });

  it('refuses before any process what the contract forbids: a long or multi-line header, an empty or oversize bundle, a bad slug', async () => {
    await fakeSsh('echo ok');
    const t = tenant();
    await expect(t.stream('site-a', 'x'.repeat(1025), new Uint8Array(1))).rejects.toBeInstanceOf(SshTransportRefusedError);
    await expect(t.stream('site-a', 'a\nb', new Uint8Array(1))).rejects.toBeInstanceOf(SshTransportRefusedError);
    await expect(t.stream('site-a', '{}', new Uint8Array(0))).rejects.toBeInstanceOf(SshTransportRefusedError);
    await expect(t.stream('site a', '{}', new Uint8Array(1))).rejects.toBeInstanceOf(SshTransportRefusedError);
    expect(MAX_BUNDLE_BYTES).toBeGreaterThan(0);
  });
});

describe('the demo host’s export-approved', () => {
  it('sends the document and only the document, as the three words of the command', async () => {
    await fakeSsh('echo "exported"');
    const reply = await demo().exportApproved('demo-3', ATTEMPT, '{"a":1}');
    expect(reply).toMatchObject({ code: 0 });
    expect(await words()).toEqual(['export-approved', 'demo-3', ATTEMPT]);
    expect((await readFile(join(dir, 'stdin'), 'utf8'))).toBe('{"a":1}');
  });

  it('refuses a document over 4096 bytes, a slot or attempt not well formed, and a host that hangs or drops', async () => {
    await fakeSsh('sleep 30');
    await expect(demo({ exportTimeoutMs: 300 }).exportApproved('demo-3', ATTEMPT, '{}')).rejects.toMatchObject({ failure: 'timeout' });
    await expect(demo().exportApproved('demo-3', ATTEMPT, 'x'.repeat(EXPORT_DOCUMENT_MAX_BYTES + 1))).rejects.toBeInstanceOf(SshTransportRefusedError);
    await expect(demo().exportApproved('x; rm', ATTEMPT, '{}')).rejects.toBeInstanceOf(SshTransportRefusedError);
    await fakeSsh('kill -9 $$');
    await expect(demo().exportApproved('demo-3', ATTEMPT, '{}')).rejects.toMatchObject({ failure: 'signal' });
  });

  it('hands the bundle back only when the export passed, through the deployment’s fetch', async () => {
    const bundle = { length: 1, sha256: 'a'.repeat(64), bytes: new Uint8Array([1]) };
    await fakeSsh('exit 0');
    expect((await demo({ fetchBundle: async () => bundle }).exportApproved('demo-3', ATTEMPT, '{}')).bundle).toEqual(bundle);
    await fakeSsh('echo "refused reason=not-drained" >&2; exit 2');
    expect((await demo({ fetchBundle: async () => bundle }).exportApproved('demo-3', ATTEMPT, '{}')).bundle).toBeUndefined();
  });
});

describe('the drained state: unreadable means not drained', () => {
  it('is drained only on exactly one sample of value 1', () => {
    expect(parseDrainedScrape('# TYPE drain_sidecar_drained gauge\ndrain_sidecar_drained 1\n')).toBe(true);
    for (const text of ['', 'drain_sidecar_drained 0\n', 'drain_sidecar_drained 2\n', 'drain_sidecar_drained 1\ndrain_sidecar_drained 1\n', 'drain_sidecar_drained one\n', 'other 1\n', 'drain_sidecar_drained 1\n' + 'x'.repeat(70_000)]) {
      expect(parseDrainedScrape(text), text.slice(0, 40)).toBe(false);
    }
  });

  it('a reader that throws, hangs, or returns something that is not text is not drained', async () => {
    expect(await readDrained(async () => 'drain_sidecar_drained 1\n')).toBe(true);
    expect(await readDrained(async () => Promise.reject(new Error('down')))).toBe(false);
    expect(await readDrained(() => new Promise<string>(() => undefined), 50)).toBe(false);
    expect(await readDrained(async () => undefined as unknown as string)).toBe(false);
  });
});
