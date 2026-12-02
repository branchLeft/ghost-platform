import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_BINARIES,
  MODEL_ENV_PREFIXES,
  MODEL_ENV_SUFFIXES,
  ModelKeyPresentError,
  assertModelFreeEnvironment,
} from '../../src/modelFreeEnvironment.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, '..', '..');
const srcDir = join(packageDir, 'src');
const fixture = join(here, 'fixtures', 'runReleaseScrubbedEnv.mjs');

/** Static `import ... from`, `export ... from`, a bare `import 'x'`, and a dynamic `import('x')`. */
function importSpecifiers(text: string): string[] {
  const pattern =
    /^\s*(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm;
  return [...text.matchAll(pattern)].map((match) => (match[1] ?? match[2] ?? match[3]) as string);
}

/** Every `.ts` file under `root`, at any depth, as a path relative to it, sorted. */
function listSourceFiles(root: string, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) return listSourceFiles(root, relative);
      return entry.name.endsWith('.ts') ? [relative] : [];
    })
    .sort();
}

let scratch: string;
let emptyBin: string;
let agentBin: string;
let compiledDir: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'ring-controller-modelfree-'));

  emptyBin = join(scratch, 'empty-bin');
  mkdirSync(emptyBin);

  agentBin = join(scratch, 'agent-bin');
  mkdirSync(agentBin);
  writeFileSync(join(agentBin, 'claude'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(agentBin, 'claude'), 0o755);

  // Real compiled source for the child process: the production TypeScript,
  // transpiled file by file, never a re-implementation.
  compiledDir = join(scratch, 'compiled');
  mkdirSync(compiledDir);
  writeFileSync(join(compiledDir, 'package.json'), '{"type":"module"}');
  for (const file of listSourceFiles(srcDir)) {
    const { outputText } = ts.transpileModule(readFileSync(join(srcDir, file), 'utf-8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    const out = join(compiledDir, file.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, outputText);
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('assertModelFreeEnvironment', () => {
  it('passes an environment with no model key and no agent binary', () => {
    expect(() => assertModelFreeEnvironment({})).not.toThrow();
    expect(() =>
      assertModelFreeEnvironment({ PATH: emptyBin, HOME: '/nowhere', LANG: 'C' })
    ).not.toThrow();
  });

  it.each([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY',
    'OPENAI_ORG_ID',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'SOME_VENDOR_API_KEY',
    'anthropic_auth_token',
    'gemini_api_key',
  ])('refuses %s, naming the variable and never its value', (name) => {
    const secret = 'value-that-must-never-be-echoed';
    let thrown: unknown;
    try {
      assertModelFreeEnvironment({ [name]: secret });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ModelKeyPresentError);
    const error = thrown as ModelKeyPresentError;
    expect(error.source).toBe('environment');
    expect(error.name).toBe('ModelKeyPresentError');
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(secret);
  });

  it('ignores a variable that is listed but undefined', () => {
    expect(() => assertModelFreeEnvironment({ ANTHROPIC_API_KEY: undefined })).not.toThrow();
  });

  it('does not mistake ordinary variables for model ones', () => {
    expect(() =>
      assertModelFreeEnvironment({
        HOME: '/h',
        API_KEY_ROTATION_DAYS: '30',
        NODE_ENV: 'production',
      })
    ).not.toThrow();
  });

  it('refuses an agent binary resolvable on PATH', () => {
    const path = [emptyBin, agentBin].join(delimiter);

    expect(() => assertModelFreeEnvironment({ PATH: path })).toThrow(ModelKeyPresentError);
    expect(() => assertModelFreeEnvironment({ PATH: path })).toThrow(
      /claude is resolvable on PATH/
    );
  });

  it('is not fooled by a claude that is not an executable file', () => {
    const notExecutable = join(scratch, 'plain-file');
    mkdirSync(notExecutable);
    writeFileSync(join(notExecutable, 'claude'), 'text');
    const aDirectory = join(scratch, 'dir-named-claude');
    mkdirSync(join(aDirectory, 'claude'), { recursive: true });

    expect(() =>
      assertModelFreeEnvironment({
        PATH: [notExecutable, aDirectory, '/nonexistent'].join(delimiter),
      })
    ).not.toThrow();
  });

  it('documents its deny-lists as constants', () => {
    expect(MODEL_ENV_SUFFIXES).toContain('_API_KEY');
    expect(MODEL_ENV_PREFIXES).toEqual(['ANTHROPIC_', 'OPENAI_', 'CLAUDE_CODE_']);
    expect(AGENT_BINARIES).toContain('claude');
  });
});

describe('D37 in a real child process', () => {
  const child = (scenario: string, env: Record<string, string>) => {
    const result = spawnSync(process.execPath, [fixture, compiledDir, scenario], {
      env,
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
  };

  it('promotes on green with no API key and no agent binary on PATH', () => {
    const seen = child('green', { PATH: emptyBin });

    expect(seen).toMatchObject({ refused: false, outcome: 'completed', gateRuns: 1, holds: [] });
    expect(seen['bumps']).toBe(3);
  });

  it('refuses on red with no API key and no agent binary on PATH, bumping nothing', () => {
    const seen = child('red', { PATH: emptyBin });

    expect(seen).toMatchObject({
      refused: false,
      outcome: 'held',
      reason: 'gate-red',
      gateRuns: 1,
      bumps: 0,
    });
    expect(seen['holds']).toEqual(['gate-red']);
  });

  it('refuses before any gate runs when the environment holds a model key', () => {
    const seen = child('green', { PATH: emptyBin, ANTHROPIC_API_KEY: 'sk-test-not-real' });

    expect(seen).toMatchObject({
      refused: true,
      error: 'ModelKeyPresentError',
      gateRuns: 0,
      bumps: 0,
    });
    expect(JSON.stringify(seen)).toContain('ANTHROPIC_API_KEY');
    expect(JSON.stringify(seen)).not.toContain('sk-test-not-real');
  });

  it('refuses before any gate runs when an agent binary is on PATH', () => {
    const seen = child('green', { PATH: [emptyBin, agentBin].join(delimiter) });

    expect(seen).toMatchObject({
      refused: true,
      error: 'ModelKeyPresentError',
      gateRuns: 0,
      bumps: 0,
    });
  });
});

describe('static: nothing a model, a network or a package could reach', () => {
  const sources = listSourceFiles(srcDir).map((name) => ({
    name,
    text: readFileSync(join(srcDir, name), 'utf-8'),
  }));

  it('walks src/ subdirectories, not only its top level', () => {
    const tree = join(scratch, 'tree');
    mkdirSync(join(tree, 'nested', 'deeper'), { recursive: true });
    writeFileSync(join(tree, 'top.ts'), 'export {};');
    writeFileSync(join(tree, 'nested', 'deeper', 'hidden.ts'), 'process.env;');

    expect(listSourceFiles(tree)).toEqual(['nested/deeper/hidden.ts', 'top.ts']);
  });

  it('declares no runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8')) as {
      dependencies?: Record<string, string>;
    };

    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });

  it('imports only node: modules and relative paths', () => {
    const bad = sources.flatMap(({ name, text }) =>
      importSpecifiers(text)
        .filter(
          (target) =>
            !target.startsWith('node:') && !target.startsWith('./') && !target.startsWith('../')
        )
        .map((target) => `${name}: ${target}`)
    );

    expect(sources.length).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  it('would notice a package import (control case for the scan above)', () => {
    const sample = [
      "import { a } from 'left-pad';",
      'import {',
      '  b,',
      "} from 'some-sdk';",
      "export * from 're-exported';",
      "import 'side-effect';",
      "const c = await import('dynamic-pkg');",
      "import { ok } from './fine.js';",
      "import { fs } from 'node:fs';",
      "const text = 'a message that says from recovery itself';",
    ].join('\n');

    expect(importSpecifiers(sample)).toEqual([
      'left-pad',
      'some-sdk',
      're-exported',
      'side-effect',
      'dynamic-pkg',
      './fine.js',
      'node:fs',
    ]);
  });

  it('reaches the process environment through no route but the one entry', () => {
    const scans = sources.map(({ name, text }) => ({ name, ...scanSource(name, text) }));

    expect(scans.flatMap(({ findings }) => findings)).toEqual([]);
    const readers = scans.filter(({ envReads }) => envReads > 0);
    expect(readers.map(({ name }) => name)).toEqual(['processEntry.ts']);
    expect(readers[0]?.envReads).toBe(1);
  });

  it('passes the entry its environment as it stands', () => {
    const entry = sources.find(({ name }) => name === 'processEntry.ts')?.text ?? '';
    expect(entry).toContain('const env: ModelFreeEnvironment = process.env;');
    expect(entry).toContain('return runRelease(release, deps, config, env);');
  });
});

/** A module that is, or hands out, the process object, or that runs code or children which inherit the environment. */
const PROCESS_MODULES = new Set([
  'process',
  'node:process',
  'child_process',
  'node:child_process',
  'vm',
  'node:vm',
  'worker_threads',
  'node:worker_threads',
]);
/** Properties of `process` that reach the whole environment or load any module or native code by name. */
const PROCESS_ROUTES = new Set([
  'report',
  'getBuiltinModule',
  'binding',
  '_linkedBinding',
  'dlopen',
]);
/** Global objects: a bare reference to one, or a computed key on one, can rebuild `process`. */
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window']);
/** The global objects a bare reference to which is always a route (`self` and `window` are common binding names). */
const NODE_GLOBALS = new Set(['globalThis', 'global']);

/** The name a property access or literal element access reads, or undefined when it is computed. */
function accessName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression);
  return undefined;
}

/** The literal text of a string or no-substitution template, or undefined when the key is computed. */
function literalText(node: ts.Node): string | undefined {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined;
}

interface SourceScan {
  /** Accesses to `process.env` (or `process['env']`) in this file. */
  envReads: number;
  /** Every other route to the environment, or to `process` itself, that fails closed. */
  findings: string[];
}

/**
 * Walks the TypeScript AST of one file. A bare `process` (alias, destructuring, argument, cast,
 * `globalThis.process` property) is a finding; `process.<name>` is a read only for `env`; a computed key
 * on `process` or on a global object is a finding; a module specifier naming `process` is a finding; and
 * `eval` or `Function(...)` is a finding, since either can rebuild the same access from a string.
 */
function scanSource(file: string, text: string): SourceScan {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const scan: SourceScan = { envReads: 0, findings: [] };
  const flag = (node: ts.Node, form: string) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    scan.findings.push(`${file}:${line} ${form}`);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'process') {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        if (parent.name.text === 'env') scan.envReads += 1;
        else if (PROCESS_ROUTES.has(parent.name.text)) flag(node, `process.${parent.name.text}`);
      } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        const key = literalText(parent.argumentExpression);
        if (key === 'env') scan.envReads += 1;
        else if (key !== undefined && PROCESS_ROUTES.has(key)) flag(node, `process[${key}]`);
        else if (key === undefined) flag(node, 'computed key on process');
      } else {
        flag(node, 'bare process');
      }
    }
    if (ts.isIdentifier(node) && NODE_GLOBALS.has(node.text)) {
      const parent = node.parent;
      const isMemberName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      const isObjectOfAccess =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node;
      if (!isMemberName && !isObjectOfAccess) flag(node, `bare ${node.text}`);
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'constructor' &&
      accessName(node.expression) === 'constructor'
    ) {
      flag(node, 'constructor.constructor');
    }
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      accessName(node.expression) === 'constructor'
    ) {
      flag(node, 'constructor called');
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      (node.arguments[0] === undefined || literalText(node.arguments[0]) === undefined)
    ) {
      flag(node, 'dynamic import with a computed specifier');
    }
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      PROCESS_MODULES.has(node.text)
    ) {
      flag(node, `module specifier ${node.text}`);
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      GLOBAL_OBJECTS.has(node.expression.text) &&
      literalText(node.argumentExpression) === undefined
    ) {
      flag(node, 'computed key on a global object');
    }
    if (ts.isIdentifier(node) && node.text === 'eval') flag(node, 'eval');
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Function'
    ) {
      flag(node, 'Function constructor');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return scan;
}

/**
 * Whether a source file reaches the process environment other than through processEntry.ts: any
 * finding, or any `process.env` read outside the one entry.
 */
function flagsEnvironmentRead(file: string, text: string): boolean {
  const scan = scanSource(file, text);
  return scan.findings.length > 0 || (scan.envReads > 0 && file !== 'processEntry.ts');
}

describe('sabotage: each route to the environment off process is caught', () => {
  it.each([
    ['process.env', 'const e = process.env;'],
    ["process['env']", "const e = process['env'];"],
    ['process["env"]', 'const e = process["env"];'],
    ['process[`env`]', 'const e = process[`env`];'],
    ['optional chain', 'const e = process?.env;'],
    ['destructured env', 'const { env } = process;'],
    ['renamed destructured env', 'const { env: e } = process;'],
    [
      'named import of env from node:process',
      "import { env } from 'node:process';\nconst e = env;",
    ],
    ['named import of env from process', "import { env } from 'process';\nconst e = env;"],
    ['namespace import then .env', "import * as p from 'node:process';\nconst e = p.env;"],
    ['dynamic import of node:process', "const p = await import('node:process');\nconst e = p.env;"],
    ["globalThis['process'].env", "const e = globalThis['process'].env;"],
    ['computed key on globalThis', "const e = globalThis[['pro', 'cess'].join('')].env;"],
    ['Reflect.get', "const e = Reflect.get(process, 'env');"],
    ['alias of process', 'const p = process;\nconst e = p.env;'],
    ['type cast', 'const e = (process as any).env;'],
    ['computed key on process', "const k = 'env';\nconst e = process[k];"],
    ['eval through a global', "const e = eval('this').process?.['env'];"],
    ['Function constructor', "const e = Function('return this')().process?.['env'];"],
    ['process.report (its environmentVariables)', 'const r = process.report.getReport();'],
    ['process.getBuiltinModule', "const fs = process.getBuiltinModule('node:fs');"],
    ['dynamic import of a split name', "const p = await import('proc' + 'ess');"],
    ['alias of globalThis, then a computed key', 'const g = globalThis;\nconst e = g[k];'],
    [
      'Reflect.get on a computed global',
      "const e = Reflect.get(globalThis, ['pro', 'cess'].join(''));",
    ],
    [
      'constructor.constructor',
      "const F = (() => {}).constructor.constructor;\nconst p = F('return 1');",
    ],
    ['a constructor called directly', "const p = (() => {}).constructor('return 1')();"],
    ['vm.runInThisContext import', "import { runInThisContext } from 'node:vm';"],
    ['child_process import', "import { execFileSync } from 'node:child_process';"],
    ['worker_threads SHARE_ENV import', "import { Worker, SHARE_ENV } from 'node:worker_threads';"],
  ])('flags %s outside processEntry.ts', (_form, source) => {
    expect(flagsEnvironmentRead('someOtherFile.ts', source)).toBe(true);
  });

  it('does not flag ordinary process use (control)', () => {
    expect(
      flagsEnvironmentRead('someOtherFile.ts', 'process.exitCode = 1;\nprocess.on("exit", f);')
    ).toBe(false);
  });

  it('does not flag ordinary names that look like the routes (control)', () => {
    expect(
      flagsEnvironmentRead(
        'someOtherFile.ts',
        'const n = err.constructor.name;\nconst s = { self: 1, window: 2 };\nconst x = s.self;'
      )
    ).toBe(false);
  });

  /*
   * Accepted gaps, judged not worth catching by an AST scan of one file at a time:
   * - a constructor copied to a variable and called there (`const C = x.constructor; C('...')`):
   *   only the chained `.constructor.constructor` and the direct `x.constructor(...)` call are seen;
   * - a value that is a route only at run time, such as a plain object that a caller passes in;
   *   nothing in src/ builds one, and the entry point takes its environment, not a module.
   */
});
