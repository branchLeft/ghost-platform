import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startSmtpSink, type SmtpSink } from '../helpers/smtpSink.js';
import { settle, until } from '../helpers/loopHarness.js';

/**
 * Starts the real compiled dist/server.js with a token directory, and records
 * the Authorization each stand-in spool really receives. The unit tests cannot
 * see a server.ts that sends the shared token to every host; this one can.
 * The hosts are told apart by the Host header each one's URL sends, since one
 * port serves them all. Tokens are never printed: only labels.
 */

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const serverJsPath = join(projectRoot, 'dist', 'server.js');
const SHARED = 'entrypoint-shared-token-0123';
const OWN = 'entrypoint-own-token-0123456';

interface Received {
  host: string;
  authorization: string;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (!address || typeof address === 'string') {
        reject(new Error('could not determine a free port'));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/**
 * A spool stand-in: records each request's Host and Authorization, answers an empty drain.
 * While `holdsPolls` says so it answers no drain at all, as a spool with nothing to give does
 * for the length of a long poll.
 */
function recordingSpool(
  ip: string,
  port: number,
  seen: Received[],
  holdsPolls: () => boolean
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push({ host: req.headers.host ?? '', authorization: req.headers.authorization ?? '' });
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url?.startsWith('/drain/ack')) {
          res.end(JSON.stringify({ acked: [], alreadyHandled: [], unknown: [] }));
        } else if (req.url?.startsWith('/drain/outcomes')) {
          res.statusCode = 404;
          res.end('{}');
        } else if (!holdsPolls()) {
          res.end(JSON.stringify({ messages: [] }));
        }
      });
    });
    server.once('error', reject);
    server.listen(port, ip, () => resolve(server));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function hasEnded(program: ChildProcessByStdio<null, Readable, Readable>): boolean {
  return program.exitCode !== null || program.signalCode !== null;
}

/** A label for a seen Authorization: the host is named by the test, the token only by its kind. */
function label(authorization: string): string {
  if (authorization === `Bearer ${SHARED}`) {
    return 'shared';
  }
  if (authorization === `Bearer ${OWN}`) {
    return 'own';
  }
  return 'other';
}

describe('dist/server.js -- each host gets its own drain token', () => {
  let dir: string;
  let descriptorDir: string;
  let tokenDir: string;
  let sink: SmtpSink;
  let spools: Server[];
  let port: number;
  let seen: Received[];
  let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
  let logs: string[];
  let errors: string[];
  let holdPolls: boolean;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'collector-drain-tokens-'));
    descriptorDir = join(dir, 'descriptors');
    tokenDir = join(dir, 'tokens');
    mkdirSync(descriptorDir);
    mkdirSync(tokenDir);
    logs = [];
    errors = [];
    holdPolls = false;
    sink = await startSmtpSink('collector', 'sink-secret');
    seen = [];
    port = await findFreePort();
    spools = [
      await recordingSpool('127.0.0.1', port, seen, () => holdPolls),
      await recordingSpool('::1', port, seen, () => holdPolls),
    ];
    // Three hosts, told apart by the Host header their URLs send.
    const sitesDescriptor = (slug: string, ip: string): object => ({
      kind: 'tenant',
      slug,
      appHostIp: ip,
      expiresAt: null,
      mail: { identity: { kind: 'sites', parent: 'example.org' } },
    });
    writeFileSync(
      join(descriptorDir, 'demo-a.json'),
      JSON.stringify({
        kind: 'demo',
        slug: 'demo-a',
        appHostIp: '127.0.0.1',
        expiresAt: null,
        ownerEmail: 'reader@example.com',
        mail: { identity: { kind: 'demo', localPart: 'slot-one' } },
      })
    );
    writeFileSync(
      join(descriptorDir, 'many-sites.json'),
      JSON.stringify(sitesDescriptor('many-sites', 'localhost'))
    );
    writeFileSync(
      join(descriptorDir, 'sites-no-file.json'),
      JSON.stringify(sitesDescriptor('sites-no-file', '[::1]'))
    );
    writeFileSync(join(tokenDir, 'many-sites'), `${OWN}\n`);
  });

  afterEach(async () => {
    // A program that has already ended sends no second exit event to wait for.
    if (child && !hasEnded(child)) {
      const exited = new Promise<void>((resolve) => child!.on('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;
    }
    child = undefined;
    for (const spool of spools) {
      await closeServer(spool);
    }
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(): Promise<void> {
    child = spawn(process.execPath, [serverJsPath], {
      cwd: projectRoot,
      env: {
        PATH: process.env.PATH ?? '',
        PORT: String(await findFreePort()),
        COLLECTOR_DESCRIPTOR_DIR: descriptorDir,
        COLLECTOR_DRAIN_TOKEN_DIR: tokenDir,
        COLLECTOR_DRAIN_TOKEN: SHARED,
        COLLECTOR_SHIM_PORT: String(port),
        COLLECTOR_SMTP_HOST: '127.0.0.1',
        COLLECTOR_SMTP_PORT: String(sink.port),
        COLLECTOR_SMTP_USER: 'collector',
        COLLECTOR_SMTP_PASS: 'sink-secret',
        COLLECTOR_HEARTBEAT_URL: 'http://127.0.0.1:9/never-pinged',
        COLLECTOR_MESSAGES_PER_HOUR: '360000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => logs.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => errors.push(chunk));
  }

  /** `until`, but a program that ended by itself fails the wait at once, with what it last said. */
  async function untilRunning(condition: () => boolean, what: string): Promise<void> {
    const running = child!;
    await until(
      () => {
        if (hasEnded(running)) {
          const said = errors.join('').replaceAll(SHARED, '[shared]').replaceAll(OWN, '[own]');
          throw new Error(`the program ended before: ${what}\n${said.slice(0, 2000)}`);
        }
        return condition();
      },
      what,
      10_000
    );
  }

  /** The labels of the tokens one host's requests carried; the host is found by its Host header. */
  const requestsFrom = (hostHeader: string): Received[] =>
    seen.filter((r) => r.host === hostHeader);
  const labelsFor = (hostHeader: string): string[] => [
    ...new Set(requestsFrom(hostHeader).map((r) => label(r.authorization))),
  ];

  /** The hosts the log says are held because they have no token file. */
  const heldHosts = (): string[] =>
    logs
      .join('')
      .split('\n')
      .filter((line) => line.includes('drain_failed') && line.includes('no-token-file'))
      .map((line) => (line.includes('sites-no-file') ? 'sites-no-file' : 'another host'));

  it('a stop signal during a held long poll ends the program at once, with exit code 0', async () => {
    holdPolls = true;
    await start();
    await untilRunning(
      () => requestsFrom(`127.0.0.1:${port}`).length > 0,
      'a poll that the spool holds open'
    );
    const running = child!;
    const exited = new Promise<number | null>((resolve) =>
      running.once('exit', (code) => resolve(code))
    );
    running.kill('SIGTERM');
    const outcome = await Promise.race([
      exited,
      new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 5_000)),
    ]);
    if (outcome !== 'still running') {
      child = undefined;
    }
    expect(outcome).toBe(0);
    expect(logs.join('')).toContain('shutdown_complete');
  });

  it('a demo host gets the shared token, a sites host its own, and a sites host with no file is never called', async () => {
    await start();
    await untilRunning(
      () =>
        labelsFor(`127.0.0.1:${port}`).length > 0 &&
        labelsFor(`localhost:${port}`).length > 0 &&
        (heldHosts().includes('sites-no-file') || requestsFrom(`[::1]:${port}`).length > 0),
      'two hosts polled, and the third either held or called'
    );
    await settle();
    expect({ host: 'demo-a', labels: labelsFor(`127.0.0.1:${port}`) }).toEqual({
      host: 'demo-a',
      labels: ['shared'],
    });
    expect({ host: 'many-sites', labels: labelsFor(`localhost:${port}`) }).toEqual({
      host: 'many-sites',
      labels: ['own'],
    });
    expect({ host: 'sites-no-file', calls: requestsFrom(`[::1]:${port}`).length }).toEqual({
      host: 'sites-no-file',
      calls: 0,
    });
    expect([...new Set(heldHosts())]).toEqual(['sites-no-file']);
    const text = logs.join('');
    expect({ tokenInLogs: text.includes(SHARED) || text.includes(OWN) }).toEqual({
      tokenInLogs: false,
    });
  });
});
