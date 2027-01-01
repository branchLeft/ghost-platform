// Two checks over the same fenced runbook blocks: an unresolved,
// address-shaped placeholder, and a committed literal for a specific known
// fixed host. See runbook-literal-placeholders.md for what each matches and
// why, and why both are deliberately narrower than a blanket `<...>` or
// IPv4-shaped scan.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const RUNBOOK_PATHS = [
  'RUNBOOK-bucket-fencing.md',
  'RUNBOOK-media-backup-lifecycle.md',
  'RUNBOOK-tenant-onboarding.md',
  'db/RUNBOOK-db.md',
  'services/broker/RUNBOOK-broker-deploy.md',
];

// Fences that show what a command printed, not what to run. Any other tag,
// including none, is scanned. See runbook-literal-placeholders.md ("Which
// fences are scanned").
const DENIED_FENCE_LANGS = new Set(['text', 'txt', 'plaintext', 'output']);
const FENCE_RE = /^```([a-zA-Z0-9_-]*)\s*$/;
const PLACEHOLDER_RE = /<[^<>\n]+>/g;
const ADDRESS_WORD_RE = /(?:^|[^a-z])(?:ip|ipv4|address|addr)$/i;
// Excludes the base address of a CIDR or a `/32` (the lookahead), so this is
// disjoint from anything shaped like a subnet or a single-host mask -- a
// verification block reading real `iptables -S` output renders one back
// that way, and it is not a connection target pasted into a command.
const BARE_IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b(?!\/)/g;

// The specific, known literal values a fenced command must not carry. A
// threaded `$VARIABLE` populated by a lookup holds no such literal and is
// never flagged, by construction.
const FIXED_HOST_LITERALS = {
  edge1: '46.225.95.167',
  db1: '10.20.1.20',
  'app1-private': '10.20.1.100',
};
const FIXED_HOST_LITERAL_VALUES = new Set(Object.values(FIXED_HOST_LITERALS));

// app1's public address changes when the host is rebuilt, so it is never
// committed as a literal: a runbook resolves it at run time with
// `pulumi stack output app1PublicIpv4`. This exact wording is the one
// address-shaped placeholder addressPlaceholders does not flag. It is matched
// case-insensitively, like the rest of the scanner, and any other spelling
// stays flagged (see the exact-wording self-test), so the exemption fails
// closed for a new spelling.
const VARIABLE_PUBLIC_ADDRESS_PLACEHOLDERS = new Set(['<app1-ipv4>']);

/**
 * Split a runbook's text into fenced blocks, returning every block except
 * those whose language is in DENIED_FENCE_LANGS. Malformed input
 * (an unterminated fence) is surfaced by leaving the last block open rather
 * than silently dropping it, so a truncated file cannot pass by accident.
 */
function commandBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      if (current === null) {
        current = { lang: fenceMatch[1].toLowerCase(), lines: [] };
      } else {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    if (current !== null) {
      current.lines.push(line);
    }
  }
  if (current !== null) {
    blocks.push(current);
  }
  return blocks.filter((b) => !DENIED_FENCE_LANGS.has(b.lang));
}

/** See runbook-literal-placeholders.md ("`addressPlaceholders`"). */
function addressPlaceholders(blockText) {
  const found = [];
  let match;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(blockText)) !== null) {
    const token = match[0];
    const inner = token.slice(1, -1);
    if (
      ADDRESS_WORD_RE.test(inner) &&
      !VARIABLE_PUBLIC_ADDRESS_PLACEHOLDERS.has(token.toLowerCase())
    ) {
      found.push(token);
    }
  }
  return found;
}

/** See runbook-literal-placeholders.md ("`fixedHostLiterals`"). */
function fixedHostLiterals(blockText) {
  const found = [];
  let match;
  BARE_IPV4_RE.lastIndex = 0;
  while ((match = BARE_IPV4_RE.exec(blockText)) !== null) {
    if (FIXED_HOST_LITERAL_VALUES.has(match[0])) {
      found.push(match[0]);
    }
  }
  return found;
}

// A secret-shaped variable name -- PWD, PASSWORD, SECRET or TOKEN as a
// whole word component, matching this repo's own runbook naming
// (DB_DUMP_MYSQL_PWD, MYSQL_ROOT_PASSWORD, ...). Case-insensitive, like
// ADDRESS_WORD_RE above, for the same reason: a runbook author's casing is
// not the property this check exists to verify.
const SECRET_VAR_NAME_RE = /(?:^|_)(PWD|PASSWORD|SECRET|TOKEN)(?:_|$)/i;
// echo/printf/cat as a standalone shell word -- the three commands whose
// whole job is writing their argument straight back out, so any of them
// touching a secret expansion is a terminal echo, a redirect notwithstanding
// (a redirect is easy to add later and easy to miss on review; the safe
// shape uses a different command entirely -- `install -m 600 /dev/stdin
// <path>` is what this repo's own runbook now does instead).
const SECRET_COMMAND_RE = /(?:^|[;&|]|\s)(?:echo|printf|cat)(?:\s|$)/;
const VAR_EXPANSION_RE = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g;

/**
 * Shell line-continuation (`\` at end of line) joined back into one
 * logical line first -- the exact shape a wrapped `printf '...' \` +
 * `"$SECRET"` splits a command and its secret argument across two
 * physical lines, which a naive per-line scan would miss entirely.
 */
function joinContinuations(lines) {
  const joined = [];
  let buffer = '';
  for (const raw of lines) {
    const combined = buffer + raw;
    if (combined.endsWith('\\')) {
      buffer = combined.slice(0, -1);
    } else {
      joined.push(combined);
      buffer = '';
    }
  }
  if (buffer) joined.push(buffer);
  return joined;
}

/**
 * Splits one logical line into command segments at `&&`, `||`, `;` and
 * `|`, outside quotes -- so a secret expansion in one command (an env-var
 * assignment feeding `aws`, say) is never blamed on an unrelated `cat` of
 * a different, non-secret file later in the same compound line. Quote
 * tracking is deliberately simple (no backslash-escape handling beyond a
 * literal `\"`/`\'` immediately before the matching quote) -- enough for
 * this repo's own runbook style, not a general shell parser.
 */
function splitCommandSegments(line) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      current += ch;
      if (ch === quote && line[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === '&' || ch === '|') && line[i + 1] === ch) {
      segments.push(current);
      current = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/** See runbook-literal-placeholders.md ("`secretEchoes`"). */
function secretEchoes(blockText) {
  const found = [];
  for (const line of joinContinuations(blockText.split('\n'))) {
    for (const segment of splitCommandSegments(line)) {
      if (!SECRET_COMMAND_RE.test(segment)) continue;
      let match;
      VAR_EXPANSION_RE.lastIndex = 0;
      while ((match = VAR_EXPANSION_RE.exec(segment)) !== null) {
        if (SECRET_VAR_NAME_RE.test(match[1])) {
          found.push(segment.trim());
        }
      }
    }
  }
  return found;
}

test('no RUNBOOK-*.md fenced command block contains an unresolved address placeholder or a committed fixed-host literal', () => {
  const violations = [];
  for (const relPath of RUNBOOK_PATHS) {
    const text = readFileSync(path.join(ROOT, relPath), 'utf8');
    for (const block of commandBlocks(text)) {
      const blockText = block.lines.join('\n');
      for (const token of addressPlaceholders(blockText)) {
        violations.push(`${relPath}: unresolved placeholder ${token}`);
      }
      for (const literal of fixedHostLiterals(blockText)) {
        violations.push(`${relPath}: committed literal address ${literal}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    'found an unresolved address placeholder or a committed fixed-host literal ' +
      'in a fenced command block -- thread the value through a $VARIABLE ' +
      `populated by a lookup instead:\n${violations.join('\n')}`
  );
});

test('no RUNBOOK-*.md fenced command block echoes, printfs or cats a secret-shaped variable', () => {
  const violations = [];
  for (const relPath of RUNBOOK_PATHS) {
    const text = readFileSync(path.join(ROOT, relPath), 'utf8');
    for (const block of commandBlocks(text)) {
      const blockText = block.lines.join('\n');
      for (const line of secretEchoes(blockText)) {
        violations.push(`${relPath}: ${line}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    'found echo/printf/cat expanding a PWD/PASSWORD/SECRET/TOKEN-named variable in a ' +
      "fenced command block -- write it to a file instead, e.g. 'install -m 600 " +
      `/dev/stdin <path> <<EOF ... EOF':\n${violations.join('\n')}`
  );
});

test('every RUNBOOK-*.md this repo ships is covered by the scan above', () => {
  // A hardcoded file list is exactly the kind of thing that silently stops
  // covering what it once did -- this proves the list still matches the
  // tree rather than trusting it forever.
  const found = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (/^RUNBOOK.*\.md$/.test(entry)) {
        found.push(path.relative(ROOT, full));
      }
    }
  }
  walk(ROOT);
  assert.deepEqual(found.sort(), [...RUNBOOK_PATHS].sort());
});

// See runbook-literal-placeholders.md ("The RUNBOOK-tenant-onboarding.md
// Teardown order check").
const TEARDOWN_HEADING_RE = /^##\s+Teardown\s*$/m;
const NEXT_HEADING_RE = /^##\s+\S/m;
// The one correct stop step: `docker ps -q --filter
// label=com.docker.compose.project=<slug>` piped into `xargs -r docker
// stop` -- plain `docker`, so it never touches the Compose file at all.
const LABEL_FILTERED_STOP_RE =
  /docker\s+ps\s+-a?q\b.*--filter\s+label=com\.docker\.compose\.project=<slug>.*\|\s*xargs\s+-r\s+docker\s+stop\b/;
// The regression this check exists to catch: an ad-hoc `docker compose ...
// down` re-interpolates the whole Compose file over a bare SSH session,
// which carries none of the secrets systemd's EnvironmentFile= supplies --
// it fails before it ever reaches the Docker daemon, on every real tenant.
const COMPOSE_DOWN_RE = /docker compose\b.*\bdown\b/;
const RM_TENANT_DIR_RE = /rm\s+-rf\s+\/opt\/branchleft\/<slug>/;
const VOLUME_RM_RE = /docker volume rm\b/;
// The tenant's two content volumes are declared `external: true`
// (infra/tenant/compose.ts), so Compose never labels them -- a label filter
// against them always prints nothing, whether they are gone or still there.
// This is the regression a second review round found in the verification
// this PR added: it must be rejected outright, same treatment as the
// `docker compose ... down` regression above.
const VOLUME_LABEL_FILTER_RE =
  /docker\s+volume\s+ls\b[^\n]*--filter\s+label=com\.docker\.compose\.project=<slug>/;
// The correct form: `docker volume ls` filtered by the volumes' own exact
// names -- the same two names the removal line (`docker volume rm ...`)
// above already uses -- rather than by a label they never carry.
const VOLUME_NAME_CHECK_RE =
  /docker\s+volume\s+ls\b(?=[^\n]*name=\^ghost-<slug>-content\$)(?=[^\n]*name=\^ghost-<slug>-adapters\$)/;

/**
 * The `## Teardown` section's text, from its heading up to (but not
 * including) the next `## ` heading or end of file. Throws if the file has
 * no such heading, so a renamed section fails loudly rather than silently
 * emptying the check below.
 */
function teardownSectionText(fullText) {
  const start = fullText.search(TEARDOWN_HEADING_RE);
  assert.notEqual(start, -1, 'no "## Teardown" heading found');
  const afterHeading = fullText.slice(start + fullText.slice(start).indexOf('\n') + 1);
  const nextHeadingOffset = afterHeading.search(NEXT_HEADING_RE);
  return nextHeadingOffset === -1 ? afterHeading : afterHeading.slice(0, nextHeadingOffset);
}

/** See runbook-literal-placeholders.md ("The RUNBOOK-tenant-onboarding.md Teardown order check"). */
function teardownOrderViolations(sectionText) {
  // Comment lines (explanatory prose, including the one right beside step 2
  // that names the banned form to explain why it's banned) are not commands
  // and must not trip either detector.
  const lines = commandBlocks(sectionText)
    .flatMap((b) => b.lines)
    .filter((l) => !/^\s*#/.test(l));
  const stopIdx = lines.findIndex((l) => LABEL_FILTERED_STOP_RE.test(l));
  const composeDownIdx = lines.findIndex((l) => COMPOSE_DOWN_RE.test(l));
  const rmTenantDirIdx = lines.findIndex((l) => RM_TENANT_DIR_RE.test(l));
  const volumeRmIdx = lines.findIndex((l) => VOLUME_RM_RE.test(l));
  const violations = [];
  if (composeDownIdx !== -1) {
    violations.push(
      '`docker compose ... down` re-interpolates the Compose file and fails against ' +
        'every real tenant stack -- use the label-filtered `docker stop` pattern instead'
    );
  }
  if (stopIdx === -1) {
    violations.push('no label-filtered `docker stop` command in the Teardown section');
  }
  if (rmTenantDirIdx !== -1 && stopIdx !== -1 && stopIdx > rmTenantDirIdx) {
    violations.push(
      'the label-filtered `docker stop` must come before `rm -rf /opt/branchleft/<slug>`'
    );
  }
  if (volumeRmIdx !== -1 && stopIdx !== -1 && stopIdx > volumeRmIdx) {
    violations.push(
      'the label-filtered `docker stop` must come before `docker volume rm` ' +
        '(the containers holding the volumes must be stopped first)'
    );
  }
  if (lines.some((l) => VOLUME_LABEL_FILTER_RE.test(l))) {
    violations.push(
      "a post-removal volume check must not filter by label -- the tenant's " +
        'volumes are `external: true` and Compose never labels them, so the ' +
        'check would print "all clear" whether or not they were actually removed; ' +
        "filter by the volumes' exact name instead"
    );
  }
  if (!lines.some((l) => VOLUME_NAME_CHECK_RE.test(l))) {
    violations.push('no name-filtered check for both tenant volumes in the Teardown section');
  }
  return violations;
}

test('RUNBOOK-tenant-onboarding.md stops the containers before removing the tenant directory or its volumes', () => {
  const text = readFileSync(path.join(ROOT, 'RUNBOOK-tenant-onboarding.md'), 'utf8');
  const violations = teardownOrderViolations(teardownSectionText(text));
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('self-test: the teardown-order check rejects a docker compose ... down even in the right position', () => {
  // This is the exact regression the check exists to catch: correctly
  // ordered, but the command itself cannot succeed against a real tenant.
  const sample = [
    '```bash',
    'docker compose -p <slug> -f /opt/branchleft/<slug>/compose.yml down',
    '```',
    '',
    '```bash',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    '```',
  ].join('\n');
  const violations = teardownOrderViolations(sample);
  assert.ok(
    violations.some((v) => v.includes('docker compose ... down')),
    'expected the compose-down regression to be flagged'
  );
});

test('self-test: the teardown-order check flags a stop step placed after the removals', () => {
  const sample = [
    '```bash',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    'docker ps -q --filter label=com.docker.compose.project=<slug> | xargs -r docker stop',
    '```',
  ].join('\n');
  const violations = teardownOrderViolations(sample);
  assert.ok(violations.length > 0, 'expected the reordered sample to be flagged');
});

test('self-test: the teardown-order check flags a missing stop step', () => {
  const sample = [
    '```bash',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    '```',
  ].join('\n');
  const violations = teardownOrderViolations(sample);
  assert.ok(violations.length > 0, 'expected the missing-stop-step sample to be flagged');
});

test('self-test: the teardown-order check rejects a label-filtered volume check', () => {
  // The regression a second review round found: the tenant's volumes are
  // `external: true`, so Compose never labels them -- a label filter here
  // always prints "all clear", whether or not the volumes are actually gone.
  const sample = [
    '```bash',
    'docker ps -q --filter label=com.docker.compose.project=<slug> | xargs -r docker stop',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    'docker volume ls -q --filter label=com.docker.compose.project=<slug>',
    '```',
  ].join('\n');
  const violations = teardownOrderViolations(sample);
  assert.ok(
    violations.some((v) => v.includes('must not filter by label')),
    'expected the label-filtered volume check to be flagged'
  );
});

test('self-test: the teardown-order check flags a missing name-filtered volume check', () => {
  const sample = [
    '```bash',
    'docker ps -q --filter label=com.docker.compose.project=<slug> | xargs -r docker stop',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    '```',
  ].join('\n');
  const violations = teardownOrderViolations(sample);
  assert.ok(
    violations.some((v) => v.includes('no name-filtered check')),
    'expected the missing volume-name check to be flagged'
  );
});

test('self-test: the teardown-order check ignores a banned command only mentioned in a comment', () => {
  // The runbook's own step-2 comment names the banned form to explain why
  // it's banned -- that explanatory line must not itself be read as the
  // command.
  const sample = [
    '```bash',
    '# Not `docker compose -p <slug> -f .../compose.yml down`: see below.',
    'docker ps -q --filter label=com.docker.compose.project=<slug> | xargs -r docker stop',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    'docker volume ls -q --filter "name=^ghost-<slug>-content$" --filter "name=^ghost-<slug>-adapters$"',
    '```',
  ].join('\n');
  assert.deepEqual(teardownOrderViolations(sample), []);
});

test('self-test: the teardown-order check passes the correct order, even split across blocks', () => {
  const sample = [
    '```bash',
    'docker ps -q --filter label=com.docker.compose.project=<slug> | xargs -r docker stop',
    'docker ps -aq --filter label=com.docker.compose.project=<slug> | xargs -r docker rm',
    '```',
    '',
    'some prose in between',
    '',
    '```bash',
    'rm -rf /opt/branchleft/<slug>',
    'docker volume rm ghost-<slug>-content ghost-<slug>-adapters',
    'docker volume ls -q --filter "name=^ghost-<slug>-content$" --filter "name=^ghost-<slug>-adapters$"',
    '```',
  ].join('\n');
  assert.deepEqual(teardownOrderViolations(sample), []);
});

// Self-tests: prove the scanner still draws the distinctions it exists for,
// against synthetic input rather than today's tree, so a coincidentally
// clean tree can't hide a scanner that quietly stopped matching.

test('self-test: the scanner catches a placeholder naming a fixed host', () => {
  const sample = [
    'Some prose that never mentions a fence.',
    '',
    '```bash',
    'JUMP="ssh -i ~/.ssh/id_ed25519_hetzner -W %h:%p root@<edge1-ipv4>"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
});

test('self-test: the scanner catches an inline placeholder naming no host', () => {
  // <host-ipv4> is inline as an ssh target rather than an assignment's
  // whole value, and names no fixed host by name.
  const sample = ['```bash', 'ssh -i ~/.ssh/id_ed25519_hetzner root@<host-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<host-ipv4>']);
});

test('self-test: the scanner catches an export assignment', () => {
  const sample = ['```bash', "export HOST_IPV4=<this host's public address>", '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), [
    "<this host's public address>",
  ]);
});

test('self-test: the scanner catches a local assignment', () => {
  const sample = ['```bash', "local HOST_IPV4=<this host's public address>", '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), [
    "<this host's public address>",
  ]);
});

test('self-test: the scanner catches a quoted assignment', () => {
  // The apostrophe and spaces in the placeholder text are exactly what
  // would push an author to quote it.
  const sample = ['```bash', `HOST_IPV4="<this host's public address>"`, '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), [
    "<this host's public address>",
  ]);
});

test('self-test: the scanner catches a placeholder after a line continuation', () => {
  const sample = ['```bash', 'HOST_IPV4=\\', "  <this host's public address>", '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), [
    "<this host's public address>",
  ]);
});

test('self-test: the scanner ignores the same placeholder mentioned in prose, outside a fence', () => {
  const sample = [
    '`<edge1-ipv4>` is edge1’s public address, from the Hetzner Cloud',
    'Console -- substitute it below.',
    '',
    '```bash',
    'echo "no placeholder in this command"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves a legitimate per-invocation placeholder alone', () => {
  const sample = [
    '```bash',
    'git clone https://github.com/branchLeft/ghost-tenant-<slug>.git',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves a bare per-invocation assignment alone', () => {
  // <host> is the entire value here, but it is not address-shaped -- must
  // not be confused with the HOST_IPV4 regression above.
  const sample = ['```bash', 'HOST=<host>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves a placeholder that is only part of the value alone', () => {
  const sample = ['```bash', 'KEY_FILE=~/.ssh/id_ed25519_slot_<stack>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves the corrected lookup form alone', () => {
  // The form this fix actually uses -- <host> is an argument to hcloud, not
  // the assignment's value, and is not itself an address. Must not
  // self-trip.
  const sample = [
    '```bash',
    'HOST_IPV4=$(hcloud server describe <host> -o json | python3 -c "import json, sys; ' +
      "print(json.load(sys.stdin)['public_net']['ipv4']['ip'])\")",
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner does not scan a non-command fence language', () => {
  const sample = ['```text', 'root@<edge1-ipv4>', '```'].join('\n');
  assert.deepEqual(commandBlocks(sample), []);
});

test('self-test: the scanner catches a placeholder in a sh fence', () => {
  const sample = ['```sh', 'ssh root@<edge1-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
});

test('self-test: the scanner catches a placeholder in a shell fence', () => {
  const sample = ['```shell', 'ssh root@<edge1-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
});

test('self-test: the scanner catches a placeholder in a console fence', () => {
  const sample = ['```console', 'ssh root@<edge1-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
});

test('self-test: the scanner catches a placeholder in an untagged fence', () => {
  const sample = ['```', 'ssh root@<edge1-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
});

test('self-test: the scanner catches a placeholder in a sql fence', () => {
  const sample = ['```sql', '-- host <edge1-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
});

test('self-test: the scanner catches a fixed-host literal in an sh fence and an untagged fence', () => {
  const shSample = ['```sh', `ssh root@${FIXED_HOST_LITERALS.edge1}`, '```'].join('\n');
  const untaggedSample = ['```', `ssh root@${FIXED_HOST_LITERALS.edge1}`, '```'].join('\n');
  for (const sample of [shSample, untaggedSample]) {
    const blocks = commandBlocks(sample);
    assert.equal(blocks.length, 1);
    assert.deepEqual(fixedHostLiterals(blocks[0].lines.join('\n')), [FIXED_HOST_LITERALS.edge1]);
  }
});

test('self-test: an unlisted fence tag is scanned', () => {
  for (const tag of ['fishscript', 'zsh']) {
    const sample = [`\`\`\`${tag}`, 'ssh root@<edge1-ipv4>', '```'].join('\n');
    const blocks = commandBlocks(sample);
    assert.equal(blocks.length, 1, tag);
    assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>'], tag);
  }
});

test('self-test: fence tags are matched case-insensitively', () => {
  const upper = ['```SH', 'ssh root@<edge1-ipv4>', '```'].join('\n');
  const blocks = commandBlocks(upper);
  assert.equal(blocks.length, 1);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<edge1-ipv4>']);
  const denied = ['```TEXT', 'root@<edge1-ipv4>', '```'].join('\n');
  assert.deepEqual(commandBlocks(denied), []);
});

test('self-test: every denied fence tag is skipped', () => {
  for (const tag of DENIED_FENCE_LANGS) {
    const sample = [`\`\`\`${tag}`, 'root@<edge1-ipv4>', '```'].join('\n');
    assert.deepEqual(commandBlocks(sample), [], tag);
  }
});

test('self-test: the scanner leaves a non-address placeholder that merely names a fixed host alone', () => {
  const sample = [
    '```bash',
    "hcloud storage-box grant --workload-access-key '<db1 backup key id>'",
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves a resource-id placeholder alone', () => {
  // A Hetzner resource id, looked up fresh so a destructive delete never
  // runs against a guess -- ends in "-id", not an address word.
  const sample = ['```bash', 'hcloud primary-ip delete <edge1-ipv4-id>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves a CIDR placeholder alone', () => {
  const sample = ['```bash', 'ip route add <subnet-cidr> via <gateway>', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner catches a fixed-host literal in a bash fence', () => {
  const sample = [
    '```bash',
    'JUMP="ssh -i ~/.ssh/id_ed25519_hetzner -W %h:%p root@46.225.95.167"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(fixedHostLiterals(blocks[0].lines.join('\n')), ['46.225.95.167']);
});

test('self-test: the scanner ignores the same literal mentioned in prose', () => {
  const sample = [
    '`edge1` is reachable at `46.225.95.167`.',
    '',
    '```bash',
    'echo "no literal in this command"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(fixedHostLiterals(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner ignores a threaded variable for the same host', () => {
  const sample = [
    '```bash',
    'EDGE1_IPV4=$(hcloud server describe edge1 -o json | python3 -c "import json, sys; ' +
      "print(json.load(sys.stdin)['public_net']['ipv4']['ip'])\")",
    'JUMP="ssh -i ~/.ssh/id_ed25519_hetzner -W %h:%p root@$EDGE1_IPV4"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(fixedHostLiterals(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves an unlisted host real address alone', () => {
  // A scratch host's real, current address -- not a fixed host this
  // scanner tracks, and genuinely a different literal from any of the
  // three it does.
  const sample = ['```bash', "ssh -i ~/.ssh/id_ed25519_hetzner root@192.0.2.10 'true'", '```'].join(
    '\n'
  );
  const blocks = commandBlocks(sample);
  assert.deepEqual(fixedHostLiterals(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner leaves the verification slash-32 form alone', () => {
  // iptables -S renders an unmasked -d <addr> back with a /32 -- a
  // verification block reading real remote state, not a connection target
  // pasted into the command.
  const sample = [
    '```bash',
    'iptables -t filter -S DOCKER-USER | grep -- "-d 10.20.1.20/32 -j ACCEPT"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(fixedHostLiterals(blocks[0].lines.join('\n')), []);
});

test('self-test: the scanner catches a placeholder for the private address of app1 in every command fence', () => {
  // app1's private address is fixed (10.20.1.100), so a placeholder for it is
  // the same defect as one for edge1. Caught by its wording, whatever the tag.
  for (const tag of ['bash', 'sh', 'shell', 'console', '']) {
    const sample = [`\`\`\`${tag}`, 'ssh root@<app1-private-ip>', '```'].join('\n');
    const blocks = commandBlocks(sample);
    assert.equal(blocks.length, 1, tag);
    assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), ['<app1-private-ip>'], tag);
  }
});

test('self-test: the scanner leaves the variable public address of app1 alone', () => {
  // app1's public address changes when the host is rebuilt, so it is resolved
  // by `pulumi stack output` at run time and never committed. A placeholder
  // naming it is the one address-shaped placeholder this scanner does not flag.
  for (const tag of ['bash', 'sh']) {
    const sample = [`\`\`\`${tag}`, 'ssh root@<app1-ipv4>', '```'].join('\n');
    const blocks = commandBlocks(sample);
    assert.equal(blocks.length, 1, tag);
    assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), [], tag);
  }
});

test('self-test: the app1 public-address exemption matches only its exact wording', () => {
  // A near-miss spelling is still flagged: the exemption is keyed on the one
  // wording rather than on the host, so a new spelling fails closed.
  for (const token of ['<app1-public-ipv4>', '<app1-public-ip>']) {
    const sample = ['```bash', `ssh root@${token}`, '```'].join('\n');
    const blocks = commandBlocks(sample);
    assert.deepEqual(addressPlaceholders(blocks[0].lines.join('\n')), [token], token);
  }
});

// Self-tests: secretEchoes, against synthetic input rather than today's
// tree, for the same reason every other matcher above is.

test('self-test: the secret-echo scanner catches a printf expanding a PWD variable', () => {
  const sample = ['```bash', 'printf \'DB_DUMP_MYSQL_PWD=%s\\n\' "$DB_DUMP_MYSQL_PWD"', '```'].join(
    '\n'
  );
  const blocks = commandBlocks(sample);
  assert.equal(secretEchoes(blocks[0].lines.join('\n')).length, 1);
});

test('self-test: the secret-echo scanner catches the exact split-across-lines regression', () => {
  // The real defect this check exists to catch: printf and its secret
  // argument on two physical lines, joined by a trailing backslash.
  const sample = [
    '```bash',
    "printf 'DB_DUMP_MYSQL_PWD=%s\\n' \\",
    '  "$DB_DUMP_MYSQL_PWD"',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.equal(secretEchoes(blocks[0].lines.join('\n')).length, 1);
});

test('self-test: the secret-echo scanner catches echo and cat too, and other secret names', () => {
  const samples = [
    'echo "$MYSQL_ROOT_PASSWORD"',
    'cat "$TOKEN_FILE_CONTENTS"',
    'echo "token=$BEARER_SECRET"',
  ];
  for (const line of samples) {
    const sample = ['```bash', line, '```'].join('\n');
    const blocks = commandBlocks(sample);
    assert.equal(secretEchoes(blocks[0].lines.join('\n')).length, 1, line);
  }
});

test('self-test: the secret-echo scanner leaves a non-secret variable alone', () => {
  const sample = ['```bash', 'printf \'%s\\n\' "$OPS1_ADDR"', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(secretEchoes(blocks[0].lines.join('\n')), []);
});

test('self-test: the secret-echo scanner leaves a secret variable alone outside echo/printf/cat', () => {
  const sample = [
    '```bash',
    'install -m 600 /dev/stdin /etc/branchleft/backup-worker.env <<EOF',
    'DB_DUMP_MYSQL_PWD=$DB_DUMP_MYSQL_PWD',
    'EOF',
    '```',
  ].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(secretEchoes(blocks[0].lines.join('\n')), []);
});

test('self-test: the secret-echo scanner leaves a bare read/export of a secret alone', () => {
  const sample = ['```bash', 'read -rs DB_DUMP_MYSQL_PWD; export DB_DUMP_MYSQL_PWD', '```'].join(
    '\n'
  );
  const blocks = commandBlocks(sample);
  assert.deepEqual(secretEchoes(blocks[0].lines.join('\n')), []);
});

test('self-test: the secret-echo scanner does not false-positive on echo used for something else entirely', () => {
  const sample = ['```bash', 'echo "no secret on this line at all"', '```'].join('\n');
  const blocks = commandBlocks(sample);
  assert.deepEqual(secretEchoes(blocks[0].lines.join('\n')), []);
});
