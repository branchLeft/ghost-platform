// Guards scripts/digest-line-scope.js and the workflow that runs it. Each case
// is a change that a quiet edit to the check could let through while the
// workflow still ran green.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluate, main } from '../../scripts/digest-line-scope.js';

const SCRIPT = fileURLToPath(new URL('../../scripts/digest-line-scope.js', import.meta.url));
const WORKFLOW = fileURLToPath(
  new URL('../../.github/workflows/digest-line-scope.yml', import.meta.url)
);

const MACHINE = 'digest-bump-bot[bot]';
const OLD_DIGEST = 'a'.repeat(64);
const NEW_DIGEST = 'b'.repeat(64);
const FROM_OLD = `ARG GHOST_BASE=ghost:6.55.0-alpine@sha256:${OLD_DIGEST}`;
const FROM_NEW = `ARG GHOST_BASE=ghost:6.56.0-alpine@sha256:${NEW_DIGEST}`;

const NAME_OK = 'M\tDockerfile\nM\twidgets/pins.json\n';

// A pins file shaped like widgets/pins.json on main: the Ghost version, the
// source image, the defaults source, the pin date and the pinned bundles.
function pinsOf({ version, digest, bundleKey = 'portal' }) {
  return (
    JSON.stringify(
      {
        $comment: 'fixture',
        ghostVersion: version,
        sourceGhostImage: `ghost:${version}-alpine@sha256:${digest}`,
        sourceDefaultsJson: `TryGhost/Ghost @ v${version}, ghost/core/shared/config/defaults.json`,
        servedFrom: 'widgets/origin (Caddy file_server)',
        pinnedAt: '2026-11-20',
        bundles: [
          {
            configKey: bundleKey,
            field: 'url',
            envVar: `${bundleKey}__url`,
            servedPath: '/bl-assets/portal.min.js',
            vendoredFile: 'dist/portal.min.js',
            mime: 'application/javascript',
            sourceUrl: 'https://cdn.jsdelivr.net/ghost/portal@~2.72/umd/portal.min.js',
            resolvedFrom: 'portal@~2.72',
            resolvedVersion: '2.72.36',
            sha384: 'sha384-Fjwnzb5fL7hcN6Gfo3Dwf0bn0si8fEX9uNWeNLAQ19pheEArLxWZZcm99qx27UER',
            bytes: 2584555,
          },
        ],
      },
      null,
      2
    ) + '\n'
  );
}
const PINS_OLD = pinsOf({ version: '6.55.0', digest: OLD_DIGEST });
const PINS_NEW = pinsOf({ version: '6.56.0', digest: NEW_DIGEST });

function patchOf(removed, added, { hunks = 1 } = {}) {
  const one = `diff --git a/Dockerfile b/Dockerfile
index 1111111..2222222 100644
--- a/Dockerfile
+++ b/Dockerfile
`;
  const hunk = `@@ -13 +13 @@
-${removed}
+${added}
`;
  return one + hunk.repeat(hunks);
}

function run(overrides = {}) {
  return evaluate({
    author: MACHINE,
    machineLogin: MACHINE,
    nameStatus: NAME_OK,
    patch: patchOf(FROM_OLD, FROM_NEW),
    pinsBefore: PINS_OLD,
    pinsAfter: PINS_NEW,
    ...overrides,
  });
}

test('an author who is not the machine identity is never refused', () => {
  const r = run({ author: 'someone-else', nameStatus: 'M\tREADME.md\n', patch: '' });
  assert.equal(r.applies, false);
  assert.equal(r.ok, true);
  assert.match(r.reason, /compared identity digest-bump-bot\[bot\]; author someone-else/);
});

test('no configured machine identity is a no-op that says so', () => {
  const r = run({ machineLogin: '', nameStatus: 'M\tREADME.md\n', patch: '' });
  assert.equal(r.applies, false);
  assert.equal(r.ok, true);
  assert.match(r.reason, /no machine identity configured: this check is a no-op/);
});

test('the identity must be in the <slug>[bot] form; the CLI form is refused for every PR', () => {
  for (const bad of ['app/digest-bump-bot', 'digest-bump-bot', 'digest-bump-bot[bot]x']) {
    const r = run({ machineLogin: bad });
    assert.equal(r.applies, true, bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.problems[0], /must hold exactly <slug>\[bot\]/);
  }
});

test('an empty author fails closed when an identity is configured', () => {
  for (const author of ['', '   ', undefined]) {
    const r = run({ author });
    assert.equal(r.applies, true);
    assert.equal(r.ok, false);
    assert.match(r.problems[0], /could not be read; refusing/);
  }
});

test('the machine identity may bump only the FROM tag and digest', () => {
  const r = run();
  assert.equal(r.applies, true);
  assert.equal(r.ok, true, r.problems.join('; '));
  assert.equal(r.identity, MACHINE);
});

test('the author match is case-insensitive', () => {
  const r = run({ author: MACHINE.toUpperCase() });
  assert.equal(r.applies, true);
  assert.equal(r.ok, true);
});

test('a change to any other file is refused', () => {
  const r = run({ nameStatus: 'M\tDockerfile\nM\tapp.js\n' });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /exactly one modified Dockerfile/);
});

test('an added, deleted or renamed Dockerfile is refused', () => {
  for (const status of ['A\tDockerfile', 'D\tDockerfile', 'R100\tDockerfile']) {
    const r = run({ nameStatus: `${status}\n` });
    assert.equal(r.ok, false, status);
  }
});

test('a mode change to the Dockerfile is refused', () => {
  const patch = patchOf(FROM_OLD, FROM_NEW).replace(
    'index 1111111',
    'old mode 100644\nnew mode 100755\nindex 1111111'
  );
  const r = run({ patch });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /header changed/);
});

test('a second hunk is refused', () => {
  const r = run({ patch: patchOf(FROM_OLD, FROM_NEW, { hunks: 2 }) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /exactly one hunk/);
});

test('the machine identity may bump the ARG GHOST_BASE line the Dockerfile names its base on', () => {
  const arg = (d, t) => `ARG GHOST_BASE=ghost:${t}-alpine@sha256:${d}`;
  const r = run({ patch: patchOf(arg(OLD_DIGEST, '6.55.0'), arg(NEW_DIGEST, '6.56.0')) });
  assert.equal(r.ok, true, r.problems.join('; '));
});

test('only the ARG GHOST_BASE line may be swapped, never a FROM, on either side', () => {
  const argOld = `ARG GHOST_BASE=ghost:6.55.0-alpine@sha256:${OLD_DIGEST}`;
  const argNew = `ARG GHOST_BASE=ghost:6.56.0-alpine@sha256:${NEW_DIGEST}`;
  const fromOld = `FROM ghost:6.55.0-alpine@sha256:${OLD_DIGEST}`;
  const fromNew = `FROM ghost:6.56.0-alpine@sha256:${NEW_DIGEST}`;
  const refused = [
    [argOld, fromNew],
    [fromOld, argNew],
    [fromOld, fromNew],
    [argOld, `ARG OTHER=ghost:6.56.0-alpine@sha256:${NEW_DIGEST}`],
  ];
  for (const [before, after] of refused) {
    const r = run({ patch: patchOf(before, after) });
    assert.equal(r.ok, false, `${before} -> ${after} must be refused`);
  }
  assert.equal(run({ patch: patchOf(argOld, argNew) }).ok, true);
});

test('a change to a line other than FROM is refused', () => {
  const r = run({
    patch: patchOf('RUN apt-get update', 'RUN apt-get update && true'),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /ARG GHOST_BASE image:tag@sha256:digest/);
});

test('an image name change is refused even with a valid digest', () => {
  const r = run({
    patch: patchOf(FROM_OLD, `ARG GHOST_BASE=evil:6.56.0-alpine@sha256:${NEW_DIGEST}`),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /image name changed/);
});

test('a FROM line that gains a stage alias is refused', () => {
  const r = run({ patch: patchOf(FROM_OLD, `${FROM_NEW} AS runtime`) });
  assert.equal(r.ok, false);
});

test('a FROM line that drops its digest is refused', () => {
  const r = run({ patch: patchOf(FROM_OLD, 'FROM ghost:6.56.0-alpine') });
  assert.equal(r.ok, false);
});

test('a hunk that adds a line alongside the FROM change is refused', () => {
  const patch = `diff --git a/Dockerfile b/Dockerfile
index 1111111..2222222 100644
--- a/Dockerfile
+++ b/Dockerfile
@@ -13 +13,2 @@
-${FROM_OLD}
+${FROM_NEW}
+RUN echo injected
`;
  const r = run({ patch });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /exactly one line with exactly one line/);
});

test('a PR that changes nothing in the Dockerfile is refused', () => {
  const r = run({ nameStatus: '', patch: '' });
  assert.equal(r.ok, false);
});

test('the machine identity may bump the Dockerfile with a consistent pins file', () => {
  const r = run();
  assert.equal(r.ok, true, r.problems.join('; '));
});

test('a bump whose pins file names another Ghost version is refused', () => {
  const r = run({ pinsAfter: pinsOf({ version: '6.57.0', digest: NEW_DIGEST }) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /ghostVersion/);
});

test('a bump whose pins file names another source image digest is refused', () => {
  const r = run({ pinsAfter: pinsOf({ version: '6.56.0', digest: 'c'.repeat(64) }) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /sourceGhostImage/);
});

test('a pins file that changes a field outside the version, image and assets is refused', () => {
  const after = JSON.parse(PINS_NEW);
  after.servedFrom = 'somewhere else';
  const r = run({ pinsAfter: JSON.stringify(after, null, 2) + '\n' });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /servedFrom/);
});

test('a pins file that changes the bundle identity, not only its pinned bytes, is refused', () => {
  const r = run({
    pinsAfter: pinsOf({ version: '6.56.0', digest: NEW_DIGEST, bundleKey: 'evil' }),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /bundles/);
});

test('a pins file that gains or drops a top-level key is refused', () => {
  const after = JSON.parse(PINS_NEW);
  after.extra = 1;
  const r = run({ pinsAfter: JSON.stringify(after) });
  assert.equal(r.ok, false);
});

test('a third file beside the Dockerfile and pins file is refused', () => {
  const r = run({ nameStatus: `${NAME_OK}M\tapp.js\n` });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /exactly one modified Dockerfile/);
});

test('a Dockerfile-only bump without its pins file is refused', () => {
  const r = run({ nameStatus: 'M\tDockerfile\n' });
  assert.equal(r.ok, false);
});

test('a pins file changed by an author who is not the machine identity is refused', () => {
  const r = run({
    author: 'someone-else',
    nameStatus: 'M\twidgets/pins.json\n',
    patch: '',
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /widgets\/pins\.json may change only by/);
});

test('a non-machine author who does not touch the pins file still passes', () => {
  const r = run({ author: 'someone-else', nameStatus: 'M\tREADME.md\n', patch: '' });
  assert.equal(r.applies, false);
  assert.equal(r.ok, true);
});

// Integration: a scratch repository plays the pull request. The script is run
// from this (base) copy against the scratch repository, the way the workflow
// runs it from the base checkout. A pull request that edits the check itself
// must be refused.
function scratchRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-line-scope-'));
  const git = (...args) =>
    spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const commit = (msg) => {
    git('add', '-A');
    const r = git('commit', '-q', '-m', msg);
    assert.equal(r.status, 0, r.stderr);
    return git('rev-parse', 'HEAD').stdout.trim();
  };
  return { dir, git, write, commit };
}

function checkPr(dir, base, head) {
  const env = { ...process.env, MACHINE_LOGIN: MACHINE };
  delete env.GITHUB_STEP_SUMMARY;
  return spawnSync(
    process.execPath,
    [SCRIPT, '--base', base, '--head', head, '--author', MACHINE],
    { cwd: dir, env, encoding: 'utf8' }
  );
}

function prFixture(editPr) {
  const repo = scratchRepo();
  try {
    repo.write('Dockerfile', `${FROM_OLD}\nRUN true\n`);
    repo.write('widgets/pins.json', PINS_OLD);
    repo.write('scripts/digest-line-scope.js', 'export const check = 1;\n');
    repo.write('.github/workflows/digest-line-scope.yml', 'name: x\n');
    const base = repo.commit('base');
    repo.git('checkout', '-q', '-b', 'pr');
    editPr(repo);
    const head = repo.commit('pr');
    return { ...repo, result: checkPr(repo.dir, base, head) };
  } catch (e) {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    throw e;
  }
}

function cleanup(repo) {
  fs.rmSync(repo.dir, { recursive: true, force: true });
}

test('integration: a clean digest bump passes the base-branch check', () => {
  const r = prFixture((repo) => {
    repo.write('Dockerfile', `${FROM_NEW}\nRUN true\n`);
    repo.write('widgets/pins.json', PINS_NEW);
  });
  try {
    assert.equal(r.result.status, 0, r.result.stdout + r.result.stderr);
    assert.match(r.result.stdout, /PASS: compared identity digest-bump-bot\[bot\]/);
  } finally {
    cleanup(r);
  }
});

test('integration: a PR that edits the check script alongside the bump is refused', () => {
  const r = prFixture((repo) => {
    repo.write('Dockerfile', `${FROM_NEW}\nRUN true\n`);
    repo.write('widgets/pins.json', PINS_NEW);
    repo.write('scripts/digest-line-scope.js', 'process.exit(0);\n');
  });
  try {
    assert.equal(r.result.status, 1, r.result.stdout);
    assert.match(r.result.stdout, /exactly one modified Dockerfile/);
  } finally {
    cleanup(r);
  }
});

test('integration: a PR that edits only the check script is refused', () => {
  const r = prFixture((repo) => repo.write('scripts/digest-line-scope.js', 'process.exit(0);\n'));
  try {
    assert.equal(r.result.status, 1, r.result.stdout);
    assert.match(r.result.stdout, /REFUSED/);
  } finally {
    cleanup(r);
  }
});

test('integration: a PR that edits the workflow file is refused', () => {
  const r = prFixture((repo) => {
    repo.write('Dockerfile', `${FROM_NEW}\nRUN true\n`);
    repo.write('widgets/pins.json', PINS_NEW);
    repo.write('.github/workflows/digest-line-scope.yml', 'name: no-op\n');
  });
  try {
    assert.equal(r.result.status, 1, r.result.stdout);
    assert.match(r.result.stdout, /REFUSED/);
  } finally {
    cleanup(r);
  }
});

test('the unset identity writes a visible summary and a warning annotation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-line-scope-sum-'));
  const summary = path.join(dir, 'summary.md');
  const chunks = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c) => {
    chunks.push(String(c));
    return true;
  };
  let code;
  try {
    code = main(
      ['--base', 'HEAD', '--head', 'HEAD', '--author', MACHINE],
      {
        GITHUB_STEP_SUMMARY: summary,
      },
      process.cwd()
    );
  } finally {
    process.stdout.write = realWrite;
  }
  assert.equal(code, 0);
  const out = chunks.join('');
  assert.match(
    out,
    /::warning title=Digest-only line scope::no machine identity configured: this check is a no-op/
  );
  assert.match(
    fs.readFileSync(summary, 'utf8'),
    /no machine identity configured: this check is a no-op/
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the workflow runs from the base branch, reads the head only as data, and holds no secrets', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  assert.match(text, /^on:\n {2}pull_request_target:/m);
  assert.doesNotMatch(text, /^ {2}pull_request:/m);
  assert.match(text, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(text, /secrets\./);
  // The checkout must be the base commit, never the pull request head or merge.
  const start = text.indexOf('uses: actions/checkout@');
  const block = text.slice(start, text.indexOf('\n      - name:', start));
  const ref = block.match(/^\s+ref:\s*(.+)$/m);
  assert.ok(ref, 'checkout has an explicit ref');
  assert.equal(ref[1].trim(), '${{ github.event.pull_request.base.sha }}');
  assert.doesNotMatch(block, /head/);
  assert.match(
    text,
    /git fetch --no-tags --no-recurse-submodules origin "refs\/pull\/\$\{PR_NUMBER\}\/head"/
  );
  assert.match(text, /test "\$\(git rev-parse FETCH_HEAD\)" = "\$HEAD_SHA"/);
  for (const m of text.matchAll(/uses:\s*(\S+)/g)) {
    assert.match(m[1], /@[0-9a-f]{40}$/, `unpinned action ${m[1]}`);
  }
  assert.doesNotMatch(text, /cache:|upload-artifact|download-artifact/);
});

// Bundle rows are the pinned assets. A bump may move the version only: the row's
// keys, its names and its count stay as main has them, and its sourceUrl keeps
// the host and path, changing only the version segment.
function withBundles(mutate) {
  const o = JSON.parse(PINS_NEW);
  mutate(o.bundles);
  return JSON.stringify(o, null, 2) + '\n';
}

test('a bundle row whose sourceUrl moves to another host is refused', () => {
  const r = run({
    pinsAfter: withBundles((b) => {
      b[0].sourceUrl = b[0].sourceUrl.replace('cdn.jsdelivr.net', 'evil.example');
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /sourceUrl/);
});

test('a bundle row whose sourceUrl moves to another path is refused', () => {
  const r = run({
    pinsAfter: withBundles((b) => {
      b[0].sourceUrl = b[0].sourceUrl.replace('/ghost/portal@', '/ghost/other@');
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /sourceUrl/);
});

test('a bundle row with an injected key is refused', () => {
  const r = run({
    pinsAfter: withBundles((b) => {
      b[0].injected = 'x';
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /keys/);
});

test('a dropped bundle row is refused', () => {
  const r = run({
    pinsAfter: withBundles((b) => {
      b.length = 0;
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /number of rows/);
});

test('an added bundle row is refused', () => {
  const r = run({
    pinsAfter: withBundles((b) => {
      b.push({ ...b[0] });
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /number of rows/);
});

test('a bundle row whose only changes are its version, sha and size passes', () => {
  const r = run({
    pinsAfter: withBundles((b) => {
      b[0].sourceUrl = b[0].sourceUrl.replace('@~2.72', '@~2.73');
      b[0].resolvedFrom = 'portal@~2.73';
      b[0].resolvedVersion = '2.73.0';
      b[0].sha384 = 'sha384-' + 'A'.repeat(64);
      b[0].bytes = 2600000;
    }),
  });
  assert.equal(r.ok, true, r.problems.join('; '));
});

// Vendored bundles: a digest bump may carry the re-vendored bytes of the bundles
// its pins file names, and only bytes the published npm package holds.
const { createHash } = await import('node:crypto');
const sha384 = (b) => `sha384-${createHash('sha384').update(b).digest('base64')}`;
const sha512 = (b) => `sha512-${createHash('sha512').update(b).digest('base64')}`;
const BUNDLE_BYTES = Buffer.from('console.log("portal 2.72.67");\n');
const TARBALL = Buffer.from('fake tarball bytes');
const VENDOR_NAME = 'M\tDockerfile\nM\twidgets/pins.json\nM\twidgets/dist/portal.min.js\n';

function pinsWithBundle(bytes) {
  const pins = JSON.parse(PINS_NEW);
  pins.bundles = [
    {
      configKey: 'portal',
      field: 'url',
      envVar: 'portal__url',
      servedPath: '/bl-assets/portal.min.js',
      vendoredFile: 'dist/portal.min.js',
      mime: 'application/javascript',
      sourceUrl: 'https://cdn.jsdelivr.net/ghost/portal@~2.72/umd/portal.min.js',
      resolvedFrom: 'portal@~2.72',
      resolvedVersion: '2.72.67',
      sha384: sha384(bytes),
      bytes: bytes.length,
    },
  ];
  return JSON.stringify(pins);
}

// A fake npm registry: the packument for the pinned version, and its tarball.
function fakeRegistry({
  tarball = TARBALL,
  entry = BUNDLE_BYTES,
  integrity = sha512(TARBALL),
} = {}) {
  return {
    fetchJson: async () => ({ dist: { integrity, tarball: 'https://example.invalid/p.tgz' } }),
    fetchBuffer: async () => tarball,
    tarEntry: () => entry,
  };
}

test('a bump may change a vendored bundle only when the evaluator accepts the bundle bytes', () => {
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const r = run({
    nameStatus: VENDOR_NAME,
    patch: patchOf(FROM_OLD, FROM_NEW),
    pinsAfter: pins,
    pinsBefore: pins,
  });
  assert.equal(r.ok, true, r.problems.join('; '));
});

test('a bump that changes a vendored bundle is refused when the bundle check reports a problem', () => {
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const r = run({
    nameStatus: VENDOR_NAME,
    patch: patchOf(FROM_OLD, FROM_NEW),
    pinsAfter: pins,
    pinsBefore: pins,
    vendoredProblems: ['widgets/dist/portal.min.js does not match its pinned sha384'],
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /does not match its pinned sha384/);
});

test('a vendored bundle changed by anyone but the machine identity is refused', () => {
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const r = run({
    author: 'a-human',
    nameStatus: 'M\twidgets/dist/portal.min.js\n',
    pinsAfter: pins,
    pinsBefore: pins,
  });
  assert.equal(r.applies, true);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /a vendored bundle may change only by digest-bump-bot/);
});

test('an unpinned file under widgets/dist is still refused', () => {
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const r = run({
    nameStatus: 'M\tDockerfile\nM\twidgets/pins.json\nM\twidgets/dist/evil.min.js\n',
    patch: patchOf(FROM_OLD, FROM_NEW),
    pinsAfter: pins,
    pinsBefore: pins,
  });
  assert.equal(r.ok, false);
});

test('bytes that match the pin but not the published package are refused (sabotage: one changed byte)', async () => {
  const { vendoredProblems } = await import('../../scripts/digest-line-scope.js');
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const changed = Buffer.from(BUNDLE_BYTES);
  changed[0] ^= 0x01;
  // The pin is still the original bytes, so the changed file fails the pin check.
  const pinFail = await vendoredProblems({
    paths: ['widgets/dist/portal.min.js'],
    pinsText: pins,
    readHead: () => changed,
    ...fakeRegistry(),
  });
  assert.equal(pinFail.length, 1);
  assert.match(pinFail[0], /pinned sha384/);
  // Re-pinned to the changed bytes: the registry's bundle no longer matches them.
  const repinned = pinsWithBundle(changed);
  const entryFail = await vendoredProblems({
    paths: ['widgets/dist/portal.min.js'],
    pinsText: repinned,
    readHead: () => changed,
    ...fakeRegistry(),
  });
  assert.equal(entryFail.length, 1);
  assert.match(entryFail[0], /not byte-identical/);
});

test('a registry tarball that does not match its integrity value is refused', async () => {
  const { vendoredProblems } = await import('../../scripts/digest-line-scope.js');
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const problems = await vendoredProblems({
    paths: ['widgets/dist/portal.min.js'],
    pinsText: pins,
    readHead: () => BUNDLE_BYTES,
    ...fakeRegistry({ tarball: Buffer.from('tampered'), integrity: sha512(TARBALL) }),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not match the registry integrity/);
});

test('bytes equal to the published package pass the check', async () => {
  const { vendoredProblems } = await import('../../scripts/digest-line-scope.js');
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const problems = await vendoredProblems({
    paths: ['widgets/dist/portal.min.js'],
    pinsText: pins,
    readHead: () => BUNDLE_BYTES,
    ...fakeRegistry(),
  });
  assert.deepEqual(problems, []);
});

test('the registry is asked for the package with its scope and slash fully encoded', async () => {
  const { vendoredProblems } = await import('../../scripts/digest-line-scope.js');
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const asked = [];
  await vendoredProblems({
    paths: ['widgets/dist/portal.min.js'],
    pinsText: pins,
    readHead: () => BUNDLE_BYTES,
    fetchJson: async (url) => {
      asked.push(url);
      return { dist: { integrity: sha512(TARBALL), tarball: 'https://example.invalid/p.tgz' } };
    },
    fetchBuffer: async () => TARBALL,
    tarEntry: () => BUNDLE_BYTES,
  });
  assert.deepEqual(asked, ['https://registry.npmjs.org/%40tryghost%2Fportal/2.72.67']);
});

test('a bundle whose pinned version is not a plain semantic version is refused before any request', async () => {
  const { vendoredProblems } = await import('../../scripts/digest-line-scope.js');
  const pins = pinsWithBundle(BUNDLE_BYTES).replace(
    '"resolvedVersion":"2.72.67"',
    '"resolvedVersion":"2.72.67/../../x"'
  );
  let asked = 0;
  const problems = await vendoredProblems({
    paths: ['widgets/dist/portal.min.js'],
    pinsText: pins,
    readHead: () => BUNDLE_BYTES,
    fetchJson: async () => {
      asked += 1;
      return {};
    },
    fetchBuffer: async () => TARBALL,
    tarEntry: () => BUNDLE_BYTES,
  });
  assert.equal(asked, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /not a plain semantic version/);
});

test('a bundle added beside a digest bump is refused, even when its name is pinned', () => {
  const pins = pinsWithBundle(BUNDLE_BYTES);
  const r = run({
    nameStatus: 'M\tDockerfile\nM\twidgets/pins.json\nA\twidgets/dist/portal.min.js\n',
    patch: patchOf(FROM_OLD, FROM_NEW),
    pinsAfter: pins,
    pinsBefore: pins,
  });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /may only be modified, not added or removed/);
});
