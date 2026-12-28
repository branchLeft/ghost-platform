#!/usr/bin/env node
// Verify a materialised bundle against themes/manifest.json. Usage: themes/README.md.
// The image build runs this; any problem fails the build.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readManifest } from './fetch.mjs';
import {
  FONT_EXTENSIONS,
  declaredReservedFontName,
  declaredReservedNames,
  validateManifest,
} from './lib/manifest.mjs';
import { classifyFile, missingAssets, scanTheme } from './lib/origins.mjs';
import { sha256File, treeSha256 } from './lib/treehash.mjs';

const LICENCE_TEXT = {
  MIT: /Permission is hereby granted, free of charge/,
  'OFL-1.1': /SIL OPEN FONT LICENSE Version 1\.1/i,
};

function checkLicenceFile(problems, label, file, licence) {
  if (!fs.existsSync(file)) {
    problems.push(`${label}: licence file ${licence.file} is missing`);
    return null;
  }
  const text = fs.readFileSync(file, 'utf8');
  if (sha256File(file) !== licence.sha256)
    problems.push(`${label}: licence file differs from its pin`);
  if (!text.includes(licence.copyright))
    problems.push(`${label}: recorded copyright line is not in the licence file`);
  if (!LICENCE_TEXT[licence.spdx]?.test(text))
    problems.push(`${label}: licence file does not read as ${licence.spdx}`);
  return text;
}

// Every font file anywhere under a theme directory, as a posix path from it.
export function fontFilesIn(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (FONT_EXTENSIONS.test(e.name))
        out.push(path.relative(dir, p).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

// A font file a theme carries is a file this bundle redistributes, so it needs a
// licence record: an unlisted one fails, and so does a listed one whose bytes are
// not the pinned ones (for a reserved-name family that is a modified file under
// a name the licence forbids it).
export function verifyEmbeddedFonts(problems, t, dir, families = []) {
  const label = `theme ${t.name}`;
  const byName = new Map(families.map((f) => [f.family, f]));
  const listed = new Map();
  for (const e of t.embeddedFonts ?? [])
    for (const file of e.files) listed.set(file.path, { family: e.family, sha256: file.sha256 });
  for (const rel of fontFilesIn(dir)) {
    if (!listed.has(rel))
      problems.push(`${label}: font file ${rel} is not in the manifest's embedded fonts`);
  }
  for (const [rel, rec] of listed) {
    const p = path.join(dir, rel);
    if (!fs.existsSync(p)) {
      problems.push(`${label}: listed font file ${rel} is missing`);
    } else if (sha256File(p) !== rec.sha256) {
      const names = byName.get(rec.family)?.reservedFontNames ?? [];
      problems.push(
        names.length > 0
          ? `${label}: font file ${rel} differs from its upstream pin, and ${rec.family} is a reserved font name (${names.join(', ')})`
          : `${label}: font file ${rel} differs from its pin`
      );
    }
  }
}

export function verifyEmbeddedFamily(problems, f, dir) {
  const label = `embedded font ${f.family}`;
  const text = checkLicenceFile(problems, label, path.join(dir, f.licence.file), f.licence);
  if (text === null) return;
  const lower = (list) => list.map((n) => n.toLowerCase()).sort();
  const declared = lower(declaredReservedNames(text));
  const recorded = lower(f.reservedFontNames);
  if (JSON.stringify(declared) !== JSON.stringify(recorded)) {
    problems.push(
      `${label}: licence declares reserved font names ${JSON.stringify(declared)} but the manifest records ${JSON.stringify(recorded)}`
    );
  }
}

export function verifyTheme(problems, t, dir, families = []) {
  const label = `theme ${t.name}`;
  if (!fs.existsSync(dir)) {
    problems.push(`${label}: not present at ${dir}`);
    return;
  }
  if (treeSha256(dir) !== t.treeSha256) problems.push(`${label}: tree differs from its pin`);
  checkLicenceFile(problems, label, path.join(dir, path.basename(t.licence.file)), t.licence);
  verifyEmbeddedFonts(problems, t, dir, families);
  verifyOrigins(problems, t, dir, label);
}

function verifyOrigins(problems, t, dir, label) {
  const scan = scanTheme(dir, t.externalReferences ?? []);
  for (const v of scan.violations)
    problems.push(`${label}: ${v.file}:${v.line} ${v.url} (${v.why})`);
  for (const u of scan.unusedDeclarations)
    problems.push(`${label}: stale declaration for ${u.hosts.join(', ')} in ${u.files.join(', ')}`);
  for (const m of missingAssets(dir))
    problems.push(`${label}: ${m.template} names asset ${m.asset}, which is not in the theme`);
}

export function verifyFont(problems, f, dir) {
  const label = `font ${f.family}`;
  const text = checkLicenceFile(
    problems,
    label,
    path.join(dir, path.basename(f.licence.file)),
    f.licence
  );
  if (text !== null) {
    const declared = declaredReservedFontName(text);
    const recorded = f.reservedFontName;
    if ((declared ?? '').toLowerCase() !== (recorded ?? '').toLowerCase()) {
      problems.push(
        `${label}: licence declares reserved font name ${JSON.stringify(declared)} but the manifest records ${JSON.stringify(recorded)}`
      );
    }
  }
  for (const file of f.files) {
    const p = path.join(dir, file.to);
    if (!fs.existsSync(p)) problems.push(`${label}: ${file.to} is missing`);
    else if (sha256File(p) !== file.sha256)
      problems.push(`${label}: ${file.to} differs from its pin`);
  }
}

// Every file a Ghost base image ships in one of the themes it also carries, read
// against our fetched copy of the same theme. This never fails the build: Ghost
// ships its own Source release, and a newer one than our pin is for a reviewed
// bump to decide. A file the base ships must be byte-identical in our copy; files
// only our copy carries (the upstream repository's own development files) are
// reported, not judged. Returns one line per theme the base carries.
export function compareWithBase(manifest, bundle, baseThemes) {
  const lines = [];
  for (const t of manifest.themes) {
    const ours = path.join(bundle, 'themes', t.name);
    const base = path.join(baseThemes, t.name);
    if (!fs.existsSync(base)) {
      lines.push(`base-image compare ${t.name}: the base image does not carry this theme`);
      continue;
    }
    const baseFiles = listFiles(base);
    const ourFiles = new Set(listFiles(ours));
    const differ = [];
    const missing = [];
    for (const rel of baseFiles) {
      if (!ourFiles.has(rel)) missing.push(rel);
      else if (sha256File(path.join(base, rel)) !== sha256File(path.join(ours, rel)))
        differ.push(rel);
    }
    const extra = [...ourFiles].filter((rel) => !baseFiles.includes(rel)).length;
    const verdict =
      differ.length === 0 && missing.length === 0 ? 'SAME' : 'DIFFERENT';
    lines.push(
      `base-image compare ${t.name} ${t.version}: ${verdict} for the ${baseFiles.length} files the base ships` +
        ` (${differ.length} differ, ${missing.length} missing); ${extra} file(s) only in our pin` +
        (differ.length ? `; differing: ${differ.slice(0, 5).join(', ')}` : '')
    );
  }
  return lines;
}

// Every regular file under dir, as a posix path from dir, sorted. Symbolic links
// are not followed: a link is not a file the theme ships.
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(path.relative(dir, p).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

export function verifyBundle(manifest, bundle) {
  const problems = validateManifest(manifest);
  if (problems.length) return problems;

  const themesDir = path.join(bundle, 'themes');
  const present = fs.existsSync(themesDir) ? fs.readdirSync(themesDir).sort() : [];
  const wanted = manifest.themes.map((t) => t.name).sort();
  if (JSON.stringify(present) !== JSON.stringify(wanted)) {
    problems.push(
      `bundle themes ${JSON.stringify(present)} differ from the manifest ${JSON.stringify(wanted)}`
    );
  }
  const families = manifest.embeddedFontFamilies;
  for (const t of manifest.themes) verifyTheme(problems, t, path.join(themesDir, t.name), families);

  const fontsDir = path.join(bundle, 'fonts');
  for (const f of manifest.fonts) verifyFont(problems, f, path.join(fontsDir, f.dir));
  for (const f of families)
    verifyEmbeddedFamily(problems, f, path.join(fontsDir, 'embedded', f.dir));

  const cssFile = path.join(fontsDir, 'fonts.css');
  if (!fs.existsSync(cssFile)) problems.push('fonts.css is missing');
  else {
    const css = fs.readFileSync(cssFile, 'utf8');
    for (const r of classifyFile('fonts.css', css)) {
      if (r.class !== 'namespace') problems.push(`fonts.css: references ${r.url}`);
    }
    for (const m of css.matchAll(/url\("([^"]+)"\)/g)) {
      if (!fs.existsSync(path.join(fontsDir, m[1])))
        problems.push(`fonts.css: ${m[1]} does not exist`);
    }
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const bundle = arg('--bundle');
  if (!bundle) {
    console.error('usage: node themes/verify.mjs --bundle DIR [--base-themes DIR]');
    process.exit(2);
  }
  const base = arg('--base-themes');
  const manifest = readManifest();
  // --base-themes only compares and prints; it cannot fail the build.
  if (base) {
    for (const line of compareWithBase(manifest, path.resolve(bundle), path.resolve(base)))
      console.log(line);
  }
  const problems = verifyBundle(manifest, path.resolve(bundle));
  if (problems.length) {
    for (const p of problems) console.error(`FAIL ${p}`);
    process.exit(1);
  }
  console.log('bundle verified: every pin, licence and origin check passed');
}
