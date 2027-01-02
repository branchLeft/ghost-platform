import type { IncomingMessage, ServerResponse } from 'node:http';
import { refuse } from './app.js';
import { staticFile } from '../shell/staticFiles.js';

/**
 * Sends each request to the shell's sign-in or to the front door. It lives apart from main.ts,
 * which starts the app when imported, so the routing can be tested on its own.
 */

export interface RouterOptions {
  readonly publicOrigin: string;
  /** The identity service's return path. The shell answers it, as it answers /login and /logout. */
  readonly callbackPath: string;
  readonly signIn: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  readonly frontDoor: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  /** Receives one line per error that is answered rather than thrown. */
  readonly onError: (line: string) => void;
  /**
   * The `listed` audience's test. When set, every path is refused with a bare 404 unless it
   * returns true, except `/healthz`, the sign-in start and return paths, `/logout`, and the
   * shell's stylesheet and fonts: those are never refused.
   * Unset, nothing is refused (the `public` audience).
   */
  readonly admits?: ((request: IncomingMessage) => Promise<boolean>) | undefined;
  /**
   * True when the request carries the session cookie and no live session answers it: expired or
   * unknown. A caller `admits` refuses and this test marks stale is sent to `/login` to sign in
   * again, not given the bare 404. A signed-in address that is not listed is still refused with the
   * bare 404. Unset, nobody is sent to sign in.
   */
  readonly staleSession?: ((request: IncomingMessage) => boolean) | undefined;
  /**
   * True when nobody is signed in. A caller `admits` refuses and this test marks signed out is sent
   * to `/login`, so the front door's address leads to the log-in, not to a bare 404. A signed-in
   * address that is not listed is still refused with the bare 404. Unset, nobody is sent to log in.
   */
  readonly signedOut?: ((request: IncomingMessage) => Promise<boolean>) | undefined;
}

// The audience gate says nothing about what is behind it: no page and no words.
const BARE = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

/**
 * Paths answered whoever asks: the health check, the sign-in start and return, sign-out, and the
 * shell's stylesheet and fonts. Those files hold no account or page content, and a signed-out
 * sign-up page cannot render without them.
 */
function isOpenPath(path: string, callbackPath: string): boolean {
  return (
    path === '/healthz' ||
    path === '/login' ||
    path === '/logout' ||
    path === callbackPath ||
    staticFile(path) !== undefined
  );
}

/** Sign-in and sign-out belong to the shell; every other path is the front door's. */
export function createRouter(options: RouterOptions) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let path: string;
    try {
      path = new URL(request.url ?? '/', options.publicOrigin).pathname;
    } catch {
      // A target no URL parser accepts is a bad request. Thrown here, it would end the process.
      return refuse(response, 400, 'BAD_REQUEST');
    }
    try {
      if (
        options.admits !== undefined &&
        !isOpenPath(path, options.callbackPath) &&
        !(await options.admits(request).catch(() => false))
      ) {
        if (
          options.staleSession?.(request) === true ||
          (await options.signedOut?.(request).catch(() => false)) === true
        ) {
          response.writeHead(302, { 'cache-control': 'no-store', location: '/login' });
          response.end();
          return;
        }
        response.writeHead(404, BARE);
        response.end('NOT_FOUND');
        return;
      }
      await (path === '/login' || path === '/logout' || path === options.callbackPath
        ? options.signIn(request, response)
        : options.frontDoor(request, response));
    } catch (error) {
      // Nothing above may leave a rejected promise unhandled: answer, and log the error's name only.
      options.onError(`frontdoor.route ${error instanceof Error ? error.name : 'Error'}`);
      if (!response.headersSent) refuse(response, 500, 'FAILED');
    }
  };
}
