// The trigger decides when a tenant image is promoted, so its properties are pinned here as text,
// like the other workflow tests: it runs nightly and by hand from main only; it holds no permission
// but the ones it needs; it never splices an input into a script; it dispatches the promote workflow
// on main with the policy file the attestation hashes; every action is pinned by full SHA; and the
// pin it reads from the Dockerfile still matches today's line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { jobBlock, uncommented } from './test-support/workflow-text.ts';

const FILE = 'promote-candidate-trigger.yml';
const text = uncommented(FILE);
const job = jobBlock(text, 'trigger');

test('it runs nightly and by hand, and nothing else starts it', () => {
  const onBlock = text.slice(text.indexOf('\non:'), text.indexOf('\npermissions:'));
  assert.deepEqual(
    [...onBlock.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]),
    ['schedule', 'workflow_dispatch']
  );
  assert.match(onBlock, /cron: '43 2 \* \* \*'/);
});

test('no permission at the top, and the job holds only what it dispatches with', () => {
  assert.match(text, /\npermissions: \{\}\n/);
  assert.match(job, /\n {6}contents: read\n/);
  assert.match(job, /\n {6}actions: write\n/);
  assert.match(job, /\n {6}packages: read\n/);
  assert.doesNotMatch(job, /contents: write|id-token|pull-requests/);
});

test('it refuses any ref other than main before it does anything', () => {
  assert.match(text, /if \[ "\$REF" != "refs\/heads\/main" \]/);
  assert.ok(text.indexOf('Refuse any ref') < text.indexOf('Checkout main'));
});

test('no input or event field is spliced into a script', () => {
  const runs = [...text.matchAll(/run: \|\n((?: {10}.*\n|\n)+)/g)].map((m) => m[1]);
  assert.ok(runs.length >= 5, 'the workflow has its run blocks');
  for (const body of runs) {
    assert.doesNotMatch(body, /\$\{\{/, 'run blocks read values only through env');
  }
});

test('it dispatches promote-candidate.yml on main with the policy file', () => {
  assert.match(text, /gh workflow run promote-candidate\.yml --ref main/);
  assert.match(text, /"policy-file=promote\/policy\.json"/);
  assert.match(text, /"image-digest=\$DIGEST"/);
});

test('every action is pinned to a full commit SHA', () => {
  const uses = [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.equal(uses.length, 3);
  for (const ref of uses) {
    assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is pinned by SHA`);
  }
});

// Change detection: a night with no pin change must start nothing, and a first run must only set the
// baseline. Each of these is a line whose removal or replacement would make the trigger fire on every
// night or never compare at all.
test('the digest read and the dispatch run only when the pin changed', () => {
  for (const name of ['Require a successful push of head', 'Dispatch Promote candidate']) {
    assert.match(
      text,
      new RegExp(`- name: ${name}\\n {8}if: steps\\.pins\\.outputs\\.changed == 'true'\\n`),
      `${name} is gated on the pin change`
    );
  }
});

// The from-version is the last promoted release, read from successful Promote candidate runs on main
// and decided by scripts/promote_baseline.py (tested in test_promote_baseline.py). A trigger run
// must never take its baseline from its own earlier runs, which is the bug this guards against.
test('the decision is made by the promote_baseline script over successful Promote candidate runs', () => {
  assert.match(
    text,
    /gh run list --workflow promote-candidate\.yml --branch main --status success --limit 100/
  );
  assert.match(text, /python3 scripts\/promote_baseline\.py --pin-line "\$head_pin"/);
  assert.match(text, /--trigger-sha "\$last_sha"/);
  assert.match(text, /-f "origin=promote-candidate-trigger"/);
  // The trigger's own runs are read only for the fallback pin (--limit 1), never for the titled baseline.
  assert.doesNotMatch(text, /promote-candidate-trigger\.yml --branch main --status success --limit [2-9]/);
  assert.match(text, /promote-candidate-trigger\.yml --branch main --status success --limit 1 /);
});

test('the pin regex matches the Dockerfile on main today', () => {
  const dockerfile = fs.readFileSync(path.join(import.meta.dirname, 'Dockerfile'), 'utf-8');
  const pin = dockerfile.split('\n').find((line) => line.startsWith('ARG GHOST_BASE=ghost:')) ?? '';
  assert.match(pin, /^ARG GHOST_BASE=ghost:[0-9]+\.[0-9]+\.[0-9]+-alpine@sha256:[0-9a-f]{64}$/);
});
