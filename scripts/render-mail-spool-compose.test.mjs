// Runs scripts/render-mail-spool-compose.mjs against the built render-core
// (`pnpm run build` in render-core first). The non-Sweego renders must be the
// committed demo1 golden byte for byte; a Sweego host must carry exactly one
// extra line, SHIM_DRAIN_OUTCOMES: 'true', straight after SHIM_DRAIN_HOST.
// Run: node --test scripts/render-mail-spool-compose.test.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { renderMailSpoolStack } from '../render-core/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'render-mail-spool-compose.mjs');
const golden = readFileSync(
  join(here, '..', 'render-core', 'test', 'golden', 'mail-spool-compose.demo1.yml'),
  'utf-8'
);
const image = /^ {4}image: '([^']+)'$/m.exec(golden)[1];
const UIDS = ['30001', '30002', '30003', '30004', '30005', '30006', '30007'];
const DRAIN_HOST_LINE = "      SHIM_DRAIN_HOST: '10.231.200.2'";
const OUTCOMES_LINE = "      SHIM_DRAIN_OUTCOMES: 'true'";

const work = mkdtempSync(join(tmpdir(), 'render-spool-compose-'));
after(() => rmSync(work, { recursive: true, force: true }));

function mailsFile(name, specs) {
  const path = join(work, name);
  writeFileSync(path, JSON.stringify(specs));
  return path;
}

function render(extra) {
  return execFileSync(process.execPath, [script, ...extra, image, '8095', ...UIDS], {
    encoding: 'utf-8',
  });
}

function run(extra) {
  return spawnSync(process.execPath, [script, ...extra, image, '8095', ...UIDS], {
    encoding: 'utf-8',
  });
}

const SWEEGO = mailsFile('sweego.json', [
  {},
  { route: { primary: 'sweego', sweegoAllowance: 100 } },
]);
const MX1 = mailsFile('mx1.json', [{}, { route: { primary: 'mx1' } }]);

describe('a host with a Sweego route', () => {
  it('renders SHIM_DRAIN_OUTCOMES: the exact string, once, after SHIM_DRAIN_HOST', () => {
    const rendered = render(['--mails', SWEEGO]);
    assert.equal(rendered.split('\n').filter((line) => line === OUTCOMES_LINE).length, 1);
    assert.match(rendered, /SHIM_DRAIN_OUTCOMES: 'true'/);
    assert.doesNotMatch(rendered, /SHIM_DRAIN_OUTCOMES: true\b/);
  });

  it('differs from the golden by exactly that one line', () => {
    const expected = golden
      .split('\n')
      .flatMap((line) => (line === DRAIN_HOST_LINE ? [line, OUTCOMES_LINE] : [line]))
      .join('\n');
    assert.equal(render(['--mails', SWEEGO]), expected);
  });
});

describe('a host with no Sweego route', () => {
  it('renders the committed golden byte for byte with mx1 mail specs', () => {
    assert.equal(render(['--mails', MX1]), golden);
  });

  it('renders the committed golden byte for byte with no --mails at all', () => {
    assert.equal(render([]), golden);
  });
});

describe('--mails is refused when it cannot be trusted', () => {
  it('refuses a route whose primary is not a known route', () => {
    const bad = mailsFile('bad-route.json', [{ route: { primary: 'Sweego' } }]);
    const result = run(['--mails', bad]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /route\.primary must be one of mx1, sweego/);
    assert.equal(result.stdout, '');
  });

  it('refuses a file that is not an array of objects', () => {
    const bad = mailsFile('not-array.json', { route: { primary: 'sweego' } });
    const result = run(['--mails', bad]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /JSON array/);
  });
});

const CUSTOMER_UIDS = Array.from({ length: 64 }, (_, i) => String(30000 + i));
// The renderer's own output. render-core/test/spool.customer.test.ts holds that to the
// committed file byte for byte, so this job does not read the file.
const customerRender = renderMailSpoolStack({
  image,
  drainPort: 8095,
  uids: CUSTOMER_UIDS.map(Number),
  form: 'customer',
});

function runCustomer(uids, extra = ['--form', 'customer']) {
  return spawnSync(process.execPath, [script, ...extra, image, '8095', ...uids], {
    encoding: 'utf-8',
  });
}

describe('--form customer', () => {
  it('prints the customers\' form byte for byte as rendered, for all 64 slot numbers', () => {
    const result = runCustomer(CUSTOMER_UIDS);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, customerRender);
    assert.match(result.stdout, /^name: '?mail-spool-for-all-tenant-sites'?$/m);
  });

  it('refuses a slot number outside 30000 to 30063, and prints nothing', () => {
    const uids = [...CUSTOMER_UIDS.slice(0, 63), '30064'];
    const result = runCustomer(uids);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /from 30000 to 30063/);
    assert.equal(result.stdout, '');
  });

  it('refuses a form it does not know', () => {
    const result = runCustomer(CUSTOMER_UIDS, ['--form', 'appt']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--form must be one of demo, customer/);
  });
});
