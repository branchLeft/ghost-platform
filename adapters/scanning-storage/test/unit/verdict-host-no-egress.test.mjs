// The host end never dials out. Three independent proofs, because no single
// one is enough: no code that dials (a scan of what the process loads), a
// guard that refuses a dial at the point Node makes it, and a run of the whole
// process beside a canary listener, with two deliberately wrong variants that
// the same run must flag. The OS-level confinement of the unit is the fourth
// layer and is not provable in a unit test (verdict-host.md).
import { afterEach, describe, expect, it } from 'vitest';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import { startCanary, runOneRound } from '../helpers/verdict-host-process.mjs';

const require = createRequire(import.meta.url);
const { installNoEgress, EgressRefusedError } = require('../../verdict-host/egress-guard');

const root = path.resolve(import.meta.dirname, '../..');

// ---- 1. No code that dials ------------------------------------------------

// tls is for the listener that serves the host end's own certificate. It is
// let in as a module only: a tls client call is still a connect() and is
// still caught below, and the guard refuses tls.connect at run time.
const ALLOWED_BUILTINS = new Set(['crypto', 'events', 'fs', 'http', 'net', 'os', 'path', 'tls']);
// Only the guard may name the modules it patches.
const GUARD_ONLY_BUILTINS = new Set(['dgram', 'dns', 'net']);
const NET_ALLOWED_MEMBERS = new Set(['createServer', 'isIPv4']);

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

export function dialFindings(file, source) {
  const code = stripComments(source);
  const findings = [];
  const isGuard = path.basename(file) === 'egress-guard.js';
  for (const match of code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const target = match[1];
    if (target.startsWith('.')) continue;
    const name = target.replace(/^node:/, '');
    if (!ALLOWED_BUILTINS.has(name) && !(isGuard && GUARD_ONLY_BUILTINS.has(name))) {
      findings.push(`requires ${target}`);
    }
  }
  if (!isGuard) {
    for (const match of code.matchAll(/\bnet\.(\w+)/g)) {
      if (!NET_ALLOWED_MEMBERS.has(match[1])) findings.push(`uses net.${match[1]}`);
    }
    if (/\bnet\s*\.\s*Socket\b|new\s+Socket\b/.test(code)) findings.push('makes a Socket by hand');
  }
  if (/\.\s*connect\s*\(/.test(code) && !isGuard) findings.push('calls connect()');
  if (
    /createConnection|\bhttp\s*\.\s*(request|get|Agent)\b|\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/.test(
      code
    )
  ) {
    findings.push('names a client API');
  }
  if (/child_process|worker_threads|process\.binding|\beval\s*\(|new\s+Function\b/.test(code)) {
    findings.push('names a way around the guard');
  }
  return findings;
}

function reachableFrom(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const match of stripComments(source).matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      const resolved = path.resolve(path.dirname(file), match[1]);
      queue.push(/\.c?js$/.test(resolved) ? resolved : `${resolved}.js`);
    }
  }
  return [...seen];
}

describe('no code that dials', () => {
  it('finds none in anything the host end process loads', () => {
    const files = reachableFrom(path.join(root, 'verdict-host/main.js'));
    expect(files.length).toBeGreaterThan(8);
    const report = Object.fromEntries(
      files.map((file) => [
        path.relative(root, file),
        dialFindings(file, fs.readFileSync(file, 'utf8')),
      ])
    );
    expect(Object.values(report).flat()).toEqual([]);
  });

  it('would flag each way of dialling it knows (the scan itself works)', () => {
    const cases = [
      "const net = require('node:net'); net.connect(80);",
      "require('node:https').get('x');",
      "require('node:dns').lookup('x');",
      "require('node:https');",
      "require('node:tls').connect(443);",
      "http.request('http://x');",
      'fetch(url);',
      'socket.connect(80);',
      "require('node:child_process');",
      'net.createConnection(80);',
      'new net.Socket();',
    ];
    for (const source of cases) expect(dialFindings('x.js', source), source).not.toEqual([]);
    expect(
      dialFindings('x.js', "const tls = require('node:tls'); tls.createServer({}, () => {});")
    ).toEqual([]);
    expect(
      dialFindings('x.js', "// net.connect(1)\nconst a = require('node:net'); a.createServer;")
    ).toEqual([]);
  });
});

// ---- 1b. The verdict listener dials its hop sockets and nothing else -------

// The listener is TypeScript (.mts) and uses ES imports, which the require()
// scan above does not see, so its own scan reads both. It may dial in exactly
// one form: an http.request given a socketPath, which the runtime guard then
// confines to a hop socket. Any other client call, or any TCP connect, fails.
const LISTENER_DIR = path.join(root, 'verdict-host/listener');
const LISTENER_BUILTINS = new Set(['fs', 'http', 'https', 'module', 'net', 'path']);
const LISTENER_NET_MEMBERS = new Set(['createServer', 'isIPv4', 'isIPv6']);
const HOP_SOCKET_REQUEST = /\bhttp\s*\.\s*request\s*\(\s*\{\s*socketPath\b/g;

export function listenerDialFindings(file, source) {
  const code = stripComments(source);
  const findings = [];
  for (const match of code.matchAll(/(?:require\(\s*|\bfrom\s+|\bimport\s+)['"]([^'"]+)['"]/g)) {
    const target = match[1];
    if (target.startsWith('.')) continue;
    const name = target.replace(/^node:/, '');
    if (!LISTENER_BUILTINS.has(name)) findings.push(`requires ${target}`);
  }
  for (const match of code.matchAll(/\bnet\.(\w+)/g)) {
    if (!LISTENER_NET_MEMBERS.has(match[1])) findings.push(`uses net.${match[1]}`);
  }
  if (/\bnet\s*\.\s*Socket\b|new\s+Socket\b/.test(code)) findings.push('makes a Socket by hand');
  // The one allowed client call is removed first, so any other client call
  // in the same file still matches the rules below.
  const others = code.replace(HOP_SOCKET_REQUEST, '');
  if (/\.\s*connect\s*\(/.test(others)) findings.push('calls connect()');
  if (
    /createConnection|\bhttps?\s*\.\s*(request|get|Agent)\b|\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/.test(
      others
    )
  ) {
    findings.push('names a client API');
  }
  if (/child_process|worker_threads|process\.binding|\beval\s*\(|new\s+Function\b/.test(code)) {
    findings.push('names a way around the guard');
  }
  return findings;
}

describe('the verdict listener dials its hop sockets and nothing else', () => {
  it('finds nothing in the listener files or the JavaScript they load', () => {
    const listenerFiles = fs
      .readdirSync(LISTENER_DIR)
      .filter((name) => name.endsWith('.mts'))
      .map((name) => path.join(LISTENER_DIR, name));
    expect(listenerFiles.length).toBeGreaterThanOrEqual(3);
    const loaded = new Set([
      ...reachableFrom(path.join(root, 'verdict-host/tls-identity.js')),
      ...reachableFrom(path.join(root, 'verdict-host/verdicts-body.js')),
    ]);
    const report = {};
    for (const file of listenerFiles) {
      report[path.relative(root, file)] = listenerDialFindings(file, fs.readFileSync(file, 'utf8'));
    }
    for (const file of loaded) {
      report[path.relative(root, file)] = dialFindings(file, fs.readFileSync(file, 'utf8'));
    }
    expect(Object.values(report).flat()).toEqual([]);
  });

  it('would flag each way the listener could dial out (the scan itself works)', () => {
    const cases = [
      "import https from 'node:https';\nhttps.request({ host: 'x', port: 443 });",
      "import http from 'node:http';\nhttp.request({ host: '10.0.0.1', port: 443 });",
      "import http from 'node:http';\nhttp.request({ socketPath: s }); http.get('http://x');",
      "import net from 'node:net';\nnet.connect(80);",
      "import net from 'node:net';\nnet.isIPv6('x'); new net.Socket();",
      "import tls from 'node:tls';\ntls.connect(443);",
      "import dns from 'node:dns';\ndns.lookup('x');",
      "import cp from 'node:child_process';",
      'await fetch(url);',
    ];
    for (const source of cases) expect(listenerDialFindings('x.mts', source), source).not.toEqual([]);
    expect(
      listenerDialFindings(
        'x.mts',
        "import http from 'node:http';\n// http.get('http://x')\nhttp.request({ socketPath: socket, path: p }).end();"
      )
    ).toEqual([]);
    expect(
      listenerDialFindings('x.mts', "import https from 'node:https';\nhttps.createServer({}, () => {});")
    ).toEqual([]);
  });
});

// ---- 2. The guard refuses a dial ------------------------------------------

describe('the guard', () => {
  let canary;
  let guard;
  afterEach(async () => {
    guard?.uninstall();
    guard = undefined;
    await canary?.close();
    canary = undefined;
  });

  it('refuses every kind of outbound attempt, and the canary sees none', async () => {
    canary = await startCanary();
    guard = installNoEgress();
    const refused = [];
    const attempt = async (name, run) => {
      try {
        await run();
        refused.push(`${name}: NOT refused`);
      } catch (err) {
        const root = err.cause ?? err;
        if (!(root instanceof EgressRefusedError) && root.code !== 'EGRESS_REFUSED') {
          refused.push(`${name}: wrong error ${err.message}`);
        }
      }
    };
    await attempt('net.connect to a port', () => net.connect(canary.port, '127.0.0.1'));
    await attempt('net.connect to a path', () => net.connect({ path: '/tmp/none.sock' }));
    await attempt('http.get', () => http.get(`http://127.0.0.1:${canary.port}/`));
    await attempt('fetch', () => fetch(`http://127.0.0.1:${canary.port}/`));
    await attempt('tls.connect', () => tls.connect(canary.port, '127.0.0.1'));
    const udp = dgram.createSocket('udp4');
    await attempt('dgram send', () => udp.send('x', 9, '127.0.0.1'));
    udp.close();
    await attempt('dns.lookup', () => dns.lookup('example.invalid', () => {}));
    await attempt('dns.resolve4', () => dns.resolve4('example.invalid', () => {}));
    await attempt('dns.promises.lookup', () => dns.promises.lookup('example.invalid'));
    await attempt('Resolver', () => new dns.Resolver().resolve4('example.invalid', () => {}));
    expect(refused).toEqual([]);
    expect(canary.connections).toEqual([]);
    expect(guard.refusedCount()).toBeGreaterThanOrEqual(10);
  });

  it('refuses tls.connect with the guard error itself, and the canary sees nothing', async () => {
    canary = await startCanary();
    guard = installNoEgress();
    let caught;
    try {
      tls.connect(canary.port, '127.0.0.1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EgressRefusedError);
    expect(caught.code).toBe('EGRESS_REFUSED');
    expect(guard.refusedCount()).toBe(1);
    expect(canary.connections).toEqual([]);
  });

  // A real http.request({ socketPath }) to a real unix socket server. Node sets
  // host and port too, so the guard must decide on the path alone.
  const getVia = (options) =>
    new Promise((resolve, reject) => {
      const req = http.request({ ...options, method: 'GET' }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.end();
    });

  it('lets an http.request to an allowed unix socket through, with host and port set', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-'));
    const sock = path.join(dir, 's.sock');
    const server = http.createServer((req, res) => res.end('ok'));
    await new Promise((resolve) => server.listen(sock, resolve));
    try {
      guard = installNoEgress({ allowUnixSocket: (p) => p === sock });
      const body = await getVia({ socketPath: sock, host: '127.0.0.1', port: 9, path: '/' });
      expect(body).toBe('ok');
      expect(guard.refusedCount()).toBe(0);
    } finally {
      guard?.uninstall();
      guard = undefined;
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an http.request to a unix socket that is not allowed, even with a loopback host and port', async () => {
    canary = await startCanary();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-'));
    const sock = path.join(dir, 'other.sock');
    const server = http.createServer((req, res) => res.end('ok'));
    await new Promise((resolve) => server.listen(sock, resolve));
    try {
      guard = installNoEgress({ allowUnixSocket: () => false });
      let code;
      try {
        await getVia({ socketPath: sock, host: '127.0.0.1', port: canary.port, path: '/' });
      } catch (err) {
        code = err.code ?? err.cause?.code;
      }
      expect(code).toBe('EGRESS_REFUSED');
      expect(guard.refusedCount()).toBeGreaterThanOrEqual(1);
      expect(canary.connections).toEqual([]);
    } finally {
      guard?.uninstall();
      guard = undefined;
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still lets the process listen and accept, which is all it does', async () => {
    guard = installNoEgress();
    // Listening on an address looks the address up; an IP literal needs no query.
    const looked = await new Promise((resolve) =>
      dns.lookup('127.0.0.1', (err, a) => resolve(err ?? a))
    );
    expect(looked).toBe('127.0.0.1');
    expect(guard.refusedCount()).toBe(0);
    const server = net.createServer((socket) => socket.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    guard.uninstall();
    guard = undefined;
    const text = await new Promise((resolve) => {
      const client = net.connect(port, '127.0.0.1');
      let data = '';
      client.on('data', (chunk) => (data += chunk));
      client.on('close', () => resolve(data));
    });
    server.close();
    expect(text).toBe('ok');
  });

  it('control case: with the guard removed the same attempt reaches the canary', async () => {
    canary = await startCanary();
    guard = installNoEgress();
    guard.uninstall();
    guard = undefined;
    const socket = net.connect(canary.port, '127.0.0.1');
    await new Promise((resolve) => socket.on('close', resolve));
    expect(canary.connections).toHaveLength(1);
  });
});

// ---- 3. The whole process beside a canary ---------------------------------

describe('the host end process', () => {
  let canary;
  afterEach(async () => {
    await canary?.close();
    canary = undefined;
  });

  it('serves a full round (ask, poll, verdict) and dials nothing', async () => {
    canary = await startCanary();
    const { violations, answer } = await runOneRound({ entry: 'verdict-host/main.js', canary });
    expect(violations).toEqual([]);
    expect(answer).toMatchObject({ classification: 'no-known-match' });
  }, 20_000);

  it('control case: a variant that sends its hashes out through the guard is flagged', async () => {
    canary = await startCanary();
    const { violations } = await runOneRound({
      entry: 'test/helpers/dialing-host-variants.cjs',
      args: ['guarded'],
      canary,
    });
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join('\n')).toMatch(/guard refused|exited/);
    expect(canary.connections).toEqual([]);
  }, 20_000);

  it('control case: a variant with no guard that dials is flagged by the canary', async () => {
    canary = await startCanary();
    const { violations } = await runOneRound({
      entry: 'test/helpers/dialing-host-variants.cjs',
      args: ['unguarded'],
      canary,
    });
    expect(violations).toContain('the canary received a connection');
  }, 20_000);
});
