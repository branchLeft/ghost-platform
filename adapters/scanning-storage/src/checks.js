'use strict';

// A Check declares `kind`, `blocking`, and a `run` that must never throw and
// must time out. The adapter runs only the checks whose `blocking` is true --
// an advisory check can never acquire the power to refuse a customer's
// upload by construction, because the adapter never asks it to.
const { tierOf, TIER_TWO } = require('./policy');
const { CANNOT_JUDGE_REASONS } = require('./pdq');

const DEFAULT_TIMEOUT_MS = 2000;

// Resolved by the timer, so a timeout is told apart from a verdict by
// identity and not by anything a verdict source could say.
const TIMED_OUT = Symbol('verdict-timed-out');

// Bounded, single-line text for log output; a rejection need not be an Error
// and may not be printable (null prototype, throwing toString or message).
function describe(value, max) {
  try {
    return String(value?.message ?? value)
      .replace(/\s+/g, ' ')
      .slice(0, max);
  } catch {
    return '<unprintable>';
  }
}

function logUnavailable(logger, reason, digest, cause) {
  if (!logger || typeof logger.error !== 'function') return;
  const error = reason === 'error' ? ` error=${describe(cause, 200)}` : '';
  try {
    logger.error(
      `PdqKnownMaterialCheck: VERDICT_UNAVAILABLE reason=${reason} digest=${JSON.stringify(describe(digest, 128))}${error}`
    );
  } catch {
    // A logger that throws must not turn a hold into a crash.
  }
}

// The verdict keys of these bytes, as a list with no repeats, or null when they
// have none. A primitive answers `hashes`, a list; one that answers a single
// `hash` is read as a list of one. A primitive that throws or resolves to
// anything but usable hashes is the same as no hash: the check must not throw,
// and bytes without a key are never allowed.
async function keysOrNone(computeVerdictKey, buffer, logger, digest) {
  try {
    const keyed = await computeVerdictKey(buffer);
    let hashes = null;
    if (keyed && Array.isArray(keyed.hashes)) hashes = keyed.hashes;
    else if (keyed && typeof keyed.hash === 'string') hashes = [keyed.hash];
    if (
      hashes !== null &&
      hashes.length > 0 &&
      hashes.every((hash) => typeof hash === 'string' && hash.length > 0)
    ) {
      return { keys: [...new Set(hashes)], reason: null };
    }
    const reason = keyed && typeof keyed.reason === 'string' ? keyed.reason : null;
    logUnavailable(logger, `no-perceptual-hash(${describe(keyed && keyed.reason, 40)})`, digest);
    return { keys: null, reason };
  } catch (error) {
    logUnavailable(logger, 'error', digest, error);
  }
  return { keys: null, reason: null };
}

// How serious one answer is, for choosing the answer a file's hashes add up to:
// 3 tier two, 2 tier one (or any answer this code does not recognise, which
// the policy refuses), 1 no answer, 0 clean.
function seriousness(answer) {
  if (answer && answer.classification === 'no-known-match') return 0;
  if (answer && answer.classification === 'unavailable') return 1;
  return tierOf(answer) === TIER_TWO ? 3 : 2;
}

// One lookup of one key against the shared deadline. Never rejects.
async function askAboutKey(verdictClient, key, deadline, digest, logger) {
  try {
    const answer = await Promise.race([verdictClient.getVerdict(key), deadline]);
    if (answer === TIMED_OUT) {
      logUnavailable(logger, 'timeout', digest);
      return {
        kind: 'timeout',
        answer: { classification: 'unavailable', source: 'timeout', evidence: digest },
      };
    }
    return { kind: null, answer };
  } catch (error) {
    logUnavailable(logger, 'error', digest, error);
    return {
      kind: 'error',
      answer: {
        classification: 'unavailable',
        source: 'pdq-known-material-check',
        evidence: digest,
      },
    };
  }
}

// Two things name an upload here and they are never confused. `computeDigest`
// (SHA-256) names the exact bytes: the evidence of every verdict, and what the
// quarantine files are filed under. `computeVerdictKey` is what the hash source
// is asked about: a perceptual hash, the same for near-identical pictures. It
// resolves to `{hash, reason}` and never rejects; a null hash (bytes that are
// not a decodable image) is not asked about at all and is never allowed on that
// basis: the verdict is `unavailable`, which the policy holds.
// Both primitives are injected, so a different hash can replace either.
// `metrics`, when given, is told each outcome and how long it took.
// `logger`, when given, gets one error line per failed lookup.
function createPdqKnownMaterialCheck(
  verdictClient,
  {
    computeDigest,
    computeVerdictKey,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    metrics = null,
    now = Date.now,
    logger = null,
  } = {}
) {
  if (typeof computeDigest !== 'function') {
    throw new Error('createPdqKnownMaterialCheck requires a computeDigest(buffer) function');
  }
  if (typeof computeVerdictKey !== 'function') {
    throw new Error('createPdqKnownMaterialCheck requires a computeVerdictKey(buffer) function');
  }

  return {
    kind: 'media',
    blocking: true,
    // `run` must not throw: a verdict client failure or timeout resolves to
    // an 'unavailable' verdict rather than rejecting, so a single check's
    // outage cannot crash the save() call around it.
    async run(subject) {
      const digest = computeDigest(subject.buffer);
      const { keys, reason } = await keysOrNone(computeVerdictKey, subject.buffer, logger, digest);
      if (keys === null) {
        // No question was put to the hash source, so no latency or error is
        // recorded: only the outcome. A file the check cannot judge whole is
        // marked, so the adapter can refuse it instead of holding it.
        const none = {
          classification: 'unavailable',
          source: 'no-perceptual-hash',
          evidence: digest,
          ...(CANNOT_JUDGE_REASONS.has(reason) ? { cannotJudge: true } : {}),
        };
        if (metrics) metrics.recordVerdict(none.classification);
        return none;
      }
      // One time budget for the whole file: every key is asked at once and
      // all of them share the same deadline.
      const started = now();
      let timer;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      });
      let asks;
      try {
        asks = await Promise.all(
          keys.map((key) => askAboutKey(verdictClient, key, deadline, digest, logger))
        );
      } finally {
        clearTimeout(timer);
      }
      // The most serious answer wins, whatever order the answers arrived in:
      // on a tie the first key in the list keeps it. Clean needs every key clean.
      let chosen = asks[0].answer;
      for (const ask of asks) {
        if (seriousness(ask.answer) > seriousness(chosen)) chosen = ask.answer;
      }
      let errorKind = null;
      if (asks.some((ask) => ask.kind === 'timeout')) errorKind = 'timeout';
      else if (asks.some((ask) => ask.kind === 'error')) errorKind = 'error';
      // The evidence is always the content digest, whatever the client echoes.
      const result = { ...chosen, evidence: digest };
      if (metrics) {
        metrics.observeVerdictSeconds((now() - started) / 1000);
        metrics.recordVerdict(result.classification);
        if (errorKind) metrics.recordVerdictError(errorKind);
      }
      return result;
    },
  };
}

module.exports = { createPdqKnownMaterialCheck, DEFAULT_TIMEOUT_MS };
