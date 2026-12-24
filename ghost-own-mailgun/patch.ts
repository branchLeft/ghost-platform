// Patch program run in the Ghost image build (Dockerfile, the step after the core is in place).
//
// Ghost's core is compiled JavaScript, and the files that hold the two allowed kinds move between
// Ghost versions. The build reads the installed Ghost's version from its package.json and picks the
// shape for that version from SHAPES. Each edit is one pattern that must match exactly once in the
// compiled text; the replacement adds the mark, or the one call into branchleft-own-mailgun.
//
// A version that is not in SHAPES is tried against the newest shape, and accepted only if every
// edit in it matches exactly once. Otherwise the build fails and names the file. Not found, found
// more than once, already patched, or not parsing afterwards: the build fails and names the file.
// Nothing is written unless every edit is good.
//
// Usage: node patch.cjs <ghost root>   (the directory holding package.json and core/)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface Edit {
  file: string; // relative to the core directory
  marker: string; // must be absent before the edit, and occur exactly once after it
  pattern: RegExp; // must match exactly once in the compiled text
  replace(match: string): string;
}

export interface Shape {
  version: string;
  edits: Edit[];
}

const MARK = 'branchleft.mail.beforeOwnKey';
const MAILER_MARKER = 'branchleft-own-mailgun';

function markLine(match: string, marker: string): string {
  const indent = match.match(/^[ \t]*/)![0];
  return `${match}\n${indent}[Symbol.for('${marker}')]: true,`;
}

/** Set-password link, built in the password-reset flow (the same file in both shapes). */
const PASSWORD_RESET: Edit = {
  file: 'server/auth/passwordreset.js',
  marker: MARK,
  pattern: /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m,
  replace: (m) => markLine(m, MARK),
};

/** The mailer: one call at the top of send(). The same text in both shapes. */
const MAILER: Edit = {
  file: 'server/lib/mail/ghost-mailer.js',
  marker: MAILER_MARKER,
  pattern: /^ {2}async send\(message\) \{$/m,
  replace: (m) =>
    [
      m,
      "    const ownResult = await require('./branchleft-own-mailgun').trySend(message);",
      '    if (ownResult !== undefined) {',
      '      return ownResult;',
      '    }',
    ].join('\n'),
};

/** Staff device code, in Ghost 6.78.0: the session service sends it. */
const DEVICE_CODE_678: Edit = {
  file: 'server/auth/session/session-service.js',
  marker: MARK,
  pattern: /^[ \t]*subject: `\$\{token\} is your Ghost sign in verification code`,[ \t]*$/m,
  replace: (m) => markLine(m, MARK),
};

/** Staff device code, in Ghost 6.85.0: its own emails module sends it. */
const DEVICE_CODE_685: Edit = {
  file: 'server/auth/emails/sign-in-code.js',
  marker: MARK,
  pattern: /^[ \t]*subject: `\$\{code\} is your Ghost sign in verification code`,[ \t]*$/m,
  replace: (m) => markLine(m, MARK),
};

/** The table, oldest first. An unlisted version is tried against the last entry. */
export const SHAPES: Shape[] = [
  { version: '6.78.0', edits: [PASSWORD_RESET, DEVICE_CODE_678, MAILER] },
  { version: '6.85.0', edits: [PASSWORD_RESET, DEVICE_CODE_685, MAILER] },
];

function fail(file: string, why: string): never {
  throw new Error(`own-mailgun patch: ${why} in ${file}`);
}

/** Applies every edit, all or nothing, then checks each file parses and holds its marker once. */
export function applyEdits(root: string, edits: Edit[]): void {
  const results = new Map<string, string>();
  for (const e of edits) {
    const full = path.join(root, e.file);
    if (!results.has(e.file) && !fs.existsSync(full)) {
      fail(e.file, 'missing');
    }
    const text = results.get(e.file) ?? fs.readFileSync(full, 'utf8');
    if (text.includes(e.marker)) {
      fail(e.file, 'already patched');
    }
    const globalPattern = new RegExp(e.pattern.source, `${e.pattern.flags.replace('g', '')}g`);
    const matches = [...text.matchAll(globalPattern)];
    if (matches.length === 0) {
      fail(e.file, 'not found');
    }
    if (matches.length > 1) {
      fail(e.file, `found ${matches.length} times`);
    }
    results.set(e.file, text.replace(e.pattern, (m) => e.replace(m)));
  }

  for (const [file, text] of results) {
    const full = path.join(root, file);
    fs.writeFileSync(full, text);
    const check = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
    if (check.status !== 0) {
      fail(file, 'does not parse');
    }
    const marker = edits.find((e) => e.file === file)!.marker;
    if (text.split(marker).length - 1 !== 1) {
      fail(file, 'marker not held exactly once');
    }
  }
}

/** The Ghost version from the installed package.json. */
export function ghostVersion(ghostRoot: string): string {
  const file = path.join(ghostRoot, 'package.json');
  let version: unknown;
  try {
    version = (JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown }).version;
  } catch {
    fail(file, 'package.json cannot be read');
  }
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    fail(file, 'package.json has no Ghost version');
  }
  return version;
}

/**
 * Patches the installed Ghost. Returns a line saying what was done.
 * A listed version uses its own shape. An unlisted one is tried against the newest shape.
 */
export function patchGhost(ghostRoot: string): string {
  const version = ghostVersion(ghostRoot);
  const listed = SHAPES.find((s) => s.version === version);
  const shape = listed ?? SHAPES[SHAPES.length - 1]!;
  applyEdits(path.join(ghostRoot, 'core'), shape.edits);
  const note = listed ? '' : ` (not in the table; the newest shape, ${shape.version}, matched every edit)`;
  return `own-mailgun patch: Ghost ${version}, shape ${shape.version}, ${shape.edits.length} edits applied${note}`;
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const root = process.argv[2];
  if (!root) {
    throw new Error('usage: patch.cjs <ghost root>');
  }
  process.stdout.write(`${patchGhost(root)}\n`);
}
