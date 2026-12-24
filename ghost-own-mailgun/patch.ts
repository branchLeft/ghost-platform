// Patch program run in the Ghost image build (Dockerfile, stage after the core is in place).
//
// Ghost's core is compiled JavaScript. For each file below, the build gives one pattern that must
// match exactly once in the compiled text; the replacement adds the mark, or the call into
// branchleft-own-mailgun. Not found, found twice, already patched, or not parsing afterwards: the
// build fails and names the file. Nothing is written unless every edit is good.
//
// Usage: node patch.cjs <ghost core root>   (the directory holding server/)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface Edit {
  file: string; // relative to the core root
  marker: string; // must be absent before the edit, and occur exactly once after it
  pattern: RegExp; // must match exactly once in the compiled text
  replace(match: string): string;
}

const MARK = 'branchleft.mail.beforeOwnKey';

function markLine(match: string, marker: string): string {
  const indent = match.match(/^[ \t]*/)![0];
  return `${match}\n${indent}[Symbol.for('${marker}')]: true,`;
}

/** The two allowed kinds: the message object gets the mark as a Symbol key. */
export const EDITS: Edit[] = [
  {
    // Set-password link, built in sendResetNotification: the message's subject line.
    file: 'server/auth/passwordreset.js',
    marker: MARK,
    pattern: /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m,
    replace: (m) => markLine(m, MARK),
  },
  {
    // Staff device code, built in the session service: the message's subject line.
    file: 'server/auth/session/session-service.js',
    marker: MARK,
    pattern: /^[ \t]*subject: `\$\{token\} is your Ghost sign in verification code`,[ \t]*$/m,
    replace: (m) => markLine(m, MARK),
  },
  {
    // The mailer: one call at the top of send(). Returns the customer's Mailgun result, or
    // falls through to our transport when the call says so, or throws a refusal.
    file: 'server/lib/mail/ghost-mailer.js',
    marker: 'branchleft-own-mailgun',
    pattern: /^ {2}async send\(message\) \{$/m,
    replace: (m) =>
      [
        m,
        "    const ownResult = await require('./branchleft-own-mailgun').trySend(message);",
        '    if (ownResult !== undefined) {',
        '      return ownResult;',
        '    }',
      ].join('\n'),
  },
];

function fail(file: string, why: string): never {
  throw new Error(`own-mailgun patch: ${why} in ${file}`);
}

/** Applies every edit, all or nothing, then checks each file parses and holds its marker once. */
export function applyEdits(root: string, edits: Edit[]): void {
  const results = new Map<string, string>();
  for (const e of edits) {
    const full = path.join(root, e.file);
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
    const next = text.replace(e.pattern, (m) => e.replace(m));
    results.set(e.file, next);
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

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const root = process.argv[2];
  if (!root) {
    throw new Error('usage: patch.cjs <ghost core root>');
  }
  applyEdits(root, EDITS);
  process.stdout.write(`own-mailgun patch: ${EDITS.length} edits applied under ${root}\n`);
}
