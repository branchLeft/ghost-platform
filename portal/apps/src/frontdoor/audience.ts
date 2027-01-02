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
        signed !== undefined && options.acceptsAccount(signed.address.toLowerCase())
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
