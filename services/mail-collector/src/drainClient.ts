import type { DrainTarget } from './descriptorTargets.js';
import type { DrainTokenFor } from './drainTokens.js';

/** The wire shape GET /drain hands back -- see services/mailgun-shim/src/routes/drain.ts's own WireMessage; this collector is the one caller of that contract. */
export interface WireMessage {
  id: string;
  domain: string;
  emailId: string | null;
  from: string;
  to: string;
  toName?: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers: Record<string, string>;
  drainCount: number;
  /** Present only for a message submitted to the spool over SMTP. */
  smtp?: boolean;
}

export interface DrainAck {
  id: string;
  drainCount: number;
}

export interface AckResult {
  acked: string[];
  alreadyHandled: string[];
  unknown: string[];
}

export interface OutcomeReport {
  id: string;
  drainCount: number;
  outcome: 'delivered' | 'failed';
  severity?: 'permanent' | 'temporary';
  code?: number;
  message?: string;
}

/** A recipient's complaint about a drained message. The spool accepts it only once it is built to (see arf/README.md). */
export interface ComplainedReport {
  id: string;
  drainCount: number;
  outcome: 'complained';
}

export interface OutcomeResult {
  recorded: string[];
  alreadyHandled: string[];
  unknown: string[];
}

export interface DrainClient {
  /** One GET /drain call against `target`, held open server-side for up to that shim's own holdMs. */
  drain(target: DrainTarget, signal?: AbortSignal): Promise<WireMessage[]>;
  ack(target: DrainTarget, acks: DrainAck[], signal?: AbortSignal): Promise<AckResult>;
}

/** Kept apart from DrainClient so the drain loop's own doubles never need it. */
export interface OutcomeClient {
  /** POST /drain/outcomes: the receiving MTA's final word on messages already acked. The spool serves it only when opted in; otherwise this rejects (404) and the caller retries later. */
  reportOutcomes(
    target: DrainTarget,
    outcomes: Array<OutcomeReport | ComplainedReport>,
    signal?: AbortSignal
  ): Promise<OutcomeResult>;
}

export interface DrainClientOptions {
  /**
   * The shared token, sent to every host when no `tokenFor` is given. Production
   * passes `tokenFor` (see drainTokens.ts) and leaves this out.
   */
  drainToken?: string;
  /** The bearer token for one host's call. Asked on every call, so a changed token file is seen at once. */
  tokenFor?: DrainTokenFor;
  /** Client-side timeout for one GET /drain call -- must exceed the target's own holdMs or every long-poll reads as a failure. */
  drainTimeoutMs: number;
  /** Client-side timeout for one POST /drain/ack call. Default ACK_TIMEOUT_MS. */
  ackTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * How long an ack may go unanswered. A stop waits for the ack in hand, so this
 * is below the time a stop is usually given, and above the 5 s the spool may
 * itself wait for its database.
 */
export const ACK_TIMEOUT_MS = 10_000;

/**
 * The collector's only outbound HTTP surface into a drained host: GET
 * /drain and POST /drain/ack, exactly as services/mailgun-shim/src/routes/
 * drain.ts documents them. Never imports that route -- each service here
 * is an independent package, and this client is proven against it by
 * running the real thing (docker-proof/), not by sharing code with it.
 */
export function createDrainClient(opts: DrainClientOptions): DrainClient & OutcomeClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const sharedToken = opts.drainToken;
  const tokenFor: DrainTokenFor =
    opts.tokenFor ??
    (async () => {
      if (sharedToken === undefined || sharedToken === '') {
        throw new Error('no drain token configured');
      }
      return sharedToken;
    });

  async function drain(target: DrainTarget, signal?: AbortSignal): Promise<WireMessage[]> {
    const token = await tokenFor(target);
    const timeout = AbortSignal.timeout(opts.drainTimeoutMs);
    const combined = signal ? anySignal([signal, timeout]) : timeout;
    const res = await doFetch(`${target.baseUrl}/drain`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: combined,
    });
    if (!res.ok) {
      throw new Error(`GET ${target.baseUrl}/drain -> ${res.status}`);
    }
    const body = (await res.json()) as { messages: WireMessage[] };
    return body.messages;
  }

  async function ack(
    target: DrainTarget,
    acks: DrainAck[],
    signal?: AbortSignal
  ): Promise<AckResult> {
    const token = await tokenFor(target);
    const timeout = AbortSignal.timeout(opts.ackTimeoutMs ?? ACK_TIMEOUT_MS);
    const res = await doFetch(`${target.baseUrl}/drain/ack`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ acks }),
      signal: signal ? anySignal([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      throw new Error(`POST ${target.baseUrl}/drain/ack -> ${res.status}`);
    }
    return (await res.json()) as AckResult;
  }

  async function reportOutcomes(
    target: DrainTarget,
    outcomes: Array<OutcomeReport | ComplainedReport>,
    signal?: AbortSignal
  ): Promise<OutcomeResult> {
    const token = await tokenFor(target);
    const res = await doFetch(`${target.baseUrl}/drain/outcomes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ outcomes }),
      // A stop's signal is combined with the timeout, never used alone: a
      // report the server never answers must still give up.
      signal: signal
        ? anySignal([signal, AbortSignal.timeout(opts.drainTimeoutMs)])
        : AbortSignal.timeout(opts.drainTimeoutMs),
    });
    if (!res.ok) {
      throw new Error(`POST ${target.baseUrl}/drain/outcomes -> ${res.status}`);
    }
    return (await res.json()) as OutcomeResult;
  }

  return { drain, ack, reportOutcomes };
}

/**
 * Node's `AbortSignal.any` exists from v20, but this file's own dependency
 * floor is whatever `@types/node` ships as `^26.0.0` -- a plain fallback
 * costs nothing and keeps this module honest about what it actually needs.
 */
function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals);
  }
  /* v8 ignore start -- unreachable on this service's pinned Node (.nvmrc:
   * v26.15.1, where AbortSignal.any has existed since v20). Kept as a
   * defensive fallback rather than an assumed invariant, the same choice
   * services/mailgun-shim/src/routes/drain.ts makes for its own narrower
   * body-shape check, in case that pin is ever relaxed. */
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
  /* v8 ignore stop */
}
