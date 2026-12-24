// The release record workflow writes the record the ring controller takes a release from, so a
// mistake in it is a forged or missing release. These checks pin what must not drift: it runs by
// hand from main only; the signing key reaches the signing job alone and the bucket key reaches
// the publish job alone, so no job can both sign and write; neither of those two installs
// anything; a record is verified as the reader will read it before it is written; only the fast
// path is accepted; the key written to is under the one folder the bucket key may write to; no
// input is spliced into a script; every action is pinned by SHA. Each case that breaks one
// property in a copy of the real text requires the check to see it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobBlock, swap, uncommented } from './test-support/workflow-text.ts';

const text = uncommented('release-record.yml');

const SIGNING_SECRET = 'RELEASE_RECORD_SIGNING_KEY';
const BUCKET_SECRETS = ['RELEASE_RECORD_S3_ACCESS_KEY_ID', 'RELEASE_RECORD_S3_SECRET_ACCESS_KEY'];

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

// Every job in the workflow, by name, with its own text.
function jobsOf(workflow: string): Array<[string, string]> {
  const jobsAt = workflow.indexOf('\njobs:');
  const names = [...workflow.slice(jobsAt + 1).matchAll(/^ {2}([a-z][\w-]*):\n/gm)].map(
    (m) => m[1] ?? ''
  );
  return names.map((name) => [name, jobBlock(workflow, name)]);
}

// Each way the workflow can drift, as a named problem; none for a sound one.
export function problems(workflow: string): string[] {
  const found: string[] = [];
  const accept = jobBlock(workflow, 'accept');
  const sign = jobBlock(workflow, 'sign');
  const publish = jobBlock(workflow, 'publish');
  const proofAccept = jobBlock(workflow, 'proof-accept');
  const proofPublish = jobBlock(workflow, 'proof-publish');

  if (triggers(workflow).join() !== 'workflow_dispatch') {
    found.push('it must run by hand only: workflow_dispatch and no other trigger');
  }
  if (!/^permissions: \{\}$/m.test(workflow)) found.push('the default token must hold nothing');
  if (/(id-token|attestations|packages|contents): write/.test(workflow)) {
    found.push('no job may hold a write grant: the record is written with the bucket key');
  }
  if (!/cancel-in-progress: false/.test(workflow)) {
    found.push('a second dispatch must never cancel a run midway through writing');
  }
  // Every job, the proof jobs included: each refuses any ref but main, and each checkout keeps no token.
  for (const [name, job] of jobsOf(workflow)) {
    if (!/\$GITHUB_REF" != "refs\/heads\/main"/.test(job)) {
      found.push(`${name} must refuse any ref other than main`);
    }
    if (/actions\/checkout/.test(job) && !/persist-credentials: false/.test(job))
      found.push(`${name} checkout must not keep its token`);
  }

  // The two keys never meet. The bucket key is read by the two publish jobs, the record's and the
  // proof-only one, and nowhere else.
  if (
    workflow.split(`secrets.${SIGNING_SECRET}`).length !== 2 ||
    !sign.includes(`secrets.${SIGNING_SECRET}`)
  ) {
    found.push('the signing key must be read in the sign job and nowhere else');
  }
  for (const name of BUCKET_SECRETS) {
    const reads = workflow.split(`secrets.${name}`).length - 1;
    const inPublish = publish.includes(`secrets.${name}`);
    const inProofPublish = proofPublish.includes(`secrets.${name}`);
    if (reads !== 2 || !inPublish || !inProofPublish) {
      found.push(`${name} must be read in the publish job and nowhere else`);
    }
  }
  const names = [...workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1] ?? '');
  if (names.some((n) => n !== SIGNING_SECRET && !BUCKET_SECRETS.includes(n))) {
    found.push('no secret but the signing key and the bucket key');
  }
  if (/secrets\./.test(accept)) found.push('accept holds no secret');
  if (/secrets\./.test(proofAccept)) found.push('proof-accept holds no secret');
  if (/^\s{4}environment:/m.test(proofAccept))
    found.push('proof-accept must not run in a secret-bearing environment');
  if (!/environment: release-record-publish\n/.test(proofPublish))
    found.push('proof-publish must run in the publish environment');
  if (!/environment: release-record-signing\n/.test(sign))
    found.push('sign must run in its own environment');
  if (!/environment: release-record-publish\n/.test(publish))
    found.push('publish must run in its own environment');
  if (/^\s{4}environment:/m.test(accept))
    found.push('accept must not run in a secret-bearing environment');

  // The jobs that hold a key install nothing and run only the package's own source.
  for (const [name, job] of [
    ['sign', sign],
    ['publish', publish],
    ['proof-publish', proofPublish],
  ] as const) {
    if (/\b(pnpm|npm|npx|yarn|pip)\b/.test(job)) found.push(`${name} must install nothing`);
  }
  if (!/node services\/release-record\/src\/cli\.ts sign\b/.test(sign)) {
    found.push('sign must run the package command line');
  }
  if (/\baws\b/.test(sign)) found.push('sign must not reach the bucket');
  if (/cli\.ts sign\b/.test(publish)) found.push('publish must not sign');
  if (/cli\.ts sign\b|\bsign\b.*--image/.test(proofAccept + proofPublish))
    found.push('the proof-only jobs must not sign');
  if (/\baws\b/.test(proofAccept)) found.push('proof-accept must not reach the bucket');

  // Accepted means attested on the fast path, for this version, by the promote workflow.
  if (
    !/signer-workflow branchLeft\/ghost-platform\/\.github\/workflows\/promote-candidate\.yml/.test(
      accept
    )
  ) {
    found.push('accept must verify the promotion attestation against the promote workflow');
  }
  // The record path runs only for a dispatch that is not proof-only, so a consent route cannot reach
  // it; the proof path runs only for one that is.
  if (!/^ {4}if: \$\{\{ !inputs\.store-proof \}\}$/m.test(accept)) {
    found.push('accept must not run in proof-only mode');
  }
  if (!/^ {4}if: \$\{\{ inputs\.store-proof \}\}$/m.test(proofAccept)) {
    found.push('proof-accept must run only in proof-only mode');
  }
  if (!/^ {4}if: \$\{\{ inputs\.store-proof \}\}$/m.test(proofPublish)) {
    found.push('proof-publish must run only in proof-only mode');
  }
  if (!/needs: proof-accept\n/.test(proofPublish)) found.push('proof-publish must need proof-accept');
  // The proof path checks each image's build attestation on main before it fetches anything.
  const proofBuilt = proofAccept.search(
    /^ {12}sh scripts\/verify-image-attestation\.sh "ghcr\.io\/branchleft\/\$name@\$digest" branchLeft\/ghost-platform "branchLeft\/ghost-platform\/\.github\/workflows\/\$workflow"$/m
  );
  const proofFetched = proofAccept.indexOf('offline_bundle.py fetch');
  if (proofBuilt === -1 || proofFetched === -1 || proofBuilt > proofFetched) {
    found.push('proof-accept must verify every image was built on main before it fetches');
  }
  if (!/offline_bundle\.py verify/.test(proofAccept)) {
    found.push('proof-accept must verify the objects offline');
  }
  // The image's own config must carry the asked-for version, and only ghost-tenant may be stored: the
  // check runs in proof-accept, before the objects are kept, and the no-record check runs in
  // proof-publish, before any write, with no credential.
  const configCheck = proofAccept.indexOf('offline_bundle.py config-check');
  if (configCheck === -1 || configCheck > proofAccept.indexOf('name: proof-objects')) {
    found.push('proof-accept must check the image config version before it keeps the objects');
  }
  if (/offline_bundle\.py config-check[^\n]*(\|\||;|&)/.test(proofAccept)) {
    found.push('the config version check may not be softened');
  }
  const recordAbsent = proofPublish.indexOf('offline_bundle.py record-absent');
  if (recordAbsent === -1 || recordAbsent > proofPublish.indexOf('offline_bundle.py publish ')) {
    found.push('proof-publish must refuse an existing release record before it writes');
  }
  if (/offline_bundle\.py record-absent[^\n]*(\|\||;|&)/.test(proofPublish)) {
    found.push('the release record check may not be softened');
  }
  if (/vars\.RELEASE_RECORD_S3_(ENDPOINT|BUCKET)/.test(proofAccept)) {
    found.push('proof-accept reads no record variable: the record check runs in proof-publish');
  }

  // The proof path checks offline before it stores, and a failed check stops the job before any write.
  const planned = proofPublish.indexOf('offline_bundle.py plan');
  const stored = proofPublish.indexOf('offline_bundle.py publish');
  if (planned === -1 || stored === -1 || planned > stored) {
    found.push('proof-publish must verify the objects offline before it stores them');
  }
  if (planned !== -1 && /offline_bundle\.py plan[^\n]*(\|\||;|&)/.test(proofPublish)) {
    found.push('proof-publish must stop on a failed offline check: the plan line may not be softened');
  }
  // Same permissions, secrets and variables as the record's publish job: the proof path adds no reach.
  const permissionsOf = (job: string) => job.slice(job.indexOf('    permissions:'), job.indexOf('    steps:'));
  const namesOf = (job: string, prefix: string) =>
    [...new Set([...job.matchAll(new RegExp(`${prefix}\\.([A-Z0-9_]+)`, 'g'))].map((m) => m[1] ?? ''))].sort().join();
  if (permissionsOf(proofPublish) !== permissionsOf(publish)) {
    found.push('proof-publish must hold the same permissions as the publish job');
  }
  if (namesOf(proofPublish, 'secrets') !== namesOf(publish, 'secrets')) {
    found.push('proof-publish must read the same secrets as the publish job');
  }
  const publishVars = namesOf(publish, 'vars').split(',');
  if (namesOf(proofPublish, 'vars').split(',').some((v) => !publishVars.includes(v))) {
    found.push('proof-publish must read no variable the publish job does not');
  }

  // Every pair the record names is one its own build workflow built on main, checked before the
  // promotion read: a tag can be moved by any run holding packages: write, and a manual dispatch
  // can add pairs beyond the tenant image. A name with no known workflow is refused.
  const built = accept.search(
    /^ {12}sh scripts\/verify-image-attestation\.sh "ghcr\.io\/branchleft\/\$name@\$digest" branchLeft\/ghost-platform "branchLeft\/ghost-platform\/\.github\/workflows\/\$workflow"$/m
  );
  const promoted = accept.indexOf('node promote/verify-promotion.mjs');
  if (built === -1 || promoted === -1 || built > promoted) {
    found.push('accept must verify every image was built on main by its own workflow first');
  }
  if (
    !/for entry in \$IMAGES; do\n {12}name="\$\{entry%%=\*\}"\n {12}digest="\$\{entry#\*=\}"\n/.test(
      accept
    )
  ) {
    found.push('accept must verify every name=digest pair, not only the tenant image');
  }
  if (!/ghost-tenant\) workflow=registry-push\.yml ;;/.test(accept)) {
    found.push('the tenant image must be verified against registry-push.yml');
  }
  if (!/ {14}\*\) echo "::error::[^"]*"; exit 1 ;;/.test(accept)) {
    found.push('accept must refuse an image name it has no build workflow for');
  }
  if (/verify-image-attestation\.sh[^\n]*(\|\||;|&)/.test(accept)) {
    found.push('accept must not soften the build check');
  }
  // That step must run every time and must fail the job when it fails: a continue-on-error of any
  // value or an if: of any kind lets a tenant image nobody built on main through to the signature.
  // Over every job: a job that sets continue-on-error, or a build check that is skipped or waved through.
  for (const [name, job] of jobsOf(workflow)) {
    if (/^ {4}continue-on-error\s*:/m.test(job)) {
      found.push(`${name} job must not set continue-on-error`);
    }
    const buildStep = job
      .split(/^(?= {6}- )/m)
      .find((s) => s.includes('verify-image-attestation.sh'));
    if (buildStep !== undefined) {
      if (/continue-on-error/.test(buildStep)) {
        found.push(`${name}: the build attestation step must not set continue-on-error`);
      }
      if (/^\s*(- )?if\s*:/m.test(buildStep)) {
        found.push(`${name}: the build attestation step must not carry an if`);
      }
    }
  }
  if (!/route=fast-path/.test(accept) || !/grep -Fxq/.test(accept)) {
    found.push('accept must require the fast path');
  }

  // The record is checked as the reader will read it, then written under the one folder.
  const verify = publish.indexOf('cli.ts verify');
  const put = publish.lastIndexOf('aws s3api put-object');
  if (verify === -1 || put === -1 || verify > put) {
    found.push('the record must be verified before it is written');
  }
  if (!/--object-key "\$OBJECT_KEY"/.test(publish))
    found.push('the reader check must name the object key');
  if (!/release-records\/v1\/\*\.json\) ;;/.test(publish)) {
    found.push('the object key must be checked to be under release-records/v1/ before the write');
  }
  if (!/--key "\$OBJECT_KEY"/.test(publish))
    found.push('the write must use the verified object key');

  // The attestation objects: checked offline in accept and again in publish, written only where no
  // object exists yet, and written before the record so a record never lands without its files.
  if (!/offline_bundle\.py verify/.test(accept) || !/offline_bundle\.py fetch/.test(accept)) {
    found.push('accept must fetch the attestation objects and verify them offline');
  }
  if (!/offline_bundle\.py plan/.test(publish)) {
    found.push('publish must verify the attestation objects offline before it writes them');
  }
  // The write-once header and the resumable compare live in the module, which the workflow calls.
  if (!/offline_bundle\.py publish/.test(publish)) {
    found.push('the attestation objects must be stored by the resumable publish command');
  }
  if (!/--ghost-version "\$GHOST_VERSION"/.test(publish)) {
    found.push('the plan must name the release, so the index it writes is for that release');
  }
  if (publish.indexOf('offline_bundle.py publish') > publish.lastIndexOf('aws s3api put-object')) {
    found.push('the attestation objects must be stored before the record');
  }

  // No input or output is spliced into a script.
  for (const line of workflow.split('\n')) {
    if (
      /\$\{\{\s*inputs\./.test(line) &&
      !/^ {2}[A-Z_]+: |^ {2}group: |^ {4}if: /.test(line) &&
      !/^\s+description:/.test(line)
    ) {
      found.push(`an input is used outside the top-level env: ${line.trim()}`);
    }
  }
  for (const body of workflow.matchAll(/ {8}run: \|\n((?: {10}.*\n|\n)*)/g)) {
    if (/\$\{\{/.test(body[1] ?? '')) found.push('a run script must not splice an expression');
  }

  for (const use of workflow.matchAll(/uses: (\S+)/g)) {
    const ref = use[1] ?? '';
    if (!ref.startsWith('./') && !/@[0-9a-f]{40}$/.test(ref))
      found.push(`${ref} is not pinned by SHA`);
  }
  return found;
}

test('the real workflow has no problem', () => {
  assert.deepEqual(problems(text), []);
});

test('has the three jobs, each needing the one before', () => {
  assert.ok(!/needs:/.test(jobBlock(text, 'accept')));
  assert.match(jobBlock(text, 'sign'), /\n {4}needs: accept\n/);
  assert.match(jobBlock(text, 'publish'), /\n {4}needs: \[accept, sign\]\n/);
});

// The proof-only job's text, and the same job with its build check softened. The build check text
// is the same in both jobs, so the sabotage is made inside this job's own block, not the first match.
const proofAcceptText = jobBlock(text, 'proof-accept');
const proofPublishText = jobBlock(text, 'proof-publish');
const proofBuildLine =
  'sh scripts/verify-image-attestation.sh "ghcr.io/branchleft/$name@$digest" branchLeft/ghost-platform "branchLeft/ghost-platform/.github/workflows/$workflow"\n';
assert.ok(proofAcceptText.includes(proofBuildLine), 'proof-accept runs the build check');

// [what breaks, text to find, its replacement, the problem that must be named]
const sabotage: ReadonlyArray<readonly [string, string, string, RegExp]> = [
  [
    'the accept job takes an image it did not see built on main',
    '            sh scripts/verify-image-attestation.sh "ghcr.io/branchleft/$name@$digest" branchLeft/ghost-platform "branchLeft/ghost-platform/.github/workflows/$workflow"\n',
    '            true\n',
    /built on main by its own workflow/,
  ],
  [
    'the accept job takes a build attestation from the wrong workflow',
    'ghost-tenant) workflow=registry-push.yml ;;',
    'ghost-tenant) workflow=build.yml ;;',
    /against registry-push\.yml/,
  ],
  [
    'the accept job softens the build check',
    '"branchLeft/ghost-platform/.github/workflows/$workflow"\n',
    '"branchLeft/ghost-platform/.github/workflows/$workflow" || true\n',
    /soften the build check/,
  ],
  [
    'the accept job verifies only the tenant image',
    '          for entry in $IMAGES; do\n            name="${entry%%=*}"',
    '          for entry in $IMAGES; do\n            case "$entry" in ghost-tenant=*) ;; *) continue ;; esac\n            name="${entry%%=*}"',
    /every name=digest pair/,
  ],
  [
    'the accept job takes an image name it has no build workflow for',
    '*) echo "::error::no build workflow is known for image $name, so it cannot be verified"; exit 1 ;;',
    '*) workflow=registry-push.yml ;;',
    /no build workflow for/,
  ],
  [
    'the build check step may fail without failing the job (continue-on-error: true)',
    '      - name: Verify every image was built on main by its own workflow\n',
    '      - name: Verify every image was built on main by its own workflow\n        continue-on-error: true\n',
    /continue-on-error/,
  ],
  [
    'a failed build check is waved through by an expression (continue-on-error: an expression)',
    '      - name: Verify every image was built on main by its own workflow\n',
    '      - name: Verify every image was built on main by its own workflow\n        continue-on-error: ${{ failure() || true }}\n',
    /continue-on-error/,
  ],
  [
    'a failed build check is waved through by a string (continue-on-error: a string)',
    '      - name: Verify every image was built on main by its own workflow\n',
    '      - name: Verify every image was built on main by its own workflow\n        continue-on-error: "true"\n',
    /continue-on-error/,
  ],
  [
    'the build check step is skipped by a condition (if: false)',
    '      - name: Verify every image was built on main by its own workflow\n',
    '      - name: Verify every image was built on main by its own workflow\n        if: false\n',
    /must not carry an if/,
  ],
  [
    'the build check step is skipped by an expression (if: an expression)',
    '      - name: Verify every image was built on main by its own workflow\n',
    '      - name: Verify every image was built on main by its own workflow\n        if: ${{ github.event_name != "workflow_dispatch" }}\n',
    /must not carry an if/,
  ],
  [
    'the accept job may fail without failing the run (continue-on-error at the job)',
    '    timeout-minutes: 15\n',
    '    timeout-minutes: 15\n    continue-on-error: true\n',
    /accept job must not set continue-on-error/,
  ],
  [
    'a push starts it',
    'on:\n  workflow_dispatch:',
    'on:\n  push:\n  workflow_dispatch:',
    /by hand only/,
  ],
  [
    'a schedule starts it',
    'on:\n  workflow_dispatch:',
    'on:\n  schedule:\n  workflow_dispatch:',
    /by hand only/,
  ],
  [
    'the default token holds a grant',
    'permissions: {}',
    'permissions:\n  contents: read',
    /must hold nothing/,
  ],
  [
    'a job can write contents',
    '    permissions:\n      contents: read\n    outputs:',
    '    permissions:\n      contents: write\n    outputs:',
    /write grant/,
  ],
  [
    'a job can mint an identity token',
    '      attestations: read\n',
    '      attestations: read\n      id-token: write\n',
    /write grant/,
  ],
  [
    'a second run cancels the first',
    'cancel-in-progress: false',
    'cancel-in-progress: true',
    /never cancel/,
  ],
  [
    'the accept job runs from any ref',
    '"$GITHUB_REF" != "refs/heads/main"',
    '"$GITHUB_REF" != "refs/heads/x"',
    /accept must refuse any ref/,
  ],
  [
    'a checkout keeps its token',
    'persist-credentials: false',
    'persist-credentials: true',
    /keep its token/,
  ],
  [
    'the publish job reads the signing key too',
    '          OBJECT_KEY: ${{ needs.sign.outputs.object-key }}\n        run: |\n          case',
    '          OBJECT_KEY: ${{ needs.sign.outputs.object-key }}\n          K: ${{ secrets.RELEASE_RECORD_SIGNING_KEY }}\n        run: |\n          case',
    /signing key must be read in the sign job/,
  ],
  [
    'the sign job reads the bucket key too',
    '          RELEASE_RECORD_SIGNING_KEY: ${{ secrets.RELEASE_RECORD_SIGNING_KEY }}\n',
    '          RELEASE_RECORD_SIGNING_KEY: ${{ secrets.RELEASE_RECORD_SIGNING_KEY }}\n          X: ${{ secrets.RELEASE_RECORD_S3_ACCESS_KEY_ID }}\n',
    /must be read in the publish job/,
  ],
  [
    'the accept job reads a secret',
    '          GH_TOKEN: ${{ github.token }}',
    '          GH_TOKEN: ${{ secrets.OTHER }}',
    /no secret but/,
  ],
  [
    'the sign job loses its environment',
    'environment: release-record-signing\n',
    '',
    /own environment/,
  ],
  [
    'the publish job loses its environment',
    '    needs: [accept, sign]\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    environment: release-record-publish\n',
    '    needs: [accept, sign]\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n',
    /own environment/,
  ],
  [
    'the sign job installs a package',
    '          node services/release-record/src/cli.ts sign \\\n',
    '          pnpm install\n          node services/release-record/src/cli.ts sign \\\n',
    /install nothing/,
  ],
  [
    'the sign job reaches the bucket',
    '          node services/release-record/src/cli.ts sign \\\n',
    '          aws s3 ls\n          node services/release-record/src/cli.ts sign \\\n',
    /not reach the bucket/,
  ],
  ['the accept job stops requiring the fast path', 'route=fast-path', 'route=consent', /fast path/],
  [
    'the proof-only publish goes on after a failed offline check',
    '> "$RUNNER_TEMP/proof-plan.tsv"\n',
    '> "$RUNNER_TEMP/proof-plan.tsv" || true\n',
    /stop on a failed offline check/,
  ],
  [
    'proof-publish drops its main refusal',
    proofPublishText,
    proofPublishText.replace('"$GITHUB_REF" != "refs/heads/main"', '"$GITHUB_REF" != "refs/heads/x"'),
    /proof-publish must refuse any ref other than main/,
  ],
  [
    'proof-accept drops its main refusal',
    proofAcceptText,
    proofAcceptText.replace('"$GITHUB_REF" != "refs/heads/main"', '"$GITHUB_REF" != "refs/heads/x"'),
    /proof-accept must refuse any ref other than main/,
  ],
  [
    'proof-accept sets continue-on-error on its job',
    proofAcceptText,
    proofAcceptText.replace('    timeout-minutes: 15\n', '    timeout-minutes: 15\n    continue-on-error: true\n'),
    /proof-accept job must not set continue-on-error/,
  ],
  [
    'proof-publish writes even when the release record check fails',
    proofPublishText,
    proofPublishText.replace(
      '--endpoint "$S3_ENDPOINT" --bucket "$S3_BUCKET" "${args[@]}"\n',
      '--endpoint "$S3_ENDPOINT" --bucket "$S3_BUCKET" "${args[@]}" || true\n'
    ),
    /release record check may not be softened/,
  ],
  [
    'proof-accept reads the image config without the version check',
    proofAcceptText,
    proofAcceptText.replace('config-check --ghost-version', 'true --ghost-version'),
    /check the image config version before it keeps/,
  ],
  [
    'the proof-only publish job holds a permission the record publish job does not',
    '    needs: proof-accept\n    if: ${{ inputs.store-proof }}\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    environment: release-record-publish\n    permissions:\n      contents: read\n',
    '    needs: proof-accept\n    if: ${{ inputs.store-proof }}\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    environment: release-record-publish\n    permissions:\n      contents: read\n      id-token: write\n',
    /same permissions as the publish job/,
  ],
  [
    'the proof-only path signs',
    '          python3 services/release-record/attestation/offline_bundle.py publish \\\n            --plan "$RUNNER_TEMP/proof-plan.tsv"',
    '          node services/release-record/src/cli.ts sign --image x\n          python3 services/release-record/attestation/offline_bundle.py publish \\\n            --plan "$RUNNER_TEMP/proof-plan.tsv"',
    /must not sign/,
  ],
  [
    'the proof-only path skips the build check',
    proofAcceptText,
    proofAcceptText.replace(proofBuildLine, proofBuildLine.replace(/\n$/, ' || true\n')),
    /built on main before it fetches/,
  ],
  [
    'the proof-only build job reads the bucket key',
    proofAcceptText,
    proofAcceptText.replace(
      '    permissions:\n      contents: read\n      packages: read\n',
      '    env:\n      K: ${{ secrets.RELEASE_RECORD_S3_SECRET_ACCESS_KEY }}\n    permissions:\n      contents: read\n      packages: read\n'
    ),
    /must be read in the publish job/,
  ],
  [
    'the record path runs in proof-only mode too',
    '    if: ${{ !inputs.store-proof }}\n',
    '',
    /must not run in proof-only mode/,
  ],
  [
    'the accept job names another signer',
    'promote-candidate.yml \\',
    'build.yml \\',
    /against the promote workflow/,
  ],
  [
    'the record is written before it is verified',
    '          node services/release-record/src/cli.ts verify --file "$file" --object-key "$OBJECT_KEY"',
    '          true',
    /verified before it is written/,
  ],
  [
    'the reader check drops the object name',
    ' --object-key "$OBJECT_KEY"\n',
    '\n',
    /name the object key/,
  ],
  [
    'the write is not limited to the folder',
    '            release-records/v1/*.json) ;;',
    '            *.json) ;;',
    /under release-records\/v1\//,
  ],
  [
    'an input is spliced into a script',
    '          test -n "$tenant" ||',
    '          echo ${{ inputs.images }}\n          test -n "$tenant" ||',
    /input is used outside|splice an expression/,
  ],
  [
    'an action is pinned by tag',
    'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
    'actions/upload-artifact@v7',
    /not pinned by SHA/,
  ],
];

for (const [name, from, to, expected] of sabotage) {
  test(`refuses a copy where ${name}`, () => {
    const found = problems(swap(text, from, to));
    assert.ok(
      found.some((p) => expected.test(p)),
      `expected a problem matching ${expected}, got ${JSON.stringify(found)}`
    );
  });
}

// The build check run for real: the accept job's own script, from the workflow text, with a stub
// `gh` that refuses the digests it is told to and records every image it was asked about. This
// shows a pair nothing attested is refused, whatever the text looks like.
const GOOD = `sha256:${'a'.repeat(64)}`;
const GOOD_EXTRA = `sha256:${'b'.repeat(64)}`;
const UNATTESTED = `sha256:${'c'.repeat(64)}`;

function buildCheckScript(workflow: string): string {
  const step = jobBlock(workflow, 'accept')
    .split('      - name: ')
    .find((block) => block.startsWith('Verify every image was built on main'));
  assert.ok(step, 'accept has the build check step');
  const body = step.match(/ {8}run: \|\n((?: {10}.*\n|\n)*)/)?.[1];
  assert.ok(body, 'the build check step has a script');
  return body.replace(/^ {10}/gm, '');
}

function runBuildCheck(workflow: string, images: string, unattested: readonly string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-record-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(dir, 'asked.txt');
    fs.writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh
echo "$3 $*" >> "${log}"
for bad in ${unattested.join(' ')}; do
  case "$3" in *"@$bad") exit 1 ;; esac
done
exit 0
`,
      { mode: 0o755 }
    );
    const result = spawnSync('bash', ['-c', buildCheckScript(workflow)], {
      cwd: path.join(import.meta.dirname),
      env: { PATH: `${bin}:${process.env['PATH'] ?? ''}`, GH_TOKEN: 'x', IMAGES: images },
      encoding: 'utf-8',
    });
    const asked = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n') : [];
    return { status: result.status, asked, stderr: `${result.stdout}${result.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a record naming only attested images passes the build check, each one asked about', () => {
  const run = runBuildCheck(text, `ghost-tenant=${GOOD} portal-apps=${GOOD_EXTRA}`, []);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.asked.length, 2);
  assert.ok(run.asked[0]?.startsWith(`oci://ghcr.io/branchleft/ghost-tenant@${GOOD} `));
  assert.ok(run.asked[1]?.includes(`oci://ghcr.io/branchleft/portal-apps@${GOOD_EXTRA} `));
  assert.ok(run.asked[1]?.includes('workflows/portal-apps-image.yml'));
});

test('an extra pair nothing attested is refused', () => {
  const run = runBuildCheck(text, `ghost-tenant=${GOOD} portal-apps=${UNATTESTED}`, [UNATTESTED]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /no valid attestation for ghcr\.io\/branchleft\/portal-apps@/);
});

test('an extra pair whose name has no known build workflow is refused, and gh is never asked', () => {
  const run = runBuildCheck(text, `ghost-tenant=${GOOD} mystery=${GOOD_EXTRA}`, []);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /no build workflow is known for image mystery/);
  assert.ok(!run.asked.some((line) => line.includes('mystery')));
});

test('an unattested tenant image is refused', () => {
  const run = runBuildCheck(text, `ghost-tenant=${UNATTESTED}`, [UNATTESTED]);
  assert.notEqual(run.status, 0);
});

// Without the check the dispatch is accepted: each copy lets its own bad pair through, which is
// what the refusals above exist to catch.
for (const [name, from, to, images, unattested] of [
  [
    'the loop skips every pair but the tenant image',
    '            name="${entry%%=*}"',
    '            case "$entry" in ghost-tenant=*) ;; *) continue ;; esac\n            name="${entry%%=*}"',
    `ghost-tenant=${GOOD} portal-apps=${UNATTESTED}`,
    [UNATTESTED],
  ],
  [
    'the verification is softened',
    '"branchLeft/ghost-platform/.github/workflows/$workflow"\n',
    '"branchLeft/ghost-platform/.github/workflows/$workflow" || true\n',
    `ghost-tenant=${GOOD} portal-apps=${UNATTESTED}`,
    [UNATTESTED],
  ],
  [
    'an unknown name is verified against the tenant workflow',
    '*) echo "::error::no build workflow is known for image $name, so it cannot be verified"; exit 1 ;;',
    '*) workflow=registry-push.yml ;;',
    `ghost-tenant=${GOOD} mystery=${GOOD_EXTRA}`,
    [],
  ],
] as const) {
  test(`the build check is red without it: ${name}`, () => {
    const run = runBuildCheck(swap(text, from, to), images, unattested);
    assert.equal(run.status, 0, 'the sabotaged copy accepts the bad pair');
  });
}
