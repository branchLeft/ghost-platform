import type { IncomingMessage } from 'node:http';
import { ConfigError } from '../shell/config.js';
import type { FrontDoorSession } from './app.js';

/**
 * Who may reach the front door at all, from `FRONTDOOR_AUDIENCE`. `listed` (the default, unset)
 * admits only a signed-in, verified address that the account list accepts; `public` admits anybody,
 * as the front door always has. Any other value stops the process at start, and the error names the
 * variable and never its value.
 */
export type Audience = 'listed' | 'public';

export function parseAudience(env: Readonly<Record<string, string | undefined>>): Audience {
  const value = env['FRONTDOOR_AUDIENCE'];
  if (value === undefined || value === 'listed') return 'listed';
  if (value === 'public') return 'public';
  throw new ConfigError("FRONTDOOR_AUDIENCE must be 'listed' or 'public'");
}

/**
 * The listed address a derived sign-up address belongs to: `local+signup@domain` gives
 * `local@domain`, the same domain, and nothing else. Any other address, including a nested
 * `local+signup+signup@domain`, has no listed address behind it and gives `undefined`.
 */
export function listedAddressBehind(address: string): string | undefined {
  const match = /^(.+)\+signup(@[^@]+)$/.exec(address);
  if (!match) return undefined;
  const local = match[1] ?? '';
  if (local.endsWith('+signup')) return undefined;
  return `${local}${match[2] ?? ''}`;
}

/**
 * True for a lower-case address the account list accepts, or the derived sign-up address of one it
 * accepts: the invitation step gives a listed address that is already a login elsewhere the derived
 * address as its prospect login, and only that one.
 */
export function listedAccepts(
  address: string,
  acceptsAccount: (address: string) => boolean
): boolean {
  if (acceptsAccount(address)) return true;
  const behind = listedAddressBehind(address);
  return behind !== undefined && acceptsAccount(behind);
}

/**
 * True when nobody is signed in: the session read returns no session. A signed-in caller, listed or
 * not, is false; so is a failed read, which the admission test already refuses with the bare 404.
 */
export function signedOutTest(
  session: (request: IncomingMessage) => Promise<FrontDoorSession | undefined>
): (request: IncomingMessage) => Promise<boolean> {
  return async (request) => {
    try {
      return (await session(request)) === undefined;
    } catch {
      return false;
    }
  };
}

/**
 * The `listed` admission test: true only for a signed-in, verified session whose address the account
 * list accepts. It never throws; a failed session read is logged by name and refused.
 */
export function listedAdmission(options: {
  readonly session: (request: IncomingMessage) => Promise<FrontDoorSession | undefined>;
  readonly acceptsAccount: (address: string) => boolean;
  readonly onError?: (line: string) => void;
}): (request: IncomingMessage) => Promise<boolean> {
  return async (request) => {
    try {
      const signed = await options.session(request);
      // The account list holds lower-case addresses; a session may return one in capitals.
      return (
        signed !== undefined && listedAccepts(signed.address.toLowerCase(), options.acceptsAccount)
      );
    } catch (error) {
      try {
        options.onError?.(`frontdoor.audience ${error instanceof Error ? error.name : 'Error'}`);
      } catch {
        // Logging must not change an answer.
      }
      return false;
    }
  };
}
