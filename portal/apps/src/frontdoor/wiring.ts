import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FrontDoorSession } from './app.js';
import type { FrontDoorConfig } from './config.js';
import { listedAdmission, signedOutTest } from './audience.js';
import { createRouter } from './router.js';

/**
 * What the route needs from the running process. Kept apart from main.ts, which
 * starts the server when imported, so the audience wiring can be tested.
 */
export interface FrontDoorRouteDeps {
  readonly session: (request: IncomingMessage) => Promise<FrontDoorSession | undefined>;
  readonly signIn: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  readonly frontDoor: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  readonly callbackPath: string;
  readonly onError: (line: string) => void;
  /** The shell's stale-cookie test: an expired or unknown session cookie is sent to sign in again. */
  readonly staleSession?: ((request: IncomingMessage) => boolean) | undefined;
}

/**
 * The front door's request route, built from the loaded configuration. The setting
 * `config.audience` decides the admission test: `listed` passes one, so a caller who
 * is not signed in with a listed address is refused (and nobody at all when the account list
 * is `everyone`); `public` passes none.
 */
export function createFrontDoorRoute(config: FrontDoorConfig, deps: FrontDoorRouteDeps) {
  return createRouter({
    publicOrigin: config.publicOrigin,
    callbackPath: deps.callbackPath,
    signIn: deps.signIn,
    frontDoor: deps.frontDoor,
    onError: deps.onError,
    staleSession: deps.staleSession,
    signedOut: signedOutTest(deps.session),
    admits:
      config.audience === 'listed'
        ? // A private audience admits only the listed addresses. `everyone` in the account list is
          // for asking for an account, never for entry: while the audience is private, nobody gets in.
          config.accountsEveryone
          ? () => Promise.resolve(false)
          : listedAdmission({
              session: deps.session,
              acceptsAccount: config.acceptsAccount,
              onError: deps.onError,
            })
        : undefined,
  });
}
