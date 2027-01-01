// The mirror workflow is the one job that writes third-party images into our
// registry. These checks pin what a mistake there would silently widen: the
// token it runs with, the absence of any stored credential or Docker Hub
// login, the pinned and checksum-verified copy tool, and the fact that it
// never runs on a pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const WORKFLOWS = path.join(import.meta.dirname, '..', '..', '.github', 'workflows');

function uncommented(file) {
  return fs.readFileSync(path.join(WORKFLOWS, file), 'utf-8').replace(/^[ \t]*#.*$/gm, '');
}

const mirror = uncommented('image-mirror.yml');
const ci = uncommented('image-mirror-ci.yml');

test('runs on push to main and by hand, never on a pull request', () => {
  assert.match(mirror, /on:\n {2}push:\n {4}branches: \[main\]/);
  assert.match(mirror, /workflow_dispatch:/);
  assert.doesNotMatch(mirror, /pull_request/);
});

const planAndBelow = mirror.slice(mirror.indexOf('\n  plan:\n'));
const attestBlock = mirror.slice(mirror.indexOf('\n  attest:\n'));

test('packages write is held only by the mirror job and the attest job, which also signs', () => {
  assert.match(mirror, /permissions:\n {2}contents: read\n {2}packages: write\n/);
  assert.equal((mirror.match(/packages: write/g) || []).length, 2);
  assert.doesNotMatch(ci, /packages:\s*write/);
  assert.doesNotMatch(
    mirror.slice(0, mirror.indexOf('\n  plan:\n')),
    /(id-token|attestations): write/
  );
  assert.match(
    attestBlock,
    /permissions:\n {6}contents: read\n {6}id-token: write\n {6}attestations: write\n {6}packages: write\n/
  );
  assert.doesNotMatch(mirror, /(actions|pull-requests): write/);
});

test('the attest job logs in to the registry before the shared action reads the bundle back', () => {
  const login = attestBlock.indexOf('crane auth login ghcr.io');
  const attest = attestBlock.indexOf('attest-and-verify-image@');
  assert.ok(login > -1 && attest > login);
});

test('attests only after the mirror job verifies, one subject per listed digest', () => {
  assert.match(planAndBelow, /plan:\n {4}name: [^\n]*\n {4}needs: mirror\n/);
  assert.match(attestBlock, /needs: \[plan, mirror\]/);
  assert.match(
    attestBlock,
    /image: ghcr\.io\/branchleft\/mirror-private2\/\$\{\{ matrix\.subject\.name \}\}/
  );
  assert.match(attestBlock, /digest: \$\{\{ matrix\.subject\.digest \}\}/);
  assert.match(
    attestBlock,
    /signer-workflow: branchLeft\/ghost-platform\/\.github\/workflows\/image-mirror\.yml/
  );
  assert.match(attestBlock, /repo: branchLeft\/ghost-platform\n/);
  assert.match(
    planAndBelow,
    /jq -c --argjson derived "\$derived" '\(\[\.images\[\] \| \{name, digest\}\] \+ \$derived\) \| unique_by\(\.digest\)' \.github\/image-mirror\/images\.json/
  );
});

test('only a verified image is left out, and the switch restores attest-everything', () => {
  assert.match(mirror, /^env:\n(?:\s*\n)* {2}ATTEST_ONLY_MISSING: '(true|false)'$/m);
  assert.match(
    planAndBelow,
    /if \[ "\$ATTEST_ONLY_MISSING" = "true" \]; then\n +subjects="\$\(python3 scripts\/unattested_subjects\.py <<< "\$subjects"\)"\n +fi\n/
  );
  assert.match(attestBlock, /\n {4}if: needs\.plan\.outputs\.subjects != '\[\]'\n/);
  const planBlock = planAndBelow.slice(0, planAndBelow.indexOf('\n  attest:\n'));
  assert.match(planBlock, /packages: read\n {6}attestations: read\n/);
  assert.doesNotMatch(planBlock, /(packages|attestations|id-token): write/);
});

test('the shared attest-and-verify action is pinned by full commit SHA, and no direct attest action', () => {
  assert.match(
    attestBlock,
    /uses: branchLeft\/github-workflows\/\.github\/actions\/attest-and-verify-image@[0-9a-f]{40}\b/
  );
  assert.doesNotMatch(attestBlock, /actions\/attest-build-provenance/);
});

test('uses only the run token: no stored secret and no Docker Hub login', () => {
  const secrets = [...mirror.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]);
  assert.ok(secrets.length > 0);
  assert.ok(
    secrets.every((name) => name === 'GITHUB_TOKEN'),
    `unexpected secret: ${secrets}`
  );
  assert.doesNotMatch(mirror, /docker\.io|index\.docker\.io|DOCKERHUB|docker\/login-action/i);
  assert.doesNotMatch(mirror, /docker login/);
});

test('crane is pinned by release and verified by sha256 before it runs', () => {
  assert.match(mirror, /CRANE_VERSION: v\d+\.\d+\.\d+/);
  assert.match(mirror, /CRANE_SHA256: [0-9a-f]{64}\b/);
  const check = mirror.indexOf('sha256sum --check --strict');
  const extract = mirror.indexOf('tar -xzf');
  const login = mirror.indexOf('crane auth login');
  assert.ok(check > -1 && extract > check && login > extract);
});

test('the token reaches the login through the environment, not an expression in run', () => {
  assert.match(mirror, /REGISTRY_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  const run = mirror.match(/crane auth login[^\n]*/)[0];
  assert.doesNotMatch(run, /\$\{\{/);
  assert.match(run, /--password-stdin/);
});

test('the guard CI is credential-free and runs the guard, its self-test and the dry run', () => {
  assert.match(ci, /permissions:\n {2}contents: read\n/);
  assert.match(ci, /--self-test/);
  assert.match(ci, /assert-image-refs-on-mirror\.py --mode "\$GUARD_MODE"/);
  assert.match(ci, /mirror-images\.py --dry-run/);
  assert.match(ci, /GUARD_MODE: (warn|enforce)\b/);
});
