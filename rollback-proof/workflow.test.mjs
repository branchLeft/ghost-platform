// The workflow is where the proof meets real images, and a mistake there is
// silent: a pair that drifted from the Dockerfile's pin, an expected exit code
// that no longer matches the CLI, or a step that swallows the verdict.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT } from './cli.mjs';
import { execFileSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const workflow = read('.github', 'workflows', 'rollback-proof-ci.yml');
const code = workflow.replace(/^[ \t]*#.*$/gm, '');
const dockerfile = read('Dockerfile');
const mirror = JSON.parse(read('.github', 'image-mirror', 'images.json'));
const GHOST_REF = /ghost:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}/g;

// The cases the proof plan runs: the data file with its pinned fields derived from the Dockerfile,
// and the derived newest pair (from git history) left out, as the cases above name only the fixed ones.
const matrix = JSON.parse(
  execFileSync(
    'python3',
    [
      'scripts/ghost_pins.py',
      'matrix',
      '--dockerfile',
      'Dockerfile',
      '--matrix',
      'rollback-proof/matrix.json',
    ],
    { cwd: ROOT, encoding: 'utf8' }
  )
).cases.filter((c) => !c.case.startsWith('derived-'));

describe('the live matrix', () => {
  it('has the accepted case and the warned case, each with the exit code and outcome the CLI gives', () => {
    assert.deepEqual(
      matrix.map((m) => [m.case, m.expect, m.outcome]),
      [
        ['accepted', String(EXIT.accepted), 'accepted'],
        ['warned', String(EXIT.warned), 'warned'],
        ['warned-6.78-to-6.85', String(EXIT.warned), 'warned'],
        ['accepted-6.85.0-to-6.85.1', String(EXIT.accepted), 'accepted'],
      ]
    );
  });

  it('derives the pinned cases when the plan runs, so a stale file cannot fail the next pin', () => {
    // The bump PR changes only the Dockerfile's FROM line, so the proof plan derives the pinned
    // cases from the Dockerfile itself, from a copy of the file that still names the old pin.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-derive-'));
    const stale = JSON.parse(read('rollback-proof', 'matrix.json'));
    for (const c of stale.cases)
      if (c.case === 'accepted')
        c.old =
          c.new = `ghost:6.85.0-alpine@sha256:${'da2b390ea846189117828a85531ce9720ae25823e179815c1e2dbe6241945ceb'}`;
    const file = path.join(dir, 'matrix.json');
    fs.writeFileSync(file, JSON.stringify(stale));
    const pinned = dockerfile.match(
      /^ARG GHOST_BASE=(ghost:\S+-alpine@sha256:[0-9a-f]{64})$/m
    )?.[1];
    const planned = JSON.parse(
      execFileSync(
        'python3',
        ['scripts/ghost_pins.py', 'matrix', '--dockerfile', 'Dockerfile', '--matrix', file],
        { cwd: ROOT, encoding: 'utf8' }
      )
    ).cases;
    assert.equal(planned.find((m) => m.case === 'accepted')?.old, pinned);
  });

  it('runs the 6.78 to 6.85 pair with the new side on the image the Dockerfile pins', () => {
    const pinned = dockerfile.match(
      /^ARG GHOST_BASE=(ghost:\S+-alpine@sha256:[0-9a-f]{64})$/m
    )?.[1];
    const pair = matrix.find((m) => m.case === 'warned-6.78-to-6.85');
    assert.equal(pair?.old.split('@')[0], 'ghost:6.78.0-alpine');
    assert.equal(pair?.new, pinned, 'the new side is the image the tenants are built from');
  });

  it('runs the accepted case on the image the Dockerfile pins today', () => {
    const pinned = dockerfile.match(
      /^ARG GHOST_BASE=(ghost:\S+-alpine@sha256:[0-9a-f]{64})$/m
    )?.[1];
    assert.ok(pinned, 'the Dockerfile pins a ghost image by digest');
    const accepted = matrix.find((m) => m.case === 'accepted');
    assert.equal(accepted?.old, pinned, `old image is ${pinned}`);
    assert.equal(accepted?.new, pinned, `new image is ${pinned}`);
  });

  it('keeps the warned case on its historic pair, which an old image newer than the rename cannot warn on', () => {
    const version = (ref) =>
      ref
        .match(/^ghost:(\d+)\.(\d+)\./)
        .slice(1)
        .map(Number);
    const warned = matrix.find((m) => m.case === 'warned');
    const [major, minor] = version(warned.old);
    assert.ok(major === 6 && minor < 58, `${warned.old} writes email_batches.provider_id`);
  });

  it('accepts the image on its own data and warns about a real later release', () => {
    const [accepted, warned] = matrix;
    assert.equal(accepted.old, accepted.new);
    assert.notEqual(warned.old, warned.new);
  });

  it('uses digests the image mirror also copies, derived pins included, so every pair is a known pair', () => {
    // The mirror's dry run names every digest it copies: the list's own and the
    // Dockerfile's current and previous pins. The planned matrix adds the newest
    // pair, so that pair's digests must be in that copy set too.
    const mirrored = execFileSync(
      'python3',
      ['scripts/mirror-images.py', '--dry-run', '--dockerfile', 'Dockerfile'],
      { cwd: ROOT, encoding: 'utf8' }
    );
    const planned = JSON.parse(
      execFileSync(
        'python3',
        [
          'scripts/ghost_pins.py',
          'matrix',
          '--dockerfile',
          'Dockerfile',
          '--matrix',
          'rollback-proof/matrix.json',
        ],
        { cwd: ROOT, encoding: 'utf8' }
      )
    ).cases;
    for (const ref of planned.flatMap((m) => [m.old, m.new])) {
      assert.ok(mirrored.includes(ref.split('@')[1]), `${ref} is copied by the mirror`);
    }
  });

  it('checks out full history in the proof job, so the derived pair is read in CI', () => {
    const proof = code.slice(code.indexOf('  proof:'), code.indexOf('  live:'));
    assert.match(proof, /fetch-depth: 0/);
  });

  it('names no Ghost image outside the matrix', () => {
    const inMatrix = new Set(matrix.flatMap((m) => [m.old, m.new]));
    for (const ref of code.match(GHOST_REF) ?? []) assert.ok(inMatrix.has(ref), ref);
  });
});

describe('the job steps', () => {
  it('does not swallow the verdict: the exit code is compared, not discarded', () => {
    assert.match(code, /rc=0\n\s+node rollback-proof\/cli\.mjs run [^\n]*\|\| rc=\$\?/);
    assert.match(code, /test "\$rc" = "\$EXPECT"/);
    assert.doesNotMatch(code, /continue-on-error/);
  });

  it('checks the warning names the renamed column and the restore route', () => {
    assert.match(code, /jq -e [^\n]*"missing-column"[^\n]*"email_batches"[^\n]*"provider_id"/);
    assert.match(code, /jq -e [^\n]*\.outcome == "warned"[^\n]*restore-from-backup/);
  });

  it('checks the outcome the case states, not only the exit code', () => {
    assert.match(code, /OUTCOME: \$\{\{ matrix\.outcome \}\}/);
    assert.match(
      code,
      /jq -e --arg outcome "\$OUTCOME" '\.outcome as \$o \| \(\$outcome \| split\("\|"\)\) \| index\(\$o\) != null'/
    );
  });

  it('the command line puts the warning in the job summary and as a log annotation under Actions', () => {
    const cli = read('rollback-proof', 'cli.mjs');
    assert.match(cli, /process\.env\.GITHUB_ACTIONS === 'true'/);
    assert.match(cli, /process\.env\.GITHUB_STEP_SUMMARY/);
  });

  it('the candidate job fails on any non-zero exit and verifies the record', () => {
    const candidate = code.slice(code.indexOf('  candidate:'));
    assert.match(candidate, /run: node rollback-proof\/cli\.mjs run /);
    assert.match(candidate, /run: node rollback-proof\/cli\.mjs verify /);
    assert.doesNotMatch(candidate, /\|\| (true|rc=)/);
  });

  it("runs the upstream images on the stock profile and the candidate on the caller's", () => {
    assert.match(code, /cli\.mjs run --profile stock --old "\$OLD_IMAGE"/);
    assert.match(code, /PROFILE: \$\{\{ inputs\.profile \}\}/);
    assert.match(code, /cli\.mjs run --profile "\$PROFILE"/);
    assert.match(code, /profile:\n\s+description:[^\n]*\n\s+required: false\n\s+default: platform/);
  });

  it('takes both images from the caller, by input', () => {
    assert.match(code, /workflow_call:\n\s+inputs:\n\s+old-image:[\s\S]*?new-image:/);
    assert.match(code, /OLD_IMAGE: \$\{\{ inputs\.old-image \}\}/);
    assert.match(code, /NEW_IMAGE: \$\{\{ inputs\.new-image \}\}/);
  });

  it('reads its cases from the data file, and names no Ghost image of its own', () => {
    assert.match(
      code,
      /python3 scripts\/ghost_pins\.py matrix --dockerfile Dockerfile --matrix rollback-proof\/matrix\.json \| jq -c '\{include: \.cases\}'/
    );
    assert.match(code, /matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.matrix\) \}\}/);
    assert.doesNotMatch(code, /ghost:\S*@sha256/);
    assert.doesNotMatch(code, /\b[0-9a-f]{64}\b/);
  });

  it('reads exactly one mysql pin from db/image-pins.md, and it exists', () => {
    const pins = new Set(read('db', 'image-pins.md').match(/mysql:8\.0@sha256:[0-9a-f]{64}/g));
    assert.equal(pins.size, 1);
    assert.match(code, /grep -oE 'mysql:8\\\.0@sha256:\[0-9a-f\]\{64\}' db\/image-pins\.md/);
  });
});

describe('what the workflow may do', () => {
  it('reads the repo and writes nothing, with no secret', () => {
    assert.match(code, /permissions:\n {2}contents: read\n/);
    assert.doesNotMatch(code, /: write/);
    assert.doesNotMatch(code, /secrets\./);
    assert.doesNotMatch(code, /docker login|docker\/login-action/);
  });

  it('pins every action by commit', () => {
    const uses = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    assert.ok(uses.length > 0);
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u);
  });

  it('runs the live jobs only after the unit tests, and never on a call', () => {
    assert.match(code, /live:[\s\S]*?needs: \[plan, proof\]/);
    assert.equal(
      (code.match(/if: \$\{\{ github\.event_name != 'workflow_call' \}\}/g) ?? []).length,
      3
    );
  });
});

describe('the mirror attestation subjects', () => {
  it('include the derived Ghost pins the mirror copies, not only images.json', () => {
    const mirror = read('.github', 'workflows', 'image-mirror.yml').replace(/^[ \t]*#.*$/gm, '');
    assert.match(mirror, /ghost_pins\.py mirror-pins --dockerfile Dockerfile/);
  });
});
