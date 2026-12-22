import type { IncomingMessage, ServerResponse } from 'node:http';
import { PORTAL_CONTENT_SECURITY_POLICY } from '../contentSecurityPolicy.js';
import { renderPage, STYLESHEET } from '../shell/html.js';
import { handleDemoRequest, type DemoRequestPorts } from './demoRequestRoute.js';
import type { DemoRequestChoices } from './demoRequestPage.js';
import { handleEnd, type EndPorts } from './endRoute.js';
import { handleProvision, type ProvisionPorts } from './provisionRoute.js';
import { handleSignup, type SignupPorts } from './signupRoute.js';
import type { LogoCheckOptions } from './logoCheck.js';

/**
 * The front door's HTTP surface: five paths, one origin check on every post,
 * and the security headers every portal page carries. It holds no storage
 * and no socket of its own: the routes take their ports from the entry point,
 * and the signed-in address comes from `session`, which is the one seam the
 * identity service fills.
 */

/** The identity session a request carries; undefined when nobody is signed in. */
export interface FrontDoorSession {
  readonly subject: string;
  readonly address: string;
}

export interface FrontDoorOptions {
  readonly publicOrigin: string;
  /** Reads the signed-in session from a request; undefined is signed out. A throw is a 503. */
  readonly session: (request: IncomingMessage) => Promise<FrontDoorSession | undefined>;
  readonly demo: DemoRequestPorts & ProvisionPorts & EndPorts & SignupPorts;
  readonly choices: DemoRequestChoices;
  readonly logo: LogoCheckOptions;
  /** Receives one line per swallowed error: the step and the error's name only. */
  readonly onError?: (line: string) => void;
}

/** A posted form carries a logo, base64, so its body is larger than a form of text. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': PORTAL_CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
};

function send(
  response: ServerResponse,
  status: number,
  body: string,
  type = 'text/html; charset=utf-8'
): void {
  response.writeHead(status, { ...HEADERS, 'content-type': type });
  response.end(body);
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function createFrontDoor(options: FrontDoorOptions) {
  const report = (step: string, error: unknown): void => {
    if (options.onError === undefined) return;
    try {
      options.onError(`frontdoor.${step} ${error instanceof Error ? error.name : 'Error'}`);
    } catch {
      // Logging must not change an answer.
    }
  };

  return async function frontDoor(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    let path: string;
    try {
      path = new URL(request.url ?? '/', options.publicOrigin).pathname;
    } catch {
      // A target no URL parser accepts (for example `//[`) is a bad request, not a crash.
      return send(response, 400, 'BAD_REQUEST');
    }
    const method = request.method ?? 'GET';
    // The one path that answers a signed-out caller with success: the process is up. It reads no
    // session and no database, so what probes it learns is that the front door answers, no more.
    if (path === '/healthz') {
      return method === 'GET' || method === 'HEAD'
        ? send(response, 200, 'OK')
        : send(response, 405, 'METHOD_NOT_ALLOWED');
    }
    // The shell's stylesheet, the same string the tenant portal serves. Read before any session.
    if (path === '/shell.css') {
      return method === 'GET' || method === 'HEAD'
        ? send(response, 200, STYLESHEET, 'text/css; charset=utf-8')
        : send(response, 405, 'METHOD_NOT_ALLOWED');
    }
    const isForm = path === '/' || path === '/request';
    const isProvision = path === '/provision';
    const isEnd = path === '/end';
    const isSignup = path === '/signup';
    if (!isForm && !isProvision && !isEnd && !isSignup) return send(response, 404, 'NOT_FOUND');
    if (method === 'POST' && request.headers.origin !== options.publicOrigin) {
      return send(response, 403, 'FORBIDDEN');
    }

    let session: FrontDoorSession | undefined;
    try {
      session = await options.session(request);
    } catch (error) {
      report('session', error);
      return send(response, 503, 'UNAVAILABLE');
    }

    try {
      let fields: Readonly<Record<string, string | undefined>> = {};
      if (method === 'POST') {
        const form = await readForm(request);
        if (form === undefined) return send(response, 413, 'TOO_LARGE');
        fields = Object.fromEntries(form.entries());
      }
      const result = isSignup
        ? await handleSignup(
            {
              method,
              verifiedSubject: session?.subject,
              verifiedAddress: session?.address,
              fields,
            },
            { ports: options.demo }
          )
        : isEnd
          ? await handleEnd({ method, verifiedAddress: session?.address }, { ports: options.demo })
          : isProvision
            ? await handleProvision(
                { method, verifiedAddress: session?.address },
                { ports: options.demo }
              )
            : await handleDemoRequest(
                {
                  method,
                  verifiedSubject: session?.subject,
                  verifiedAddress: session?.address,
                  fields,
                },
                { ports: options.demo, choices: options.choices, logo: options.logo }
              );
      return send(
        response,
        result.status,
        result.body === ''
          ? ''
          : renderPage({
              title: 'FRONT_DOOR_TITLE',
              nav: [],
              signOutLabel: 'SIGN_OUT',
              body: result.body,
            })
      );
    } catch (error) {
      report('route', error);
      return send(response, 500, 'FAILED');
    }
  };
}
