// Tests for the patch program that the image build runs over Ghost's compiled core.
// Run with: node --experimental-strip-types --test ghost-own-mailgun/patch.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, patchGhost, type Edit } from './patch.ts';

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-mailgun-patch-'));
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return root;
}

const SUBJECT_LINE = /^[ \t]*subject: tpl\(messages\.resetPassword\),[ \t]*$/m;

function edit(file: string, marker: string, pattern: RegExp): Edit {
  return {
    file,
    marker,
    pattern,
    replace: (match) => `${match}\n${match.match(/^[ \t]*/)![0]}[Symbol.for('${marker}')]: true,`,
  };
}

const COMPILED = [
  'const payload = {',
  '    mail: [',
  '        {',
  '            message: {',
  "                to: data.email,",
  '                subject: (0, tpl_1.default)(messages.resetPassword),',
  '                html: content.html,',
  '            },',
  '        },',
  '    ],',
  '};',
  '',
].join('\n');

test('one exact match: the mark goes in as a computed key, and the file still parses', () => {
  const root = tree({ 'server/a.js': COMPILED });
  applyEdits(root, [edit('server/a.js', 'branchleft.mail.beforeOwnKey', /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m)]);
  const out = fs.readFileSync(path.join(root, 'server/a.js'), 'utf8');
  assert.match(out, /^ {16}\[Symbol\.for\('branchleft\.mail\.beforeOwnKey'\)\]: true,$/m);
  assert.equal(out.split('branchleft.mail.beforeOwnKey').length - 1, 1);
});

test('not found: the build fails and names the file', () => {
  const root = tree({ 'server/a.js': 'const x = 1;\n' });
  assert.throws(
    () => applyEdits(root, [edit('server/a.js', 'branchleft.mail.beforeOwnKey', SUBJECT_LINE)]),
    /not found in server\/a\.js/,
  );
});

test('found twice: the build fails and names the file', () => {
  const root = tree({ 'server/a.js': `${COMPILED}${COMPILED}` });
  assert.throws(
    () => applyEdits(root, [edit('server/a.js', 'branchleft.mail.beforeOwnKey', /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m)]),
    /found 2 times in server\/a\.js/,
  );
});

test('already patched: the build fails and names the file', () => {
  const root = tree({ 'server/a.js': `${COMPILED}// branchleft.mail.beforeOwnKey\n` });
  assert.throws(
    () => applyEdits(root, [edit('server/a.js', 'branchleft.mail.beforeOwnKey', /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m)]),
    /already patched in server\/a\.js/,
  );
});

test('a replacement that does not parse: the build fails and names the file', () => {
  const root = tree({ 'server/a.js': COMPILED });
  const broken: Edit = {
    file: 'server/a.js',
    marker: 'branchleft.mail.beforeOwnKey',
    pattern: /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m,
    replace: (match) => `${match} (`,
  };
  assert.throws(() => applyEdits(root, [broken]), /does not parse in server\/a\.js/);
});

test('nothing is written when one edit fails', () => {
  const root = tree({ 'server/a.js': COMPILED, 'server/b.js': 'nothing here\n' });
  const before = fs.readFileSync(path.join(root, 'server/a.js'), 'utf8');
  assert.throws(() =>
    applyEdits(root, [
      edit('server/a.js', 'branchleft.mail.beforeOwnKey', /^[ \t]*subject: [^\n]*\(messages\.resetPassword\),[ \t]*$/m),
      edit('server/b.js', 'branchleft.mail.beforeOwnKey', SUBJECT_LINE),
    ]),
  );
  assert.equal(fs.readFileSync(path.join(root, 'server/a.js'), 'utf8'), before);
});

// ---- Versions: the table of shapes, read from the installed Ghost's package.json ----

const MAILER = 'class GhostMailer {\n  async send(message) {\n    return message;\n  }\n};\n';
const PASSWORD_RESET_TS_COMPILED = 'payload = {\n  subject: (0, tpl_1.default)(messages.resetPassword),\n  html: 1\n};\n';

function ghostTree(version: string, layout: Record<string, string>): string {
  return tree({ 'package.json': JSON.stringify({ name: 'ghost', version }), ...layout });
}

const SHAPE_78: Record<string, string> = {
  'core/server/auth/passwordreset.js': PASSWORD_RESET_TS_COMPILED,
  'core/server/auth/session/session-service.js':
    'mailer.send({\n  to: recipient,\n  subject: `${token} is your Ghost sign in verification code`,\n  html: email,\n});\n',
  'core/server/lib/mail/ghost-mailer.js': MAILER,
};

const SHAPE_85: Record<string, string> = {
  'core/server/auth/passwordreset.js': PASSWORD_RESET_TS_COMPILED,
  'core/server/auth/emails/sign-in-code.js':
    'await deps.mailer.send({\n  to: email,\n  subject: `${code} is your Ghost sign in verification code`,\n  html,\n});\n',
  'core/server/lib/mail/ghost-mailer.js': MAILER,
};

test('6.78 shape: the device code is in session-service, and it patches', () => {
  const root = ghostTree('6.78.0', SHAPE_78);
  assert.match(patchGhost(root), /6\.78\.0/);
  const sess = fs.readFileSync(path.join(root, 'core/server/auth/session/session-service.js'), 'utf8');
  assert.equal(sess.split('branchleft.mail.beforeOwnKey').length - 1, 1);
});

test('6.85 shape: the device code is in emails/sign-in-code, and it patches', () => {
  const root = ghostTree('6.85.0', SHAPE_85);
  assert.match(patchGhost(root), /6\.85\.0/);
  const code = fs.readFileSync(path.join(root, 'core/server/auth/emails/sign-in-code.js'), 'utf8');
  assert.equal(code.split('branchleft.mail.beforeOwnKey').length - 1, 1);
});

test('an unlisted version with the 6.85 shape passes: the newest entry matches exactly once', () => {
  const root = ghostTree('6.86.0', SHAPE_85);
  assert.match(patchGhost(root), /6\.86\.0.*not in the table/);
});

test('an unlisted version with a moved caller fails: the newest entry does not match', () => {
  const layout = { ...SHAPE_85 };
  delete (layout as Record<string, string>)['core/server/auth/emails/sign-in-code.js'];
  layout['core/server/auth/session/session-service.js'] = SHAPE_78['core/server/auth/session/session-service.js']!;
  const root = ghostTree('6.86.0', layout);
  assert.throws(() => patchGhost(root), /missing in server\/auth\/emails\/sign-in-code\.js/);
});

test('an unlisted version with the 6.78 shape fails: the newest entry expects the 6.85 caller', () => {
  const root = ghostTree('6.79.0', SHAPE_78);
  assert.throws(() => patchGhost(root), /missing in server\/auth\/emails\/sign-in-code\.js/);
});

test('no package.json: the build fails and says so', () => {
  const root = tree({ 'core/server/lib/mail/ghost-mailer.js': MAILER });
  assert.throws(() => patchGhost(root), /package\.json/);
});
