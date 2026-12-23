'use strict';

const path = require('node:path');
const { VerdictHostConfigError } = require('./config-error');

// The host end reads its settings from the environment, once, at start. A
// missing or malformed value is a start-time error that names the variable,
// never a default that guesses: an unconfigured host end must not run.

function requireAbsolutePath(env, name, suffix) {
  const value = env[name];
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new VerdictHostConfigError(`${name} must be an absolute path`);
  }
  if (suffix !== undefined && !value.endsWith(suffix)) {
    throw new VerdictHostConfigError(`${name} must end in ${suffix}`);
  }
  return value;
}

function wholeNumber(env, name, fallback, { min = 1, max = 2 ** 31 - 1 } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new VerdictHostConfigError(`${name} must be a whole number between ${min} and ${max}`);
  }
  return Number(raw);
}

// A numeric identity: a uid or a gid. Never defaulted and never root: an
// unconfigured host end must not run, and a socket made as root is every
// slot's. The name is in the message so a unit that forgot it is found at once.
function requireIdentity(env, name, what = "the slot's own id") {
  const value = env[name];
  if (
    typeof value !== 'string' ||
    !/^[1-9][0-9]{0,9}$/.test(value) ||
    Number(value) > 2 ** 31 - 1
  ) {
    throw new VerdictHostConfigError(`${name} is required: a whole number of 1 or more, ${what}`);
  }
  return Number(value);
}

function readConfig(env) {
  const socketPath = requireAbsolutePath(env, 'VERDICT_HOST_SOCKET');
  const inboundSocketPath = requireAbsolutePath(env, 'VERDICT_HOST_INBOUND_SOCKET');
  if (inboundSocketPath === socketPath) {
    throw new VerdictHostConfigError(
      'VERDICT_HOST_INBOUND_SOCKET must not be the local socket named by VERDICT_HOST_SOCKET'
    );
  }
  const mode = env.VERDICT_HOST_SOCKET_MODE ?? '600';
  if (!/^[0-7]{3}$/.test(mode)) {
    throw new VerdictHostConfigError('VERDICT_HOST_SOCKET_MODE must be three octal digits');
  }
  return {
    socketPath,
    socketMode: parseInt(mode, 8),
    socketUid: requireIdentity(env, 'VERDICT_HOST_SOCKET_UID'),
    socketGid: requireIdentity(env, 'VERDICT_HOST_SOCKET_GID'),
    inboundSocketPath,
    hopGid: requireIdentity(
      env,
      'VERDICT_HOST_HOP_GID',
      "the machine's hop group, the one group the listener and every slot share"
    ),
    journalFile: requireAbsolutePath(env, 'VERDICT_HOST_JOURNAL'),
    verifyKeyFile: requireAbsolutePath(env, 'VERDICT_HOST_VERIFY_KEY_FILE'),
    metricsFile: requireAbsolutePath(env, 'VERDICT_HOST_METRICS_FILE', '.prom'),
    holdMs: wholeNumber(env, 'VERDICT_HOST_HOLD_MS', 30_000),
    leaseMs: wholeNumber(env, 'VERDICT_HOST_LEASE_MS', 120_000),
    reofferDelayMs: wholeNumber(env, 'VERDICT_HOST_REOFFER_DELAY_MS', 30_000),
    verdictTtlMs: wholeNumber(env, 'VERDICT_HOST_VERDICT_TTL_MS', 600_000),
    askWaitMs: wholeNumber(env, 'VERDICT_HOST_ASK_WAIT_MS', 1000),
    maxQueued: wholeNumber(env, 'VERDICT_HOST_MAX_QUEUED', 10_000),
    replayWindowSeconds: wholeNumber(env, 'VERDICT_HOST_REPLAY_WINDOW_SECONDS', 60, { max: 3600 }),
  };
}

module.exports = { readConfig };
