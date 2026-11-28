// The promotion trigger starts a signing workflow and the release job publishes
// what the ring controller reads, so the properties that keep both honest are
// pinned here as text, like the other workflow tests: only a green push run of
// this repository on main can fire the trigger (a fork cannot), the trigger
// holds one write grant and the release job holds another, every action is
// pinned to a full commit sha, no expression sits inside a shell script, the
// dispatch names every input the signing workflow asks for, and the release
// tag and asset are the ones the ring controller's reader looks for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { jobBlock, uncommented } from './test-support/workflow-text.ts';

const ROOT = import.meta.dirname;
const TRIGGER_FILE = 'promote-candidate-trigger.yml';
const trigger = uncommented(TRIGGER_FILE);
const promote = uncommented('promote-candidate.yml');
const push = uncommented('registry-push.yml');
const triggerJob = jobBlock(trigger, 'trigger');
const releaseJob = jobBlock(promote, 'release');

// The names under the top-level `on:` mapping, and the lines of one of them.
function onBlock(text) {
  return text.slice(text.indexOf('\non:'), text.indexOf('\npermissions:'));
}

test('it fires on a finished push workflow run on main and on nothing else', () => {
  const on = onBlock(trigger);
  assert.deepEqual(
    [...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]),
    ['workflow_run']
  );
  assert.match(on, /workflows: \['Push tenant image'\]/);
  assert.match(on, /types: \[completed\]/);
  assert.match(on, /branches: \[main\]/);
  assert.doesNotMatch(trigger, /pull_request|workflow_dispatch|schedule:/);
  assert.match(trigger, /\npermissions: \{\}\n/);
});

test('the workflow it listens for is the one that pushes the tenant image', () => {
  assert.match(push, /^name: Push tenant image$/m);
  assert.match(push, /\non:\n {2}push:\n {4}branches: \[main\]\n/);
  assert.doesNotMatch(onBlock(push), /pull_request|workflow_run/);
});

test('a fork, another event or a run that did not pass cannot fire the job', () => {
  const condition = triggerJob.match(/\n {4}if: >-\n((?: {6}.*\n)+)/);
  assert.ok(condition, 'the job has a multi-line if');
  const lines = condition[1]
    .split('\n')
    .map((l) => l.trim().replace(/ &&$/, ''))
    .filter(Boolean);
  assert.deepEqual(lines, [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.head_branch == 'main'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "github.event.workflow_run.path == '.github/workflows/registry-push.yml'",
  ]);
});

test('the trigger holds contents read and actions write, and nothing signs or publishes', () => {
  const grants = [...triggerJob.matchAll(/^ {6}([a-z-]+): (read|write|none)$/gm)].map(
    (m) => `${m[1]}: ${m[2]}`
  );
  assert.deepEqual(grants, ['contents: read', 'actions: write']);
  assert.doesNotMatch(trigger, /id-token|attestations|packages|contents: write/);
  assert.doesNotMatch(trigger, /gh release|docker push|attest/);
});

test('it dispatches the signing workflow on main with every input it asks for', () => {
  const dispatchInputs = [...promote.matchAll(/^ {6}([a-z-]+):\n {8}description:/gm)].map(
    (m) => m[1]
  );
  assert.deepEqual(dispatchInputs.sort(), [
    'from-version',
    'image-digest',
    'policy-file',
    'version',
  ]);
  assert.match(
    trigger,
    /gh workflow run promote-candidate\.yml --repo "\$GITHUB_REPOSITORY" --ref main/
  );
  const passed = [...trigger.matchAll(/^\s+-f ([a-z-]+)=/gm)].map((m) => m[1]);
  assert.deepEqual(passed.sort(), dispatchInputs);
});

test('the token that can dispatch is in the dispatch step alone', () => {
  assert.equal(trigger.split('GH_TOKEN').length - 1, 1, 'GH_TOKEN appears once');
  const step = triggerJob.slice(triggerJob.indexOf('- name: Dispatch promote-candidate on main'));
  assert.match(step, /env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n/);
  assert.doesNotMatch(
    triggerJob.slice(0, triggerJob.indexOf('- name: Dispatch')),
    /GH_TOKEN|github\.token/
  );
});

test('the derivation judges the pin against the published candidates of this repository', () => {
  assert.match(triggerJob, /--repo "\$GITHUB_REPOSITORY"/);
});

test('the dispatch runs only when the derivation said this commit is a release', () => {
  assert.match(
    triggerJob,
    /- name: Dispatch promote-candidate on main\n {8}if: steps\.derive\.outputs\.promote == 'true'/
  );
  assert.match(
    triggerJob,
    /derive_promotion_inputs\.py --sha "\$HEAD_SHA" --image "\$IMAGE" --repo "\$GITHUB_REPOSITORY" --output "\$GITHUB_OUTPUT"/
  );
});

test('the policy file the dispatch names exists and is a plain path in the repository', () => {
  const named = trigger.match(/^ {2}POLICY_FILE: (\S+)$/m);
  assert.ok(named, 'the workflow names a policy file');
  assert.match(named[1], /^[A-Za-z0-9._/-]+$/);
  assert.doesNotMatch(named[1], /^\/|\.\./);
  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, named[1]), 'utf-8'));
  assert.equal(policy.schema, 'promotion-policy/1');
});

test('the release job runs after attest and holds the one contents write grant', () => {
  assert.match(releaseJob, /needs: attest/);
  assert.match(releaseJob, /permissions:\n {6}contents: write\n/);
  assert.equal(promote.split('contents: write').length - 1, 1, 'contents: write appears once');
  assert.doesNotMatch(releaseJob, /id-token|attestations|packages/);
  assert.doesNotMatch(promote, /^\s+if:/m, 'no step of the signing workflow can be skipped');
});

test('the release is tagged by the digest and carries the predicate as its one asset', () => {
  assert.match(releaseJob, /promotion-\$\{IMAGE_DIGEST#sha256:\}/);
  assert.match(
    releaseJob,
    /cp "\$RUNNER_TEMP\/promotion\/predicate\.json" "\$RUNNER_TEMP\/release\/promotion-predicate\.json"/
  );
  assert.equal(
    [...releaseJob.matchAll(/promotion-predicate\.json/g)].length,
    2,
    'the one asset is named once to copy and once to publish'
  );
  assert.match(releaseJob, /--latest=false/);
  assert.doesNotMatch(releaseJob, /--clobber|release (edit|delete|upload)/);
});

// Active once the ring controller's reader is on the branch the test runs on.
const READER = path.join(ROOT, 'services/ring-controller/src/releaseSource.ts');
test(
  'the tag and asset are the ones the ring controller reads',
  { skip: !fs.existsSync(READER) },
  () => {
    const reader = fs.readFileSync(READER, 'utf-8');
    assert.match(reader, /CANDIDATE_TAG_PATTERN = \/\^promotion-\(\[0-9a-f\]\{64\}\)\$\//);
    assert.match(reader, /CANDIDATE_ASSET = 'promotion-predicate\.json'/);
  }
);

test('no input expression sits inside a shell script; inputs arrive through env', () => {
  for (const text of [trigger, promote]) {
    const lines = text.split('\n');
    let inRun = false;
    let indent = 0;
    for (const line of lines) {
      const open = line.match(/^(\s*)run: [|>]-?\s*$/);
      if (open) {
        inRun = true;
        indent = open[1].length;
        continue;
      }
      if (inRun && line.trim() !== '' && line.search(/\S/) <= indent) inRun = false;
      if (inRun) assert.doesNotMatch(line, /\$\{\{/, `an expression inside a run: ${line.trim()}`);
    }
    for (const line of lines.filter((l) => /^\s*run: [^|>]/.test(l))) {
      assert.doesNotMatch(line, /\$\{\{/, `an expression inside a run: ${line.trim()}`);
    }
  }
});

test('every action in both workflows is pinned to a full commit sha', () => {
  for (const text of [trigger, promote]) {
    const uses = [...text.matchAll(/^\s*uses: (\S+)(?: #.*)?$/gm)].map((m) => m[1]);
    assert.ok(uses.length > 0);
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `${u} is not pinned to a sha`);
  }
});

test('the checkout keeps no credentials and nothing can be softened', () => {
  for (const block of trigger.split(/\n(?= {6}- name:)/)) {
    if (/uses: actions\/checkout@/.test(block)) assert.match(block, /persist-credentials: false/);
  }
  assert.doesNotMatch(trigger, /continue-on-error/);
});

test('one trigger runs at a time and none is cancelled', () => {
  assert.match(
    trigger,
    /\nconcurrency:\n {2}group: ghost-platform-promote-candidate-trigger\n {2}cancel-in-progress: false\n/
  );
});
