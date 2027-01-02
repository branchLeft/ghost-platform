import { readFileSync, statSync } from 'node:fs';
import type { Logger } from './log.js';
import type { MailClass } from './mailClass.js';

export interface ThrottleOptions {
  /** Re-read on mtime change (see reload()) — takes precedence over envMessagesPerHour when present. */
  configPath?: string;
  envMessagesPerHour: number;
  /**
   * Messages per hour held back for sign-in mail (`transactional`): a bulk
   * (newsletter) message is refused while the bucket holds no more than this
   * many tokens, so newsletters cannot starve a sign-in link. The total is
   * unchanged. Defaults to SIGN_IN_RESERVED_PER_HOUR.
   */
  signInReservedPerHour?: number;
  now?: () => number;
  log?: Logger;
}

export interface Throttle {
  /**
   * Consumes one token if available. Never blocks — a caller with no token waits for a later call.
   * A `bulk` message may take a token only while more than the sign-in reserve remains.
   */
  tryTake(messageClass?: MailClass): boolean;
  /** Re-reads configPath if its mtime changed since the last reload; a no-op otherwise. */
  reload(): void;
  currentRate(): number;
}

const DEFAULT_MESSAGES_PER_HOUR = 50;
const SECONDS_PER_HOUR = 3600;

/** Sign-in mail's share of the hourly total, kept back from newsletters. See throttle.md. */
export const SIGN_IN_RESERVED_PER_HOUR = 10;

/**
 * Token bucket in messages/hour, starting with exactly one grace token:
 * no burst on restart, but no wait for the very first message.
 * See throttle.md#createthrottle.
 */
export function createThrottle(opts: ThrottleOptions): Throttle {
  const now = opts.now ?? (() => Date.now() / 1000);
  let messagesPerHour =
    opts.envMessagesPerHour > 0 ? opts.envMessagesPerHour : DEFAULT_MESSAGES_PER_HOUR;
  const signInReservedCap = opts.signInReservedPerHour ?? SIGN_IN_RESERVED_PER_HOUR;
  let tokens = Math.min(1, messagesPerHour);
  let lastRefillAt = now();
  let lastMtimeMs: number | undefined;

  function refill(): void {
    const nowSeconds = now();
    const elapsedHours = (nowSeconds - lastRefillAt) / SECONDS_PER_HOUR;
    if (elapsedHours > 0) {
      tokens = Math.min(messagesPerHour, tokens + elapsedHours * messagesPerHour);
      lastRefillAt = nowSeconds;
    }
  }

  function reload(): void {
    if (!opts.configPath) {
      return;
    }
    let mtimeMs: number;
    try {
      mtimeMs = statSync(opts.configPath).mtimeMs;
    } catch {
      // Missing file — keep the previously effective rate rather than
      // falling back to the env/default value, which would look like a
      // silent rate change on every operator typo in the path.
      return;
    }
    if (mtimeMs === lastMtimeMs) {
      return;
    }
    lastMtimeMs = mtimeMs;
    try {
      const raw = JSON.parse(readFileSync(opts.configPath, 'utf8')) as {
        messagesPerHour?: unknown;
      };
      if (typeof raw.messagesPerHour === 'number' && raw.messagesPerHour > 0) {
        if (raw.messagesPerHour !== messagesPerHour) {
          opts.log?.info('throttle_reload', {
            previousRate: messagesPerHour,
            newRate: raw.messagesPerHour,
          });
        }
        messagesPerHour = raw.messagesPerHour;
      }
    } catch {
      // Malformed JSON — keep the previously effective rate.
    }
  }

  return {
    tryTake(messageClass: MailClass = 'transactional') {
      refill();
      // Recomputed from the current rate on every call, so a reload takes effect at once.
      // Capped at rate - 1: bulk always keeps a share, even at a rate of 10 an hour or less.
      const floor =
        messageClass === 'bulk' ? Math.max(0, Math.min(signInReservedCap, messagesPerHour - 1)) : 0;
      if (tokens - 1 >= floor) {
        tokens -= 1;
        return true;
      }
      return false;
    },
    reload,
    currentRate() {
      return messagesPerHour;
    },
  };
}
