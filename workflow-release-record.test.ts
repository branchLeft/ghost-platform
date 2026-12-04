// The release record workflow writes the record the ring controller takes a release from, so a
// mistake in it is a forged or missing release. These checks pin what must not drift: it runs by
// hand from main only; the signing key reaches the signing job alone and the bucket key reaches
// the publish job alone, so no job can both sign and write; neither of those two installs
// anything; a record or a hold is verified as the reader will read it before it is written; only
// the route the attestation names is accepted, and it is one of two (a release on the fast path, a
// consent hold on the consent route, signed by its own command and never written beside a
// release); the key written to is under the one folder the bucket key may write to; no
// input is spliced into a script; every action is pinned by SHA. Each case that breaks one
// property in a copy of the real text requires the check to see it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

// Each way the workflow can drift, as a named problem; none for a sound one.
export function problems(workflow: string): string[] {
  const found: string[] = [];
  const accept = jobBlock(workflow, 'accept');
  const sign = jobBlock(workflow, 'sign');
  const publish = jobBlock(workflow, 'publish');

  if (triggers(workflow).join() !== 'workflow_dispatch') {
    found.push('it must run by hand only: workflow_dispatch and no other trigger');
  }
  if (!/^permissions: \{\}$/m.test(workflow)) found.push('the default token must hold nothing');
  // The route is a choice of two and reaches the scripts only through the top-level env.
  if (
    !/^ {6}route:\n {8}description: .*\n {8}required: true\n {8}type: choice\n {8}options:\n {10}- fast-path\n {10}- consent\n(?! {10}-)/m.test(
      workflow
    )
  ) {
    found.push('the route input must be a required choice of fast-path and consent');
  }
  if (!/^ {2}ROUTE: \$\{\{ inputs\.route \}\}$/m.test(workflow)) {
    found.push('the route must reach the jobs through the top-level env ROUTE');
  }
  if (!/case "\$ROUTE" in fast-path\|consent\) ;; \*\) echo/.test(accept)) {
    found.push('accept must refuse a route that is not fast-path or consent');
  }
  if (/(id-token|attestations|packages|contents): write/.test(workflow)) {
    found.push('no job may hold a write grant: the record is written with the bucket key');
  }
  if (!/cancel-in-progress: false/.test(workflow)) {
    found.push('a second dispatch must never cancel a run midway through writing');
  }
  for (const [name, job] of [
    ['accept', accept],
    ['sign', sign],
    ['publish', publish],
  ] as const) {
    if (!/\$GITHUB_REF" != "refs\/heads\/main"/.test(job)) {
      found.push(`${name} must refuse any ref other than main`);
    }
    if (!/persist-credentials: false/.test(job))
      found.push(`${name} checkout must not keep its token`);
  }

  // The two keys never meet.
  if (
    workflow.split(`secrets.${SIGNING_SECRET}`).length !== 2 ||
    !sign.includes(`secrets.${SIGNING_SECRET}`)
  ) {
    found.push('the signing key must be read in the sign job and nowhere else');
  }
  for (const name of BUCKET_SECRETS) {
    if (workflow.split(`secrets.${name}`).length !== 2 || !publish.includes(`secrets.${name}`)) {
      found.push(`${name} must be read in the publish job and nowhere else`);
    }
  }
  const names = [...workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1] ?? '');
  if (names.some((n) => n !== SIGNING_SECRET && !BUCKET_SECRETS.includes(n))) {
    found.push('no secret but the signing key and the bucket key');
  }
  if (/secrets\./.test(accept)) found.push('accept holds no secret');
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
  ] as const) {
    if (/\b(pnpm|npm|npx|yarn|pip)\b/.test(job)) found.push(`${name} must install nothing`);
  }
  if (!/node services\/release-record\/src\/cli\.ts sign\b/.test(sign)) {
    found.push('sign must run the package command line');
  }
  // A consent hold is signed by its own command and a release by the other, chosen by the route.
  if (
    !/if \[ "\$ROUTE" = "consent" \]; then\n {12}node services\/release-record\/src\/cli\.ts sign-hold \\\n[^]*?\n {10}else\n {12}node services\/release-record\/src\/cli\.ts sign \\\n/.test(
      sign
    )
  ) {
    found.push('sign must sign a hold with sign-hold on the consent route and a release with sign');
  }
  if (/\baws\b/.test(sign)) found.push('sign must not reach the bucket');
  if (/cli\.ts sign\b/.test(publish)) found.push('publish must not sign');

  // Accepted means attested on the route named, for this version, by the promote workflow.
  if (
    !/signer-workflow branchLeft\/ghost-platform\/\.github\/workflows\/promote-candidate\.yml/.test(
      accept
    )
  ) {
    found.push('accept must verify the promotion attestation against the promote workflow');
  }
  // The tenant image is one registry-push.yml built on main, checked before the promotion read:
  // its tag can be moved by any run holding packages: write.
  const built = accept.search(
    /^ {10}sh scripts\/verify-image-attestation\.sh "\$IMAGE@\$tenant" branchLeft\/ghost-platform branchLeft\/ghost-platform\/\.github\/workflows\/registry-push\.yml$/m
  );
  const promoted = accept.indexOf('node promote/verify-promotion.mjs');
  if (built === -1 || promoted === -1 || built > promoted) {
    found.push('accept must verify the tenant image was built on main by registry-push.yml first');
  }
  if (!/grep -Fxq "VERIFIED \$IMAGE@\$tenant route=\$ROUTE"/.test(accept)) {
    found.push('accept must require the route it was told, exactly');
  }

  // The record is checked as the reader will read it, then written under the one folder.
  if (
    !/if \[ "\$ROUTE" = "consent" \]; then\n {12}node services\/release-record\/src\/cli\.ts verify-hold --file "\$file" --object-key "\$OBJECT_KEY"\n {10}else\n {12}node services\/release-record\/src\/cli\.ts verify --file "\$file" --object-key "\$OBJECT_KEY"\n {10}fi/.test(
      publish
    )
  ) {
    found.push('publish must verify a hold with verify-hold and a release with verify');
  }
  const verify = publish.indexOf('cli.ts verify');
  const put = publish.indexOf('aws s3api put-object');
  if (verify === -1 || put === -1 || verify > put) {
    found.push('the record must be verified before it is written');
  }
  const readerCalls = publish.split('\n').filter((line) => /cli\.ts verify/.test(line));
  if (
    readerCalls.length !== 2 ||
    readerCalls.some((line) => !/--object-key "\$OBJECT_KEY"/.test(line))
  ) {
    found.push('every reader check must name the object key');
  }
  if (!/ {12}fast-path:release-records\/v1\/\*\.json\) ;;/.test(publish)) {
    found.push('the object key must be checked to be under release-records/v1/ before the write');
  }
  // A release is never written under the consent folder, and a hold nowhere else.
  if (
    !/ {12}fast-path:release-records\/v1\/consent\/\*\) echo .*exit 1 ;;\n {12}fast-path:/.test(
      publish
    )
  ) {
    found.push('a release must be refused under the consent folder, before the release pattern');
  }
  if (
    !/ {12}consent:release-records\/v1\/consent\/\*\.json\) ;;\n {12}\*\) echo .*exit 1 ;;/.test(
      publish
    )
  ) {
    found.push('a hold may be written under release-records/v1/consent/ and nowhere else');
  }
  if (!/case "\$ROUTE:\$OBJECT_KEY" in/.test(publish)) {
    found.push('the object key must be checked together with the route');
  }
  if (!/--key "\$OBJECT_KEY"/.test(publish))
    found.push('the write must use the verified object key');

  // No input or output is spliced into a script.
  for (const line of workflow.split('\n')) {
    if (
      /\$\{\{\s*inputs\./.test(line) &&
      !/^ {2}[A-Z_]+: |^ {2}group: /.test(line) &&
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
  assert.match(jobBlock(text, 'publish'), /\n {4}needs: sign\n/);
});

// [what breaks, text to find, its replacement, the problem that must be named]
const sabotage: ReadonlyArray<readonly [string, string, string, RegExp]> = [
  [
    'the accept job takes a tenant image it did not see built on main',
    '          sh scripts/verify-image-attestation.sh "$IMAGE@$tenant" branchLeft/ghost-platform branchLeft/ghost-platform/.github/workflows/registry-push.yml\n',
    '',
    /built on main by registry-push\.yml/,
  ],
  [
    'the accept job takes a build attestation from another workflow',
    'branchLeft/ghost-platform/.github/workflows/registry-push.yml\n',
    'branchLeft/ghost-platform/.github/workflows/build.yml\n',
    /built on main by registry-push\.yml/,
  ],
  [
    'the accept job softens the build check',
    'workflows/registry-push.yml\n',
    'workflows/registry-push.yml || true\n',
    /built on main by registry-push\.yml/,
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
    'environment: release-record-publish\n',
    '',
    /own environment/,
  ],
  [
    'the sign job installs a package',
    '          args=()\n',
    '          pnpm install\n          args=()\n',
    /install nothing/,
  ],
  [
    'the sign job reaches the bucket',
    '          args=()\n',
    '          aws s3 ls\n          args=()\n',
    /not reach the bucket/,
  ],
  [
    'the accept job takes whichever route the attestation names',
    'grep -Fxq "VERIFIED $IMAGE@$tenant route=$ROUTE"',
    'grep -Fq "VERIFIED $IMAGE@$tenant"',
    /require the route it was told/,
  ],
  [
    'the accept job takes a route that is neither',
    'case "$ROUTE" in fast-path|consent) ;; *) echo',
    'case "$ROUTE" in *) ;; *) echo',
    /neither|not fast-path or consent/,
  ],
  [
    'the route is another trigger-time input spliced into a script',
    '          case "$ROUTE" in',
    '          echo ${{ inputs.route }}\n          case "$ROUTE" in',
    /input is used outside|splice an expression/,
  ],
  [
    'the route input accepts any text',
    '        type: choice\n        options:\n          - fast-path\n          - consent\n',
    '        type: string\n',
    /required choice of fast-path and consent/,
  ],
  [
    'a hold is signed with the release command',
    'sign-hold \\',
    'sign \\',
    /sign a hold with sign-hold/,
  ],
  [
    'a hold is verified as a release',
    'cli.ts verify-hold --file',
    'cli.ts verify --file',
    /verify a hold with verify-hold/,
  ],
  [
    'a release may be written under the consent folder',
    '            fast-path:release-records/v1/consent/*) echo "::error::a release is never written under the consent folder"; exit 1 ;;\n',
    '',
    /refused under the consent folder/,
  ],
  [
    'a hold may be written beside the releases',
    '            consent:release-records/v1/consent/*.json) ;;',
    '            consent:release-records/v1/*.json) ;;',
    /nowhere else/,
  ],
  [
    'the accept job names another signer',
    'promote-candidate.yml \\',
    'build.yml \\',
    /against the promote workflow/,
  ],
  [
    'the record is written before it is verified',
    '          if [ "$ROUTE" = "consent" ]; then\n            node services/release-record/src/cli.ts verify-hold --file "$file" --object-key "$OBJECT_KEY"\n          else\n            node services/release-record/src/cli.ts verify --file "$file" --object-key "$OBJECT_KEY"\n          fi',
    '          true',
    /verified before it is written/,
  ],
  [
    'the reader check drops the object name',
    'verify --file "$file" --object-key "$OBJECT_KEY"\n',
    'verify --file "$file"\n',
    /name the object key/,
  ],
  [
    'the write is not limited to the folder',
    '            fast-path:release-records/v1/*.json) ;;',
    '            fast-path:*.json) ;;',
    /under release-records\/v1\//,
  ],
  [
    'the object key is checked without the route',
    'case "$ROUTE:$OBJECT_KEY" in',
    'case "$OBJECT_KEY" in',
    /checked together with the route/,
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
