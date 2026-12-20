import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXPORT_DOCUMENT_MAX_BYTES,
  createBundlePipe,
  createDemoExportTransport,
  createTenantImportTransport,
  parseFiguresLine,
  parseDrainedScrape,
  readDrained,
} from '../../src/promotionTransports.js';
import {
  EXPORT_ENTRY_VERBS,
  IMPORT_ENTRY_VERBS,
  SshEntryTransport,
  SshTransportRefusedError,
} from '../../src/sshEntryTransport.js';

const PROMO = 'promo-0001';
const ATTEMPT = '00000000-0000-4000-8000-000000000001';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pc-ptx-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** A fake `ssh` program: records its words and standard input, then runs `body`. `name` is the file it lives in. */
async function fake(name: string, body: string, recordStdin = true): Promise<string> {
  const file = join(dir, name);
  const lines = [
    '#!/bin/sh',
    `D=${dir}`,
    `printf "%s\\n" "$@" > "$D/${name}.argv"`,
    recordStdin ? `cat > "$D/${name}.stdin"` : '',
    body,
    '',
  ];
  await writeFile(file, lines.join('\n'));
  await chmod(file, 0o755);
  return file;
}
const ssh = (program: string, verbs: readonly string[]): SshEntryTransport =>
  new SshEntryTransport(
    {
      keyFile: '/etc/controller/entry_key',
      knownHostsFile: '/etc/controller/known_hosts',
      jumpHops: [],
      target: { user: 'entry', host: 'host.example.test' },
      sshProgram: program,
      timeoutMs: 5000,
    },
    { PATH: process.env['PATH'] ?? '', HOME: dir },
    verbs
  );
const tenantVerbs = ['status', ...IMPORT_ENTRY_VERBS];
const words = async (name: string): Promise<string[]> =>
  (await readFile(join(dir, `${name}.argv`), 'utf8')).trim().split('\n').slice(-3);

describe('the tenant host’s small verbs', () => {
  it('a host that hangs is killed at the limit and is not an answer', async () => {
    const p = await fake('t', 'sleep 30');
    await expect(
      createTenantImportTransport(ssh(p, tenantVerbs), { verbTimeoutMs: 300 }).send(
        'import-status',
        'site-a'
      )
    ).rejects.toMatchObject({ failure: 'timeout' });
  });

  it('a host that answers too much is refused', async () => {
    const p = await fake('t', 'head -c 20000 /dev/zero | tr "\\0" x');
    await expect(
      createTenantImportTransport(ssh(p, tenantVerbs), { verbTimeoutMs: 3000 }).send(
        'import-status',
        'site-a'
      )
    ).rejects.toMatchObject({ failure: 'output-too-large' });
  });

  it('import-status sends no document on standard input', async () => {
    const p = await fake('t', `echo "state=awaiting promotion=${PROMO}"`);
    await expect(
      createTenantImportTransport(ssh(p, tenantVerbs), { verbTimeoutMs: 3000 }).send(
        'import-status',
        'site-a'
      )
    ).resolves.toMatchObject({ code: 0 });
    expect((await readFile(join(dir, 't.stdin'), 'utf8')).length).toBe(0);
  });

  it('a connection that drops is a retryable failure', async () => {
    const p = await fake('t', 'exit 255');
    await expect(
      createTenantImportTransport(ssh(p, tenantVerbs), { verbTimeoutMs: 3000 }).send(
        'import-key',
        'site-a',
        { promotion: PROMO }
      )
    ).rejects.toMatchObject({ failure: 'connection' });
  });
});

/** Golden: the command shapes shared-infra#1675 (65834959) accepts, as its own patterns write them. */
const SLOT_PATTERN = 'demo-[0-9]{1,2}';
const ID_PATTERN = '[A-Za-z0-9][A-Za-z0-9-]{7,63}';
const SEND_GOLDEN = new RegExp(`^send-bundle ${SLOT_PATTERN} ${ID_PATTERN} ${ID_PATTERN}$`);
const DISCARD_GOLDEN = new RegExp(`^discard-bundle ${SLOT_PATTERN} ${ID_PATTERN} ${ID_PATTERN}$`);

describe('the tenant host’s import-reset', () => {
  /** Golden: the call and its one answer, as posted for ghost-platform#1528 and shared-infra#1661. */
  it('sends `import-reset <slug>` with the promotion, the new approval and its time on standard input, and reads the one answer', async () => {
    const p = await fake('t', `echo "import-reset promotion=${PROMO} state=awaiting"`);
    const reply = await createTenantImportTransport(ssh(p, tenantVerbs), {
      verbTimeoutMs: 3000,
    }).send('import-reset', 'site-a', {
      promotion: PROMO,
      approval_id: 'approval-2',
      approved_at: '2026-12-20T10:00:00.000Z',
    });
    expect(reply.stdout).toBe(`import-reset promotion=${PROMO} state=awaiting\n`);
    expect((await readFile(join(dir, 't.argv'), 'utf8')).trim().split('\n').slice(-2)).toEqual([
      'import-reset',
      'site-a',
    ]);
    expect(JSON.parse(await readFile(join(dir, 't.stdin'), 'utf8'))).toEqual({
      promotion: PROMO,
      approval_id: 'approval-2',
      approved_at: '2026-12-20T10:00:00.000Z',
    });
  });

  /** Golden: nothing imported is a clean answer, not a refusal (every new attempt asks, whatever the controller's records say). */
  it('reads "nothing to reset" as a reply, and refuses nothing else', async () => {
    const p = await fake('t', `echo "import-reset promotion=${PROMO} state=none"`);
    const reply = await createTenantImportTransport(ssh(p, tenantVerbs), {
      verbTimeoutMs: 3000,
    }).send('import-reset', 'site-a', {
      promotion: PROMO,
      approval_id: 'approval-2',
      approved_at: '2026-12-20T10:00:00.000Z',
    });
    expect(reply.stdout).toBe(`import-reset promotion=${PROMO} state=none\n`);
  });
});

describe('the tenant host’s import-publishing (golden, shared-infra#1661)', () => {
  it('sends `import-publishing <slug>` with the promotion and the approval on standard input', async () => {
    const p = await fake('t', `echo "import-publishing promotion=${PROMO} state=publishing"`);
    const reply = await createTenantImportTransport(ssh(p, tenantVerbs), {
      verbTimeoutMs: 3000,
    }).send('import-publishing', 'site-a', {
      promotion: PROMO,
      approval_id: 'approval-2',
    });
    expect(reply.stdout).toBe(`import-publishing promotion=${PROMO} state=publishing\n`);
    expect((await readFile(join(dir, 't.argv'), 'utf8')).trim().split('\n').slice(-2)).toEqual([
      'import-publishing',
      'site-a',
    ]);
  });
});

describe('the demo host’s discard-bundle', () => {
  it('sends exactly the words the host accepts, with nothing on standard input, and refuses a bad answer', async () => {
    const ok = await fake('d', 'echo discarded');
    await createDemoExportTransport(ssh(ok, EXPORT_ENTRY_VERBS)).discardBundle?.(
      'demo-3',
      PROMO,
      ATTEMPT
    );
    const sent = (await readFile(join(dir, 'd.argv'), 'utf8'))
      .trim()
      .split('\n')
      .slice(-4)
      .join(' ');
    expect(sent).toMatch(DISCARD_GOLDEN);
    expect(await readFile(join(dir, 'd.stdin'), 'utf8')).toBe('');
    const no = await fake('d2', 'echo "export_entry: refused reason=wrong-promotion" >&2; exit 2');
    await expect(
      createDemoExportTransport(ssh(no, EXPORT_ENTRY_VERBS)).discardBundle?.(
        'demo-3',
        PROMO,
        ATTEMPT
      )
    ).rejects.toBeInstanceOf(SshTransportRefusedError);
  });
});

describe('the demo host’s export-approved', () => {
  const demo = (p: string, ms = 3000) =>
    createDemoExportTransport(ssh(p, EXPORT_ENTRY_VERBS), { exportTimeoutMs: ms });

  it('sends the document and only the document, as the three words of the command, and reads the bundle’s size and digest from the answer', async () => {
    const p = await fake(
      'd',
      `echo "export-finished slot=demo-3 attempt=${ATTEMPT} bundle_size=1048576 bundle_sha256=${'a'.repeat(64)}"`
    );
    const reply = await demo(p).exportApproved('demo-3', ATTEMPT, '{"a":1}');
    expect(reply).toMatchObject({ code: 0, bundle: { length: 1048576, sha256: 'a'.repeat(64) } });
    expect(await words('d')).toEqual(['export-approved', 'demo-3', ATTEMPT]);
    expect(await readFile(join(dir, 'd.stdin'), 'utf8')).toBe('{"a":1}');
  });

  it('names no bundle when the export did not pass or says nothing clear', async () => {
    // Golden, from shared-infra#1675 (566ff46b): the one answer line, strictly.
    const sha = 'a'.repeat(64);
    const line = (over = '') =>
      `export-finished slot=demo-3 attempt=${ATTEMPT} bundle_size=1048576 bundle_sha256=${sha}${over}\n`;
    expect(parseFiguresLine(line(), 'export-finished', 'demo-3', ATTEMPT)).toEqual({
      length: 1048576,
      sha256: sha,
    });
    for (const bad of [
      '',
      line(' extra=1'),
      line() + line(),
      line().replace('demo-3', 'demo-4'),
      line().replace(ATTEMPT, 'attempt-9999'),
      line().replace('1048576', '0'),
      line().replace('1048576', 'x'),
      line().replace(sha, 'a'.repeat(63)),
      line().replace(sha, 'A'.repeat(64)),
      line().replace('bundle_size', 'size'),
      line().replace('export-finished', 'exported'),
    ]) {
      expect(parseFiguresLine(bad, 'export-finished', 'demo-3', ATTEMPT), bad).toBeUndefined();
    }
    // send-bundle's account is a different verb and is not an export's answer.
    expect(
      parseFiguresLine(
        line().replace('export-finished', 'send-bundle'),
        'export-finished',
        'demo-3',
        ATTEMPT
      )
    ).toBeUndefined();
    const p = await fake('d', 'echo "refused reason=not-drained" >&2; exit 2');
    expect((await demo(p).exportApproved('demo-3', ATTEMPT, '{}')).bundle).toBeUndefined();
  });

  it('refuses what the contract forbids before any process, and a host that hangs or drops', async () => {
    const p = await fake('d', 'sleep 30');
    await expect(demo(p, 300).exportApproved('demo-3', ATTEMPT, '{}')).rejects.toMatchObject({
      failure: 'timeout',
    });
    await expect(
      demo(p).exportApproved('demo-3', ATTEMPT, 'x'.repeat(EXPORT_DOCUMENT_MAX_BYTES + 1))
    ).rejects.toBeInstanceOf(SshTransportRefusedError);
    await expect(demo(p).exportApproved('x; rm', ATTEMPT, '{}')).rejects.toBeInstanceOf(
      SshTransportRefusedError
    );
    const q = await fake('d2', 'kill -9 $$');
    await expect(demo(q).exportApproved('demo-3', ATTEMPT, '{}')).rejects.toMatchObject({
      failure: 'signal',
    });
  });
});

/**
 * Both servers, fake: the demo's `send-bundle` sends `size` bytes (or stops early on a first try), and the
 * tenant host's `import` reads the header line, counts what follows and only "imports" (writes `imported`)
 * when the count is the length the header named.
 */
async function servers(
  size: number,
  demoBody: string
): Promise<{ demo: SshEntryTransport; tenant: SshEntryTransport }> {
  // The host's own account of the send, on standard error beside the stream (shared-infra#1675).
  const account = `echo "send-bundle slot=demo-3 attempt=${ATTEMPT} bundle_size=${String(size)} bundle_sha256=${'a'.repeat(64)}" >&2`;
  const demoProgram = await fake('demo', `${account}\n${demoBody.replace('SIZE', String(size))}`);
  const tenantProgram = await fake(
    'tenant',
    [
      'LEN=$(echo "$(head -n 1 "$D/tenant.stdin")" | sed "s/.*\\"length\\":\\([0-9]*\\).*/\\1/")',
      'GOT=$(( $(wc -c < "$D/tenant.stdin") - $(head -n 1 "$D/tenant.stdin" | wc -c) ))',
      'echo "$GOT" > "$D/got"',
      'if [ "$GOT" = "$LEN" ]; then echo ok > "$D/imported"; echo "counts posts=1"; else echo "refused: stream-short" >&2; exit 1; fi',
    ].join('\n')
  );
  return { demo: ssh(demoProgram, EXPORT_ENTRY_VERBS), tenant: ssh(tenantProgram, tenantVerbs) };
}
const transfer = (length: number) => ({
  demoSlot: 'demo-3',
  attemptId: ATTEMPT,
  promotionId: PROMO,
  sha256: 'a'.repeat(64),
  tenantSlug: 'site-a',
  header: `{"promotion":"${PROMO}","colour":"a","demo_origin":"https://d.example.test","sha256":"${'a'.repeat(64)}","length":${String(length)}}\n`,
  length,
});

describe('the bundle’s journey, from the demo host straight into the tenant host', () => {
  it('pipes the bundle through, and the header and every byte to the import', async () => {
    const { demo, tenant } = await servers(1000, 'head -c SIZE /dev/zero');
    const reply = await createBundlePipe(demo, tenant).pipe(transfer(1000));
    expect(reply).toMatchObject({ code: 0 });
    expect(existsSync(join(dir, 'imported'))).toBe(true);
    expect((await readFile(join(dir, 'got'), 'utf8')).trim()).toBe('1000');
    // The words are the ones the host's own pattern accepts, and nothing goes to its standard input.
    expect(
      (await readFile(join(dir, 'demo.argv'), 'utf8')).trim().split('\n').slice(-4).join(' ')
    ).toMatch(SEND_GOLDEN);
    expect(await readFile(join(dir, 'demo.stdin'), 'utf8')).toBe('');
  });

  it('a stream that stops half way imports nothing, and the next try starts again from the first byte', async () => {
    // First call: the demo side sends half and dies. Second call: it sends the whole.
    const { demo, tenant } = await servers(
      2000,
      'if [ -e "$D/tried" ]; then head -c SIZE /dev/zero; else touch "$D/tried"; head -c 1000 /dev/zero; exit 1; fi'
    );
    await expect(createBundlePipe(demo, tenant).pipe(transfer(2000))).rejects.toMatchObject({
      failure: 'connection',
    });
    expect(existsSync(join(dir, 'imported'))).toBe(false);
    await expect(createBundlePipe(demo, tenant).pipe(transfer(2000))).resolves.toMatchObject({
      code: 0,
    });
    expect(existsSync(join(dir, 'imported'))).toBe(true);
    // The second try sent every byte again, from the first: the import counted the whole 2000.
    expect((await readFile(join(dir, 'got'), 'utf8')).trim()).toBe('2000');
  });

  it('a stream that ends clean but short, or runs long, is a failure', async () => {
    const short = await servers(2000, 'head -c 1500 /dev/zero');
    await expect(
      createBundlePipe(short.demo, short.tenant).pipe(transfer(2000))
    ).rejects.toMatchObject({ failure: 'connection' });
    const long = await servers(3000, 'head -c SIZE /dev/zero');
    await expect(
      createBundlePipe(long.demo, long.tenant).pipe(transfer(2000))
    ).rejects.toMatchObject({ failure: 'output-too-large' });
  });

  it('a send whose own account differs from the figures recorded before it is a failure', async () => {
    const p = await fake(
      'demo',
      `echo "send-bundle slot=demo-3 attempt=${ATTEMPT} bundle_size=1000 bundle_sha256=${'b'.repeat(64)}" >&2\nhead -c 1000 /dev/zero`
    );
    const t = await servers(1000, 'true');
    await expect(
      createBundlePipe(ssh(p, EXPORT_ENTRY_VERBS), t.tenant).pipe(transfer(1000))
    ).rejects.toMatchObject({ failure: 'connection' });
    const none = await fake('demo2', 'head -c 1000 /dev/zero');
    await expect(
      createBundlePipe(ssh(none, EXPORT_ENTRY_VERBS), t.tenant).pipe(transfer(1000))
    ).rejects.toMatchObject({ failure: 'connection' });
  });

  it('the idle limit stops at the last byte: an import that runs on for longer than it is not cut off', async () => {
    const { demo } = await servers(1000, 'head -c SIZE /dev/zero');
    const slow = await fake('tenant', 'sleep 2.5; echo "counts posts=1"');
    const reply = await createBundlePipe(demo, ssh(slow, tenantVerbs), { idleMs: 1000 }).pipe(
      transfer(1000)
    );
    expect(reply).toMatchObject({ code: 0 });
  });

  it('a stream with no bytes for the idle limit is ended, as is a transfer past its total limit', async () => {
    const stall = await servers(10, 'sleep 30');
    await expect(
      createBundlePipe(stall.demo, stall.tenant, { idleMs: 300 }).pipe(transfer(10))
    ).rejects.toMatchObject({ failure: 'timeout' });
    const slow = await servers(10, 'while true; do printf x; sleep 0.1; done');
    await expect(
      createBundlePipe(slow.demo, slow.tenant, { idleMs: 5000, totalMs: 400 }).pipe(
        transfer(10_000)
      )
    ).rejects.toMatchObject({ failure: 'timeout' });
  });

  it('the controller’s memory does not grow with the bundle: 256 MiB goes through and no more than a few chunks are ever held', async () => {
    const size = 256 * 1024 * 1024;
    const demoProgram = await fake(
      'demo',
      `echo "send-bundle slot=demo-3 attempt=${ATTEMPT} bundle_size=${String(size)} bundle_sha256=${'a'.repeat(64)}" >&2\nhead -c ${String(size)} /dev/zero`
    );
    // The tenant host here only counts and discards, so the test measures the controller alone.
    const tenantProgram = await fake('tenant', 'echo "counts posts=1"', false);
    const demo = ssh(demoProgram, EXPORT_ENTRY_VERBS);
    const tenant = ssh(tenantProgram, tenantVerbs);
    let peak = 0;
    const base = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
    const timer = setInterval(() => {
      const m = process.memoryUsage();
      peak = Math.max(peak, m.arrayBuffers + m.heapUsed - base);
    }, 20);
    try {
      // The fake tenant answers without reading, so it closes early: the point is only that bytes already read are not kept.
      await createBundlePipe(demo, tenant, { idleMs: 20_000 })
        .pipe(transfer(size))
        .catch(() => undefined);
    } finally {
      clearInterval(timer);
    }
    expect(peak).toBeLessThan(64 * 1024 * 1024);
  }, 60_000);
});

describe('the drained state: unreadable means not drained', () => {
  it('is drained only on exactly one sample of value 1', () => {
    expect(
      parseDrainedScrape('# TYPE drain_sidecar_drained gauge\ndrain_sidecar_drained 1\n')
    ).toBe(true);
    for (const text of [
      '',
      'drain_sidecar_drained 0\n',
      'drain_sidecar_drained 2\n',
      'drain_sidecar_drained 1\ndrain_sidecar_drained 1\n',
      'drain_sidecar_drained one\n',
      'other 1\n',
      'drain_sidecar_drained 1\n' + 'x'.repeat(70_000),
    ]) {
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
