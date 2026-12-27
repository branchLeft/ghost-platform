'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { parseVerdictsBody, definitiveAnswers, CHANNEL_VERSION } = require('./verdicts-body');
const { clearStaleSocket } = require('./local-socket');

// The inbound end of the verdict channel: the listener on the machine dials
// this and the host answers, never the other way. Two routes, both signed, both
// bounded in bytes and time. The contract is docs/verdict-channel.md in
// branchLeft/content-safety; the limits chosen here are in verdict-host.md.
// It is served on a unix socket in the slot's hop directory and nowhere else:
// there is no TCP listener and no TLS in this end.

const PENDING_PATH = '/safety/v1/pending';
const VERDICTS_PATH = '/safety/v1/verdicts';
const MAX_BODY_BYTES = 256 * 1024;

// Owner read and write, group read and write, nothing for anyone else. The
// group is the machine's hop group, which the listener shares.
const INBOUND_SOCKET_MODE = 0o660;

const DEFAULT_HOLD_MS = 30_000;
const DEFAULT_TICK_MS = 250;
const DEFAULT_MAX_HELD_POLLS = 4;
const DEFAULT_MAX_CONNECTIONS = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

class BodyTooLarge extends Error {}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('aborted')));
  });
}

function sendJson(res, status, object) {
  const text = JSON.stringify(object);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function startInbound({
  queue,
  authenticate,
  socketPath,
  socketUid,
  hopGid,
  holdMs = DEFAULT_HOLD_MS,
  tickMs = DEFAULT_TICK_MS,
  maxHeldPolls = DEFAULT_MAX_HELD_POLLS,
  maxConnections = DEFAULT_MAX_CONNECTIONS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  connectionsCheckIntervalMs,
  now = Date.now,
  logger = console,
  count = () => {},
}) {
  let held = 0;

  function holdPoll(res) {
    if (held >= maxHeldPolls) {
      count('polls', 'busy');
      res.writeHead(503).end();
      return;
    }
    held += 1;
    const deadline = now() + holdMs;
    let timer = null;
    let finished = false;
    const finish = () => {
      if (finished) return false;
      finished = true;
      held -= 1;
      if (timer !== null) clearInterval(timer);
      queue.off('enqueued', attempt);
      res.off('close', finish);
      return true;
    };
    function attempt() {
      if (finished) return;
      const leased = queue.lease();
      if (leased !== null) {
        if (!finish()) return;
        count('polls', 'batch');
        sendJson(res, 200, { v: CHANNEL_VERSION, batch: leased.batch, hashes: leased.hashes });
        return;
      }
      if (now() >= deadline) {
        if (!finish()) return;
        count('polls', 'empty');
        sendJson(res, 200, { v: CHANNEL_VERSION, hashes: [] });
      }
    }
    // A caller that went away is not served: its hashes stay queued.
    res.on('close', finish);
    queue.on('enqueued', attempt);
    timer = setInterval(attempt, tickMs);
    attempt();
  }

  function takeVerdicts(res, body) {
    const parsed = parseVerdictsBody(body.toString('utf8'));
    if (parsed === null) {
      count('posts', 'unreadable');
      res.writeHead(400).end();
      return;
    }
    const offered = queue.batchHashes(parsed.batch);
    if (offered === null || !queue.settle(parsed.batch, definitiveAnswers(parsed, offered))) {
      count('posts', 'gone');
      res.writeHead(409).end();
      return;
    }
    count('posts', 'accepted');
    res.writeHead(204).end();
  }

  async function onRequest(req, res) {
    const isPoll = req.method === 'GET' && req.url === PENDING_PATH;
    const isPost = req.method === 'POST' && req.url === VERDICTS_PATH;
    if (!isPoll && !isPost) {
      res.writeHead(404).end();
      return;
    }
    let body;
    try {
      body = await readBody(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLarge && !res.headersSent) {
        res.writeHead(413, { connection: 'close' }).end(() => req.destroy());
        return;
      }
      req.destroy();
      return;
    }
    const verdict = authenticate(req.method, req.url, req.headers, body);
    if (!verdict.ok) {
      count('refused', verdict.reason);
      logger.error(`VerdictHost: VERDICT_HOST_REQUEST_REFUSED reason=${verdict.reason}`);
      res.writeHead(401).end();
      return;
    }
    if (isPoll) {
      if (body.length > 0) {
        res.writeHead(400).end();
        return;
      }
      holdPoll(res);
      return;
    }
    takeVerdicts(res, body);
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      logger.error(
        `VerdictHost: VERDICT_HOST_REQUEST_FAILED error=${String(err?.code ?? err?.name)}`
      );
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.maxConnections = maxConnections;
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  server.maxHeadersCount = 32;
  // How often Node looks for connections past the two timeouts above; its own
  // default is 30 seconds. Set only where a test cannot wait that long.
  if (connectionsCheckIntervalMs !== undefined) {
    server.connectionsCheckingInterval = connectionsCheckIntervalMs;
  }
  // A held poll is a response still being produced, not an idle socket.
  server.keepAliveTimeout = 5000;

  // Binds the hop socket. The socket is made as the slot's uid, so the owner is
  // the process's own; the group is the hop group only if the directory hands
  // new files to it, so the group is read back and checked, as local-socket.js
  // does. A socket whose owner or group is not as set is removed and the start
  // is refused.
  function listenOnHop() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      // 0660 from the instant it exists: 0777 less the umask's 0117.
      const previousUmask = process.umask(0o117);
      try {
        clearStaleSocket(socketPath);
        server.listen(socketPath, () => {
          server.off('error', reject);
          const made = fs.lstatSync(socketPath);
          if (made.uid !== socketUid || made.gid !== hopGid) {
            server.close();
            reject(
              new Error(
                `the inbound socket is owned by uid ${made.uid} gid ${made.gid}, not uid ${socketUid} gid ${hopGid}`
              )
            );
            return;
          }
          fs.chmodSync(socketPath, INBOUND_SOCKET_MODE);
          resolve({
            server,
            address: socketPath,
            close: () =>
              new Promise((done) => {
                server.close(() => done());
                server.closeAllConnections();
              }),
          });
        });
      } catch (err) {
        reject(err);
      } finally {
        process.umask(previousUmask);
      }
    });
  }

  return listenOnHop();
}

module.exports = {
  startInbound,
  PENDING_PATH,
  VERDICTS_PATH,
  MAX_BODY_BYTES,
  DEFAULT_HOLD_MS,
};
