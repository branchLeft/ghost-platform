// The provisioning-controller release bundle is the file the provisioning_controller_host
// role pins by digest. These checks pin what a mistake there would silently break: the
// workflow runs on its own tag and no other, the job that runs install scripts holds no
// release grant and the job that releases holds nothing else, the job that reads GitHub
// Packages says so (the failure of ring-controller-bundle.yml on its first tag), the
// attestation is the reviewed action, the bundle is packed twice and the two must match
// before anything is signed, and the release is created with --verify-tag and never replaced.
// Each case that breaks one property in a copy of the real text requires the check to see it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  globToRegex,
  jobBlock,
  swap,
  tagPatterns,
  uncommented,
} from './test-support/workflow-text.ts';

const text = uncommented('provisioning-controller-bundle.yml');

const ATTEST =
  /uses: branchLeft\/github-workflows\/\.github\/actions\/attest-npm-tarball@97d842affb6ca6a556cc727d1a56dcac15db76af # github-workflows#138/;
const SIGNER =
  /signer-workflow: branchLeft\/ghost-platform\/\.github\/workflows\/provisioning-controller-bundle\.yml/;

// Each way the workflow can drift, as a named problem; none for a sound one.
export function problems(workflow: string): string[] {
  const found: string[] = [];
  const bundle = jobBlock(workflow, 'bundle');
  const release = jobBlock(workflow, 'release');
  const head = workflow.slice(0, workflow.indexOf('\njobs:'));
  if (!/^permissions: \{\}$/m.test(head)) found.push('the workflow must start with no permissions');
  if (/^ {2}(workflow_dispatch|pull_request|schedule):/m.test(head)) {
    found.push('the workflow must run on its tag alone');
  }
  for (const grant of [
    'contents: read',
    'packages: read',
    'id-token: write',
    'attestations: write',
  ]) {
    if (!new RegExp(`^ {6}${grant}$`, 'm').test(bundle)) found.push(`bundle must hold ${grant}`);
  }
  if (/contents: write/.test(bundle)) found.push('bundle must not hold contents: write');
  if (!/^ {6}contents: write$/m.test(release)) found.push('release must hold contents: write');
  if (/id-token|attestations: write|packages:/.test(release)) {
    found.push('release must hold no signing or package grant');
  }
  if (!/--verify-tag/.test(release) || !/--latest=false/.test(release)) {
    found.push('release must be created with --verify-tag and --latest=false');
  }
  if (/--clobber|gh release (upload|edit|delete)/.test(workflow)) {
    found.push('a release must never be replaced');
  }
  if (/\.tar\.gz/.test(workflow)) found.push('the bundle name ends in .tgz, never .tar.gz');
  const cmpAt = bundle.indexOf('cmp "');
  const attestAt = bundle.indexOf('- name: Attest the bundle');
  if (cmpAt === -1 || attestAt === -1 || cmpAt > attestAt) {
    found.push('the two packs must be compared before the bundle is attested');
  }
  if (!/--node-modules "\$\{RUNNER_TEMP\}\/prod\/node_modules"/.test(bundle)) {
    found.push('the packer must be given the flat production dependencies');
  }
  if (!/--config\.node-linker=hoisted/.test(bundle)) {
    found.push('the production install must lay out real files, not links');
  }
  if (!/--prod --frozen-lockfile/.test(bundle)) found.push('the production install must be frozen');
  if (!/^ {10}cache: ''$/m.test(bundle)) {
    found.push('a release build must not restore a package cache');
  }
  if (!/persist-credentials: false/.test(bundle)) found.push('checkout must not keep its token');
  for (const use of workflow.matchAll(/uses: (\S+)/g)) {
    const ref = use[1] ?? '';
    if (!ref.startsWith('./') && !/@[0-9a-f]{40}$/.test(ref)) {
      found.push(`${ref} is not pinned by SHA`);
    }
  }
  if (!ATTEST.test(bundle) || /actions\/attest-build-provenance@/.test(workflow)) {
    found.push(
      'the attestation must be the shared attest-npm-tarball action at its pinned release'
    );
  }
  if (!SIGNER.test(bundle)) found.push('the attestation must name this workflow as the signer');
  if (!/gh attestation verify/.test(release) || !/sha256sum --check --strict/.test(release)) {
    found.push('release must check the digest and the attestation again');
  }
  const names = [...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
  if (names.some((n) => n !== 'GITHUB_TOKEN')) found.push('no secret but the run token');
  return found;
}

test('the real workflow has no problem', () => {
  assert.deepEqual(problems(text), []);
});

test('runs on the provisioning-controller tag and no other', () => {
  assert.equal(tagPatterns(text).length, 1);
  const re = globToRegex(tagPatterns(text)[0] ?? '');
  assert.ok(re.test('provisioning-controller-v0.1.0'));
  assert.ok(!re.test('ring-controller-v0.1.0'));
  assert.ok(!re.test('provisioning-controller-v0.1'));
  assert.ok(!re.test('provisioning-controller-v0.1.0-rc1'));
});

// [what breaks, text to find, its replacement, the problem that must be named]
const sabotage: ReadonlyArray<readonly [string, string, string, RegExp]> = [
  ['the packages grant is dropped', '      packages: read\n', '', /packages: read/],
  [
    'the release grant moves to the build job',
    '      contents: read\n      packages: read',
    '      contents: write\n      packages: read',
    /bundle must not hold contents: write/,
  ],
  [
    'the signing grant moves to the release job',
    '      contents: write\n      attestations: read',
    '      contents: write\n      id-token: write',
    /no signing or package grant/,
  ],
  ['the release can replace one', '--verify-tag', '--verify-tag --clobber', /never be replaced/],
  ['the release is not tag-checked', '            --verify-tag \\\n', '', /--verify-tag/],
  [
    'the compare moves after the attestation',
    'cmp "${RUNNER_TEMP}/bundle-a',
    'true "${RUNNER_TEMP}/bundle-a',
    /compared before/,
  ],
  [
    'the production install lays out links',
    ' --config.node-linker=hoisted',
    '',
    /real files, not links/,
  ],
  ['the production install is not frozen', '--prod --frozen-lockfile', '--prod', /must be frozen/],
  ['the build restores a cache', "          cache: ''\n", '', /package cache/],
  [
    'an action is pinned by tag',
    'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
    'actions/upload-artifact@v7',
    /not pinned by SHA/,
  ],
  ['a manual run is allowed', 'on:\n  push:', 'on:\n  workflow_dispatch:\n  push:', /tag alone/],
  ['the release skips its digest check', 'sha256sum --check --strict', 'true', /again/],
  [
    'another secret is read',
    'secrets.GITHUB_TOKEN',
    'secrets.OTHER',
    /no secret but the run token/,
  ],
  [
    'the tarball is named .tar.gz',
    'name="provisioning-controller-bundle-${VERSION}.tgz"\n          cd',
    'name="provisioning-controller-bundle-${VERSION}.tar.gz"\n          cd',
    /never .tar.gz/,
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
