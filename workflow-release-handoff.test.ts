// What calls the release record writer. A Ghost pin change on main starts Promote candidate
// (promote-candidate-trigger.yml); a fast-path verdict from that workflow starts the record
// writer (its handoff job). Both are couriers: the record writer verifies the attestation
// itself before it signs. These checks pin what must not drift: only a green push run of this
// repository on main can fire the trigger (a fork cannot); the trigger holds contents read and
// actions write and nothing else; the handoff job holds actions write and nothing else, runs
// after the job that signs, dispatches only on the fast path and only for the digest and
// releases this run was given; neither signs, publishes or reads a secret; no input is spliced
// into a script; every action is pinned by SHA. Each case that breaks one property in a copy of
// the real text requires the check to see it, and the real text is clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { jobBlock, swap, uncommented } from './test-support/workflow-text.ts';

const trigger = uncommented('promote-candidate-trigger.yml');
const promote = uncommented('promote-candidate.yml');
const push = uncommented('registry-push.yml');
const record = uncommented('release-record.yml');

// The names under the top-level `on:` mapping.
function triggers(workflow: string): string[] {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => /^on:\s*$/.test(line));
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = line.match(/^ {2}([A-Za-z_]+):/);
    if (key) names.push(key[1] ?? '');
  }
  return names;
}

function grants(job: string): string[] {
  return [...job.matchAll(/^ {6}([a-z-]+): (read|write|none)$/gm)].map((m) => `${m[1]}: ${m[2]}`);
}

// Spliced expressions and unpinned actions, for both workflows alike.
function hygiene(name: string, workflow: string): string[] {
  const found: string[] = [];
  let inRun = false;
  let indent = 0;
  for (const line of workflow.split('\n')) {
    const open = line.match(/^(\s*)run: [|>]-?\s*$/);
    if (open) {
      inRun = true;
      indent = (open[1] ?? '').length;
      continue;
    }
    if (inRun && line.trim() !== '' && line.search(/\S/) <= indent) inRun = false;
    if ((inRun || /^\s*run: [^|>]/.test(line)) && /\$\{\{/.test(line)) {
      found.push(`${name}: a run script must not splice an expression: ${line.trim()}`);
    }
  }
  for (const use of workflow.matchAll(/^\s*uses: (\S+)/gm)) {
    const ref = use[1] ?? '';
    if (!/@[0-9a-f]{40}$/.test(ref)) found.push(`${name}: ${ref} is not pinned by SHA`);
  }
  for (const block of workflow.split(/\n(?= {6}- name:)/)) {
    if (/uses: actions\/checkout@/.test(block) && !/persist-credentials: false/.test(block)) {
      found.push(`${name}: a checkout must not keep its token`);
    }
  }
  if (/continue-on-error/.test(workflow)) found.push(`${name}: nothing may be softened`);
  return found;
}

// Each way the trigger can drift, as a named problem; none for a sound one.
export function triggerProblems(workflow: string): string[] {
  const found = hygiene('trigger', workflow);
  const job = jobBlock(workflow, 'trigger');

  if (triggers(workflow).join() !== 'workflow_run') {
    found.push('the trigger must fire on workflow_run and on nothing else');
  }
  if (!/workflows: \['Push tenant image'\]/.test(workflow)) {
    found.push('the trigger must listen for the tenant image push and nothing else');
  }
  if (!/^permissions: \{\}$/m.test(workflow)) found.push('the default token must hold nothing');

  // A fork, another event or a run that did not pass cannot fire the job.
  const condition = job.match(/\n {4}if: >-\n((?: {6}.*\n)+)/);
  const clauses = (condition?.[1] ?? '')
    .split('\n')
    .map((l) => l.trim().replace(/ &&$/, ''))
    .filter(Boolean);
  const required = [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.head_branch == 'main'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "github.event.workflow_run.path == '.github/workflows/registry-push.yml'",
  ];
  for (const clause of required) {
    if (!clauses.includes(clause)) found.push(`the job must run only when ${clause}`);
  }

  if (grants(job).join() !== 'contents: read,actions: write') {
    found.push('the job holds contents read and actions write, and nothing else');
  }
  if (
    /id-token|attestations|packages|contents: write|gh release|docker push|secrets\./.test(workflow)
  ) {
    found.push('the trigger signs, publishes and reads no secret');
  }
  // Dispatch the signer on main, with the derivation's outputs and only when it said to.
  if (!/gh workflow run promote-candidate\.yml --repo "\$GITHUB_REPOSITORY" --ref main/.test(job)) {
    found.push('the dispatch must name promote-candidate.yml on main');
  }
  if (
    !/- name: Dispatch promote-candidate on main\n {8}if: steps\.derive\.outputs\.promote == 'true'/.test(
      job
    )
  ) {
    found.push('the dispatch must run only when the derivation said this commit is a release');
  }
  // The run's own token is read in the derivation step and in the dispatch step, and nowhere else.
  const derive = job.slice(job.indexOf('- name: Derive'), job.indexOf('- name: Dispatch'));
  if (
    workflow.split('GH_TOKEN').length - 1 !== 2 ||
    !/GH_TOKEN: \$\{\{ github\.token \}\}/.test(derive)
  ) {
    found.push('the run token must appear in the derivation step and the dispatch step only');
  }
  // The baseline is the last processed commit, read from this workflow's own run history: a
  // derivation that dropped these flags would judge against the parent, and a push run that
  // was cancelled or failed would lose its pin change without a trace.
  if (
    !/derive_promotion_inputs\.py --sha "\$HEAD_SHA" --image "\$IMAGE" --repo "\$GITHUB_REPOSITORY" --workflow promote-candidate-trigger\.yml --output "\$GITHUB_OUTPUT"/.test(
      derive
    )
  ) {
    found.push('the derivation must read the run history of this trigger (--repo and --workflow)');
  }
  if (
    !/^run-name: Trigger candidate promotion for \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m.test(
      workflow
    )
  ) {
    found.push('the run name must carry the processed commit, for the next run to read');
  }
  if (!/^ {2}trigger:\n {4}name: trigger\n/m.test(workflow)) {
    found.push('the job must be named trigger, the job whose success marks a commit processed');
  }
  if (!/ghost-platform-promote-candidate-trigger\n {2}cancel-in-progress: false/.test(workflow)) {
    found.push('one trigger at a time, and none cancelled');
  }
  const named = workflow.match(/^ {2}POLICY_FILE: (\S+)$/m)?.[1] ?? '';
  if (!/^[A-Za-z0-9._/-]+$/.test(named) || /^\/|\.\./.test(named)) {
    found.push('the policy file must be a plain path inside the repository');
  }
  return found;
}

// Each way the handoff can drift, as a named problem; none for a sound one.
export function handoffProblems(workflow: string): string[] {
  const found = hygiene('promote-candidate', workflow);
  const handoff = jobBlock(workflow, 'handoff');
  const step = handoff.slice(handoff.indexOf('- name: Dispatch the record writer'));

  if (!/\n {4}needs: attest\n/.test(handoff)) found.push('handoff must run after attest');
  if (grants(handoff).join() !== 'actions: write') {
    found.push('handoff holds actions write and nothing else');
  }
  // The signing grants stay on the one job that signs.
  for (const grant of ['id-token: write', 'attestations: write', 'packages: write']) {
    if (workflow.split(grant).length !== 2)
      found.push(`${grant} must appear exactly once, on attest`);
  }
  if (workflow.split(/\bcontents: write\b/).length !== 1) found.push('no job may write contents');
  if (/secrets\./.test(handoff) || /secrets\.(?!GITHUB_TOKEN)/.test(workflow)) {
    found.push('handoff reads no secret');
  }
  if (/uses: actions\/(checkout|attest|setup-)/.test(handoff) || /\bpnpm|npm |pip /.test(handoff)) {
    found.push('handoff checks out and installs nothing');
  }
  // Route and identity: the dispatch is the fast path only, for what this run was given.
  if (
    !/route="\$\(jq -r '\.route' "\$predicate"\)"\n {10}if \[ "\$route" != "fast-path" \]; then/.test(
      step
    )
  ) {
    found.push('handoff must read the route and stop unless it is the fast path');
  }
  if (!/printf .*the route is %s.*\n {12}exit 0/.test(step)) {
    found.push('a refused route must leave a line in the summary and dispatch nothing');
  }
  const gate = step.indexOf('"$route" != "fast-path"');
  const run = step.indexOf('gh workflow run release-record.yml');
  if (gate === -1 || run === -1 || gate > run) {
    found.push('the route check must come before the dispatch');
  }
  for (const [field, name] of [
    ['digest', 'IMAGE_DIGEST'],
    ['version', 'VERSION'],
    ['fromVersion', 'FROM_VERSION'],
  ] as const) {
    if (!step.includes(`test "$(jq -r '.${field}' "$predicate")" = "$${name}"`)) {
      found.push(`the predicate's ${field} must be checked against this run's ${name}`);
    }
  }
  if (!/gh workflow run release-record\.yml --repo "\$GITHUB_REPOSITORY" --ref main/.test(step)) {
    found.push('the dispatch must name release-record.yml on main');
  }
  // The dispatch passes every input the record writer asks for, and no other.
  const asked = [...record.matchAll(/^ {6}([a-z-]+):\n {8}description:/gm)].map((m) => m[1] ?? '');
  const passed = [...step.matchAll(/^\s+-f ([a-z-]+)=/gm)].map((m) => m[1] ?? '');
  if (asked.sort().join() !== passed.sort().join()) {
    found.push(`the dispatch must pass exactly the record writer's inputs (${asked.join(' ')})`);
  }
  if (!/-f images="ghost-tenant=\$IMAGE_DIGEST"/.test(step)) {
    found.push('the record must name the tenant image by the attested digest');
  }
  if (workflow.split('GH_TOKEN').length - 1 !== 2) {
    found.push('the token appears in the verify step and the dispatch step only');
  }
  if (/^\s+if:/m.test(workflow)) found.push('no step of the signing workflow can be skipped');
  return found;
}

test('the real trigger has no problem', () => {
  assert.deepEqual(triggerProblems(trigger), []);
});

test('the real handoff has no problem', () => {
  assert.deepEqual(handoffProblems(promote), []);
});

test('the workflow the trigger listens for is the one that pushes the tenant image', () => {
  assert.match(push, /^name: Push tenant image$/m);
  assert.deepEqual(triggers(push), ['push']);
});

test('the dispatch inputs of the signer are the ones the trigger passes', () => {
  const asked = [...promote.matchAll(/^ {6}([a-z-]+):\n {8}description:/gm)].map((m) => m[1] ?? '');
  const passed = [...trigger.matchAll(/^\s+-f ([a-z-]+)=/gm)].map((m) => m[1] ?? '');
  assert.deepEqual(passed.sort(), asked.sort());
});

test('the record writer is still reached only by dispatch from main', () => {
  assert.deepEqual(triggers(record), ['workflow_dispatch']);
  assert.match(jobBlock(record, 'accept'), /\$GITHUB_REF" != "refs\/heads\/main"/);
});

test('the derivation reads the job and the run name this trigger writes', () => {
  const script = fs.readFileSync(
    path.join(import.meta.dirname, 'scripts/derive_promotion_inputs.py'),
    'utf-8'
  );
  assert.match(script, /^TRIGGER_JOB = "trigger"$/m);
  assert.match(script, /Trigger candidate promotion for \(\[0-9a-f\]\{40\}\)/);
  assert.match(trigger, /^run-name: Trigger candidate promotion for /m);
});

test('the policy file the trigger names exists', () => {
  const named = trigger.match(/^ {2}POLICY_FILE: (\S+)$/m)?.[1] ?? '';
  const policy = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, named), 'utf-8'));
  assert.equal(policy.schema, 'promotion-policy/1');
});

// [what breaks, text to find, its replacement, the problem that must be named]
type Case = readonly [string, string, string, RegExp];

const triggerSabotage: readonly Case[] = [
  [
    'the derivation judges against the commit parent again',
    ' --repo "$GITHUB_REPOSITORY" --workflow promote-candidate-trigger.yml --output',
    ' --output',
    /read the run history of this trigger/,
  ],
  [
    'the run name stops carrying the processed commit',
    'run-name: Trigger candidate promotion for ${{ github.event.workflow_run.head_sha }}\n',
    '',
    /run name must carry the processed commit/,
  ],
  [
    'the trigger job is renamed so no run counts as processed',
    '    name: trigger\n',
    '    name: Dispatch\n',
    /must be named trigger/,
  ],
  [
    'the derivation step loses its token',
    '        id: derive\n        env:\n          GH_TOKEN: ${{ github.token }}\n',
    '        id: derive\n',
    /run token must appear in the derivation step/,
  ],
  [
    'a pull request starts it',
    'on:\n  workflow_run:',
    'on:\n  pull_request:\n  workflow_run:',
    /workflow_run and on nothing else/,
  ],
  [
    'it listens for another workflow',
    "workflows: ['Push tenant image']",
    "workflows: ['Build']",
    /listen for the tenant image push/,
  ],
  [
    'a fork can fire it',
    '      github.event.workflow_run.head_repository.full_name == github.repository &&\n',
    '',
    /head_repository\.full_name/,
  ],
  [
    'a failed push run can fire it',
    "      github.event.workflow_run.conclusion == 'success' &&\n",
    '',
    /conclusion == 'success'/,
  ],
  [
    'a run of another file can fire it',
    "      github.event.workflow_run.path == '.github/workflows/registry-push.yml'\n",
    "      github.event.workflow_run.path == '.github/workflows/other.yml'\n",
    /registry-push\.yml/,
  ],
  [
    'the trigger can write contents',
    '      contents: read\n      actions: write\n',
    '      contents: write\n      actions: write\n',
    /contents read and actions write/,
  ],
  [
    'the trigger can mint an identity token',
    '      actions: write\n',
    '      actions: write\n      id-token: write\n',
    /contents read and actions write|signs, publishes/,
  ],
  [
    'the dispatch runs on every commit',
    "        if: steps.derive.outputs.promote == 'true'\n",
    '',
    /only when the derivation said/,
  ],
  [
    'the dispatch names another ref',
    'promote-candidate.yml --repo "$GITHUB_REPOSITORY" --ref main',
    'promote-candidate.yml --repo "$GITHUB_REPOSITORY" --ref "$HEAD_SHA"',
    /on main/,
  ],
  [
    'a second run cancels the first',
    'cancel-in-progress: false',
    'cancel-in-progress: true',
    /none cancelled/,
  ],
  [
    'the policy file leaves the repository',
    'POLICY_FILE: promote/policy.json',
    'POLICY_FILE: ../policy.json',
    /plain path/,
  ],
  [
    'a checkout keeps its token',
    'persist-credentials: false',
    'persist-credentials: true',
    /keep its token/,
  ],
  [
    'an action is pinned by tag',
    'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    'actions/checkout@v7',
    /not pinned by SHA/,
  ],
  [
    'an input is spliced into a script',
    '        run: python3 scripts/derive_promotion_inputs.py --sha "$HEAD_SHA"',
    '        run: python3 scripts/derive_promotion_inputs.py --sha "${{ github.event.workflow_run.head_sha }}"',
    /splice an expression/,
  ],
];

const handoffSabotage: readonly Case[] = [
  [
    'the handoff can run before attest',
    '    needs: attest\n    runs-on: ubuntu-latest\n    timeout-minutes: 5',
    '    needs: decide\n    runs-on: ubuntu-latest\n    timeout-minutes: 5',
    /after attest/,
  ],
  [
    'the handoff can write contents',
    '    permissions:\n      actions: write\n',
    '    permissions:\n      actions: write\n      contents: write\n',
    /actions write and nothing else|no job may write contents/,
  ],
  [
    'the handoff can sign',
    '    permissions:\n      actions: write\n',
    '    permissions:\n      actions: write\n      id-token: write\n',
    /exactly once, on attest|actions write and nothing else/,
  ],
  [
    'the handoff reads a secret',
    '          GH_TOKEN: ${{ github.token }}\n        run: |\n          set -euo pipefail',
    '          GH_TOKEN: ${{ secrets.OTHER }}\n        run: |\n          set -euo pipefail',
    /reads no secret/,
  ],
  [
    'the handoff dispatches on the consent route too',
    'if [ "$route" != "fast-path" ]; then',
    'if [ "$route" = "never" ]; then',
    /stop unless it is the fast path/,
  ],
  [
    'a refused route is silent',
    'printf \'No release record written for %s: the route is %s.\\n\' "$VERSION" "$route" >> "$GITHUB_STEP_SUMMARY"\n            exit 0',
    'exit 0',
    /leave a line in the summary/,
  ],
  [
    'the digest is not checked against this run',
    '          test "$(jq -r \'.digest\' "$predicate")" = "$IMAGE_DIGEST" || { echo "::error::the predicate is not for this digest"; exit 1; }\n',
    '',
    /digest must be checked/,
  ],
  [
    'the release is not checked against this run',
    '          test "$(jq -r \'.version\' "$predicate")" = "$VERSION" || { echo "::error::the predicate is not for this release"; exit 1; }\n',
    '',
    /version must be checked/,
  ],
  [
    'the dispatch names another ref',
    'release-record.yml --repo "$GITHUB_REPOSITORY" --ref main',
    'release-record.yml --repo "$GITHUB_REPOSITORY" --ref feature',
    /release-record\.yml on main/,
  ],
  [
    'the dispatch drops an input the writer asks for',
    '            -f from-version="$FROM_VERSION" \\\n            -f images=',
    '            -f images=',
    /exactly the record writer's inputs/,
  ],
  [
    'the record names an image that was not attested',
    '-f images="ghost-tenant=$IMAGE_DIGEST"',
    '-f images="ghost-tenant=sha256:0000"',
    /attested digest/,
  ],
  [
    'a step can be skipped',
    '      - name: Dispatch the record writer on the fast path only\n        shell: bash',
    '      - name: Dispatch the record writer on the fast path only\n        if: always()\n        shell: bash',
    /can be skipped/,
  ],
];

for (const [name, from, to, expected] of triggerSabotage) {
  test(`refuses a trigger copy where ${name}`, () => {
    const found = triggerProblems(swap(trigger, from, to));
    assert.ok(
      found.some((p) => expected.test(p)),
      `expected a problem matching ${expected}, got ${JSON.stringify(found)}`
    );
  });
}

for (const [name, from, to, expected] of handoffSabotage) {
  test(`refuses a promote-candidate copy where ${name}`, () => {
    const found = handoffProblems(swap(promote, from, to));
    assert.ok(
      found.some((p) => expected.test(p)),
      `expected a problem matching ${expected}, got ${JSON.stringify(found)}`
    );
  });
}
