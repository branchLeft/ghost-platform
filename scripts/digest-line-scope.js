// Required check for the digest-only merge route. It runs from the base branch
// and reads the pull request only as git diff data. For a pull request by the
// machine identity named in MACHINE_LOGIN (form: <slug>[bot]), it allows exactly
// two changed files: the Dockerfile, changed only on its one ARG GHOST_BASE line, and
// widgets/pins.json, changed only in the fields that describe the Ghost version,
// the source image and the pinned assets, and consistent with the new base.
// A pull request by any other author passes, except that a change to
// widgets/pins.json by any other author is refused. Every run with no identity
// configured passes.

import { execFileSync } from 'node:child_process';

import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The one line a bump swaps is the ARG GHOST_BASE line, on both sides.
export const BASE_LINE =
  /^ARG GHOST_BASE=([a-z0-9][a-z0-9._/-]*):([A-Za-z0-9._-]+)@sha256:([0-9a-f]{64})$/;
export const IDENTITY_FORM = /^[A-Za-z0-9][A-Za-z0-9-]*\[bot\]$/;
export const NO_OP_REASON = 'no machine identity configured: this check is a no-op';
export const PINS = 'widgets/pins.json';
const DOCKERFILE = 'Dockerfile';

// Top-level pins.json fields that may change: the Ghost version and its source,
// the pin date, and the pinned bundles. Any other field must stay byte-equal.
const PINS_MUTABLE = new Set([
  'ghostVersion',
  'sourceGhostImage',
  'sourceDefaultsJson',
  'pinnedAt',
  'bundles',
]);
// The only fields of a bundle row a bump may change: the resolved version and
// its range, the pinned bytes and hash, and the version segment of sourceUrl.
// Every other field of a row, and every key, must stay as main has it.
const BUNDLE_MUTABLE = new Set(['resolvedVersion', 'resolvedFrom', 'sha384', 'bytes', 'sourceUrl']);

// The sourceUrl with its version segment (the `@range` in a path segment) masked.
// Equal masked URLs mean the same scheme, userinfo, host, port, path and query,
// differing at most in the version.
function maskedSourceUrl(text) {
  const u = new URL(text);
  return [
    u.protocol,
    u.username,
    u.password,
    u.host,
    u.pathname.replace(/@[^/]+/g, '@VERSION'),
    u.search,
    u.hash,
  ].join('|');
}

export function parseFromLine(line) {
  const m = BASE_LINE.exec(line);
  return m ? { image: m[1], tag: m[2], digest: m[3] } : null;
}

const SAME_LOGIN = (a, b) => a.toLowerCase() === b.toLowerCase();

// Returns a list of problems with the pins.json change, given the new base line.
export function checkPins(beforeText, afterText, from) {
  const problems = [];
  let before;
  let after;
  try {
    before = JSON.parse(beforeText);
    after = JSON.parse(afterText);
  } catch {
    return [`${PINS} must parse as JSON before and after the change`];
  }
  const keys = (o) => Object.keys(o).sort().join(',');
  if (keys(before) !== keys(after)) {
    problems.push(`${PINS} must keep the same top-level fields; found ${keys(after)}`);
  }
  for (const k of Object.keys(after)) {
    if (PINS_MUTABLE.has(k)) continue;
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
      problems.push(`${PINS} field ${k} may not change in a digest bump`);
    }
  }
  if (!Array.isArray(before.bundles) || !Array.isArray(after.bundles)) {
    problems.push(`${PINS} bundles must be a list before and after`);
  } else if (before.bundles.length !== after.bundles.length) {
    problems.push(`${PINS} bundles must keep the same number of rows`);
  } else {
    after.bundles.forEach((row, i) => {
      const was = before.bundles[i];
      const keys = (o) => Object.keys(o).sort().join(',');
      if (keys(was) !== keys(row)) {
        problems.push(`${PINS} bundles[${i}] must keep the same keys; found ${keys(row)}`);
      }
      for (const f of Object.keys(row)) {
        if (BUNDLE_MUTABLE.has(f)) continue;
        if (JSON.stringify(was[f]) !== JSON.stringify(row[f])) {
          problems.push(`${PINS} bundles[${i}].${f} may not change in a digest bump`);
        }
      }
      try {
        if (maskedSourceUrl(was.sourceUrl) !== maskedSourceUrl(row.sourceUrl)) {
          problems.push(
            `${PINS} bundles[${i}].sourceUrl may change only its version segment; host and path must stay`
          );
        }
      } catch {
        problems.push(`${PINS} bundles[${i}].sourceUrl must be an absolute URL`);
      }
    });
  }
  if (from) {
    const version = from.tag.split('-')[0];
    if (after.ghostVersion !== version) {
      problems.push(
        `${PINS} ghostVersion must be ${version} (the new base), found ${after.ghostVersion}`
      );
    }
    const image = `${from.image}:${from.tag}@sha256:${from.digest}`;
    if (after.sourceGhostImage !== image) {
      problems.push(`${PINS} sourceGhostImage must equal the new base ${image}`);
    }
  }
  return problems;
}

// nameStatus: output of `git diff --name-status --no-renames BASE...HEAD`.
// patch: output of `git diff -U0 --no-renames --no-ext-diff --no-textconv BASE...HEAD -- Dockerfile`.
// pinsBefore, pinsAfter: widgets/pins.json at the merge base and at the head.
export function evaluate({ author, machineLogin, nameStatus, patch, pinsBefore, pinsAfter }) {
  const identity = (machineLogin ?? '').trim();
  if (!identity) {
    return { applies: false, ok: true, problems: [], identity: '', reason: NO_OP_REASON };
  }
  if (!IDENTITY_FORM.test(identity)) {
    return {
      applies: true,
      ok: false,
      identity,
      problems: [
        `DIGEST_MACHINE_LOGIN must hold exactly <slug>[bot] for an App; found "${identity}". Refusing every pull request until it is fixed.`,
      ],
    };
  }
  const files = nameStatus.split('\n').filter(Boolean);
  const pinsTouched = files.some((l) => l.split('\t')[1] === PINS);
  if (!author || !author.trim()) {
    return {
      applies: true,
      ok: false,
      identity,
      problems: ['the pull request author could not be read; refusing (fail closed)'],
    };
  }
  if (!SAME_LOGIN(author, identity)) {
    if (pinsTouched) {
      return {
        applies: true,
        ok: false,
        identity,
        problems: [`${PINS} may change only by ${identity}; author ${author} changed it`],
      };
    }
    return {
      applies: false,
      ok: true,
      problems: [],
      identity,
      reason: `compared identity ${identity}; author ${author} is not it, check does not apply`,
    };
  }

  const problems = [];
  const expected = [`M\t${DOCKERFILE}`, `M\t${PINS}`].sort();
  if (files.length !== 2 || [...files].sort().join('\n') !== expected.join('\n')) {
    problems.push(
      `changed files must be exactly one modified Dockerfile and one modified ${PINS}; found: ${files.join(', ') || 'none'}`
    );
  }

  let newFrom = null;
  const lines = patch.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
  const header = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
  for (const l of header) {
    if (
      /^(old mode|new mode|deleted file|new file|rename |copy |Binary files|similarity index)/.test(
        l
      )
    ) {
      problems.push(`Dockerfile header changed: ${l}`);
    }
  }
  const hunks = lines.filter((l) => l.startsWith('@@')).length;
  if (hunks !== 1) {
    problems.push(`Dockerfile must change in exactly one hunk; found ${hunks}`);
  } else {
    const body = lines.slice(firstHunk + 1);
    if (body.length !== 2 || body[0][0] !== '-' || body[1][0] !== '+') {
      problems.push(
        'the hunk must replace exactly one line with exactly one line (no added or context lines)'
      );
    } else {
      const before = parseFromLine(body[0].slice(1));
      const after = parseFromLine(body[1].slice(1));
      if (!before || !after) {
        problems.push(
          'the changed line must be ARG GHOST_BASE image:tag@sha256:digest, before and after'
        );
      } else if (before.image !== after.image) {
        problems.push(`the image name changed from ${before.image} to ${after.image}`);
      } else {
        newFrom = after;
      }
    }
  }

  if (pinsTouched) {
    if (pinsBefore == null || pinsAfter == null) {
      problems.push(`${PINS} could not be read at the merge base and at the head`);
    } else {
      problems.push(...checkPins(pinsBefore, pinsAfter, newFrom));
    }
  }

  return { applies: true, ok: problems.length === 0, problems, identity };
}

// Writes the summary to the workflow step summary when run in Actions, and
// always to stdout. The no-op is also an annotation, so it cannot pass silently.
function report(lines, env) {
  const text = lines.join('\n') + '\n';
  process.stdout.write(text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
}

export function main(argv, env, cwd = process.cwd()) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? '' : (argv[i + 1] ?? '');
  };
  const base = opt('--base');
  const head = opt('--head');
  const author = opt('--author');
  if (!base || !head) {
    process.stderr.write('usage: digest-line-scope.js --base SHA --head SHA --author LOGIN\n');
    return 2;
  }
  const range = `${base}...${head}`;
  const gitIn = (args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const gitShowOrNull = (rev) => {
    try {
      return gitIn(['show', `${rev}:${PINS}`]);
    } catch {
      return null;
    }
  };
  const mergeBase = gitIn(['merge-base', base, head]).trim();
  const result = evaluate({
    author,
    machineLogin: env.MACHINE_LOGIN ?? '',
    nameStatus: gitIn(['diff', '--name-status', '--no-renames', '--no-textconv', range]),
    patch: gitIn([
      'diff',
      '-U0',
      '--no-renames',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      range,
      '--',
      DOCKERFILE,
    ]),
    pinsBefore: gitShowOrNull(mergeBase),
    pinsAfter: gitShowOrNull(head),
  });
  if (!result.applies && !result.identity) {
    process.stdout.write(`::warning title=Digest-only line scope::${NO_OP_REASON}\n`);
    report(
      [
        '### Digest-only line scope',
        '',
        `**${NO_OP_REASON}.** Every pull request passes until DIGEST_MACHINE_LOGIN is set.`,
      ],
      env
    );
    return 0;
  }
  if (!result.applies) {
    report(['### Digest-only line scope', '', `PASS: ${result.reason}.`], env);
    return 0;
  }
  if (result.ok) {
    report(
      [
        '### Digest-only line scope',
        '',
        `PASS: compared identity ${result.identity}; it changed only the GHOST_BASE tag and digest, and ${PINS} for that version.`,
      ],
      env
    );
    return 0;
  }
  const out = ['### Digest-only line scope', '', `REFUSED: compared identity ${result.identity}.`];
  for (const p of result.problems) out.push(`- ${p}`);
  report(out, env);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
