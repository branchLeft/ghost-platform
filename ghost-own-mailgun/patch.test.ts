// Tests for the patch program that the image build runs over Ghost's compiled core.
// Run with: node --experimental-strip-types --test ghost-own-mailgun/patch.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, type Edit } from './patch.ts';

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
