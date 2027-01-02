import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEMO_REQUEST_CONTENT_SECURITY_POLICY,
  PORTAL_CONTENT_SECURITY_POLICY,
} from '../contentSecurityPolicy.js';
import { renderPage } from '../shell/html.js';
import { staticFile } from '../shell/staticFiles.js';
import { handleAccount, type AccountDeps, type AccountPorts } from './accountRoute.js';
import { handleDemoRequest, type DemoRequestPorts } from './demoRequestRoute.js';
import type { DemoRequestChoices } from './demoRequestPage.js';
import { LOOK_SCRIPT, LOOK_SCRIPT_PATH } from './lookScript.js';
import { handleEnd, type EndPorts } from './endRoute.js';
import { handleExtension, type ExtensionDeps } from './extensionRoute.js';
import { handleProvision, type ProvisionPorts } from './provisionRoute.js';
import { refusalPage } from './refusalPage.js';
import { handleSignup, type SignupPorts } from './signupRoute.js';
import { handleTrial, type TrialPorts } from './trialRoute.js';
import { handleTrialOpen, TRIAL_OPEN_PATH, type TrialSignInSettings } from './trialSignIn.js';
import { createAttemptCeiling } from 'ghost-platform-request-guard/dist/index.js';
import type { LogoCheckOptions } from './logoCheck.js';
import type { RequestLimits } from './requestLimit.js';
import { unfilledSlots } from './placeholderGuard.js';
import { FORM_PATHS, LOGO_COPY, LOGO_ROUTES, ROUTE_COPY, unfilledInCopy } from './copyRegistry.js';

/**
 * The front door's HTTP surface: six paths, one origin check on every post,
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
  /** The demo zone the site addresses sit under, from `FRONTDOOR_DEMO_ZONE`. */
  readonly demoZone: string;
  /** Reads the signed-in session from a request; undefined is signed out. A throw is a 503. */
  readonly session: (request: IncomingMessage) => Promise<FrontDoorSession | undefined>;
  readonly demo: DemoRequestPorts &
    ProvisionPorts &
    EndPorts &
    SignupPorts &
    AccountPorts &
    TrialPorts;
  /** Whether an address may ask for an account. */
  readonly acceptsAccount: AccountDeps['accepts'];
  /** How often one place, one address and one email domain may ask in a day. */
  readonly limits: RequestLimits;
  /** The time in milliseconds; a test's own, or the real one. */
  readonly now?: (() => number) | undefined;
  /** The pause before an account request is answered; a test's own, or a real one. */
  readonly wait?: AccountDeps['wait'] | undefined;
  readonly choices: DemoRequestChoices;
  readonly logo: LogoCheckOptions;
  /**
   * Set by `PORTAL_ALLOW_PLACEHOLDER_COPY=1`, for a ring under inspection. Otherwise a page
   * with an unfilled placeholder is never sent: it is refused, and the slot names are logged once.
   */
  readonly allowPlaceholderCopy?: boolean;
  /**
   * The trial holder's one self-service extension. Undefined leaves `/extension` unmounted: it is
   * answered 404, as any other path the front door does not serve.
   */
  readonly extension?: ExtensionDeps | undefined;
  /** Where a person reports a problem on the sign-up form; undefined leaves the line out. */
  readonly problemEmail?: string | undefined;
  /** Signing in to a trial's admin; undefined offers no button and no `/trial/open`. */
  readonly trialSignIn?: TrialSignInSettings | undefined;
  /** Receives one line per swallowed error: the step and the error's name only. */
  readonly onError?: (line: string) => void;
  /** Set by `PORTAL_ALPHA_OWNER_SUBJECT`: the one subject who may sign up with no trial during the alpha. */
  readonly alphaOwnerSubject?: string;
  /** Set by `PORTAL_ALPHA_OWNER_ADDRESS`: the verified address that may too. */
  readonly alphaOwnerAddress?: string;
}

/** Sign-in links one address may have in ten minutes. */
export const SIGN_IN_LINKS_PER_WINDOW = 20;
const SIGN_IN_WINDOW_MS = 10 * 60 * 1000;

/** A posted form carries a logo, base64, so its body is larger than a form of text. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** An account request is an address and two names, from anybody at all. */
const MAX_ACCOUNT_BODY_BYTES = 8 * 1024;

const HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': PORTAL_CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
};

function send(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  type = 'text/html; charset=utf-8',
  policy: string = PORTAL_CONTENT_SECURITY_POLICY
): void {
  response.writeHead(status, {
    ...HEADERS,
    'content-security-policy': policy,
    'content-type': type,
  });
  response.end(body);
}

/** The one way the front door refuses: the page and its headers. The router uses it too. */
export const refuse = (response: ServerResponse, status: number, code: string): void =>
  send(response, status, refusalPage(code));

async function readForm(
  request: IncomingMessage,
  limit: number
): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) return undefined;
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function createFrontDoor(options: FrontDoorOptions) {
  const now = options.now ?? Date.now;
  const report = (step: string, error: unknown): void => {
    if (options.onError === undefined) return;
    try {
      options.onError(`frontdoor.${step} ${error instanceof Error ? error.name : 'Error'}`);
    } catch {
      // Logging must not change an answer.
    }
  };

  // The slot names are logged once per process, and only the names.
  let loggedWithheld = false;
  const withheld = (slots: readonly string[]): void => {
    if (loggedWithheld || options.onError === undefined) return;
    loggedWithheld = true;
    options.onError(JSON.stringify({ event: 'frontdoor.copy_withheld', slots }));
  };

  const signInLinks = createAttemptCeiling({
    limit: SIGN_IN_LINKS_PER_WINDOW,
    windowMs: SIGN_IN_WINDOW_MS,
    maxSources: 100_000,
    onFull: 'evict-oldest',
  });

  // A form is closed when the copy it can show holds an unfilled slot, on GET and POST alike: a
  // route whose result page is unfilled is refused before its form is served. The logo words count
  // only on the request form, and only when logos are on. Decided once, at start, from the copy
  // itself. Map: path to its unfilled slot names.
  const closed = new Map<string, string[]>();
  for (const path of FORM_PATHS) {
    const logoWords = options.choices.logos && LOGO_ROUTES.includes(path);
    const modules = logoWords ? [...ROUTE_COPY[path], ...LOGO_COPY] : ROUTE_COPY[path];
    const slots = unfilledInCopy(modules);
    if (slots.length > 0) closed.set(path, slots);
  }

  /** A route's result as the page that is sent, or the refusal it amounts to. */
  function answer(
    response: ServerResponse,
    result: {
      status: number;
      body: string;
      location?: string | undefined;
      retryAfterSeconds?: number | undefined;
    },
    isForm: boolean
  ): void {
    if (result.status === 405) return refuse(response, 405, 'METHOD_NOT_ALLOWED');
    if (result.location !== undefined) {
      response.writeHead(result.status, { ...HEADERS, location: result.location });
      response.end();
      return;
    }
    if ('retryAfterSeconds' in result && result.retryAfterSeconds !== undefined) {
      response.setHeader('retry-after', String(result.retryAfterSeconds));
      return refuse(response, result.status, 'TOO_MANY_TODAY');
    }
    const page =
      result.body === ''
        ? ''
        : renderPage({
            title: 'PublicPress',
            nav: [],
            signOutLabel: 'Log out',
            body: result.body,
          });
    const slots = unfilledSlots(page);
    if (slots.length > 0 && options.allowPlaceholderCopy !== true) {
      withheld(slots);
      // A signed-out caller keeps its 401; every other refusal is a 404, never a 5xx.
      return result.status === 401
        ? send(response, 401, 'UNAUTHORIZED')
        : send(response, 404, 'NOT_FOUND');
    }
    return send(
      response,
      result.status,
      page,
      undefined,
      isForm ? DEMO_REQUEST_CONTENT_SECURITY_POLICY : PORTAL_CONTENT_SECURITY_POLICY
    );
  }

  return async function frontDoor(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    let path: string;
    let query: URLSearchParams;
    try {
      ({ pathname: path, searchParams: query } = new URL(request.url ?? '/', options.publicOrigin));
    } catch {
      // A target no URL parser accepts (for example `//[`) is a bad request, not a crash.
      return refuse(response, 400, 'BAD_REQUEST');
    }
    const method = request.method ?? 'GET';
    // The one path that answers a signed-out caller with success: the process is up. It reads no
    // session and no database, so what probes it learns is that the front door answers, no more.
    if (path === '/healthz') {
      return method === 'GET' || method === 'HEAD'
        ? send(response, 200, 'OK')
        : refuse(response, 405, 'METHOD_NOT_ALLOWED');
    }
    // The form's one script: our own file, served as text from the same source the form reads.
    if (path === LOOK_SCRIPT_PATH) {
      return method === 'GET' || method === 'HEAD'
        ? send(response, 200, LOOK_SCRIPT, 'text/javascript; charset=utf-8')
        : refuse(response, 405, 'METHOD_NOT_ALLOWED');
    }
    // The shell's stylesheet and fonts, from the table the tenant portal shares. Read before any session.
    const asset = staticFile(path);
    if (asset !== undefined) {
      return method === 'GET' || method === 'HEAD'
        ? send(response, 200, asset.body, asset.type)
        : refuse(response, 405, 'METHOD_NOT_ALLOWED');
    }
    const isForm = path === '/' || path === '/request';
    const isProvision = path === '/provision';
    const isEnd = path === '/end';
    const isSignup = path === '/signup';
    const isAccount = path === '/account';
    const isTrial = path === '/trial';
    const isTrialOpen = path === TRIAL_OPEN_PATH && options.trialSignIn !== undefined;
    const isExtension = path === '/extension';
    if (
      !isForm &&
      !isProvision &&
      !isEnd &&
      !isSignup &&
      !isAccount &&
      !isTrial &&
      !isTrialOpen &&
      !isExtension
    ) {
      return refuse(response, 404, 'NOT_FOUND');
    }
    if (method === 'POST' && request.headers.origin !== options.publicOrigin) {
      return refuse(response, 403, 'FORBIDDEN');
    }

    let session: FrontDoorSession | undefined;
    if (isAccount) {
      // Asking for an account is for someone who has none, so a request to ask (POST) reads no
      // session. The form (GET) reads one only to send a signed-in caller home; if that read fails
      // it is reported, and the form is shown as it is for anyone.
      if (method === 'GET') {
        try {
          session = await options.session(request);
        } catch (error) {
          report('session', error);
        }
      }
    } else {
      try {
        session = await options.session(request);
      } catch (error) {
        report('session', error);
        return refuse(response, 503, 'UNAVAILABLE');
      }
    }
    // Someone signed in already has a log-in, so the account form sends them to the front page.
    if (isAccount && method === 'GET' && session !== undefined) {
      response.writeHead(302, { ...HEADERS, location: '/' });
      response.end();
      return;
    }

    // A closed form is refused before its body is read and before any handler acts. The session
    // was read above, so a signed-out caller on a closed form still gets 401.
    const closedSlots = closed.get(path);
    if (closedSlots !== undefined && options.allowPlaceholderCopy !== true) {
      withheld(closedSlots);
      return session === undefined && !isAccount
        ? send(response, 401, 'UNAUTHORIZED')
        : send(response, 404, 'NOT_FOUND');
    }

    const extension = options.extension;
    if (isExtension && extension === undefined) return refuse(response, 404, 'NOT_FOUND');

    try {
      if (isTrialOpen && options.trialSignIn !== undefined) {
        const opened = await handleTrialOpen(
          { method, verifiedAddress: session?.address, query },
          {
            ports: options.demo,
            settings: options.trialSignIn,
            limit: (address) => {
              const verdict = signInLinks.attempt(address, now());
              return verdict.allowed ? undefined : verdict.retryAfterSeconds;
            },
            now: () => new Date(now()),
            log: options.onError,
          }
        );
        if (opened.location !== undefined) {
          response.writeHead(opened.status, {
            ...HEADERS,
            'referrer-policy': 'no-referrer',
            location: opened.location,
          });
          response.end();
          return;
        }
        return answer(response, opened, isForm);
      }
      let fields: Readonly<Record<string, string | undefined>> = {};
      if (method === 'POST') {
        const form = await readForm(request, isAccount ? MAX_ACCOUNT_BODY_BYTES : MAX_BODY_BYTES);
        if (form === undefined) return refuse(response, 413, 'TOO_LARGE');
        fields = Object.fromEntries(form.entries());
      }
      const result = isAccount
        ? await handleAccount(
            { method, fields },
            {
              ports: options.demo,
              accepts: options.acceptsAccount,
              limit: (address) => options.limits.account(request, address, now()),
              wait: options.wait,
            }
          )
        : isExtension && extension !== undefined
          ? await handleExtension({ method, verifiedAddress: session?.address, fields }, extension)
          : isTrial
            ? await handleTrial(
                {
                  method,
                  verifiedAddress: session?.address,
                  verifiedSubject: session?.subject,
                },
                {
                  ports: options.demo,
                  signupOwner: {
                    subject: options.alphaOwnerSubject,
                    address: options.alphaOwnerAddress,
                  },
                  demoZone: options.demoZone,
                  zone: options.trialSignIn?.zone,
                  extensionMounted: extension !== undefined,
                }
              )
            : isSignup
              ? await handleSignup(
                  {
                    method,
                    verifiedSubject: session?.subject,
                    verifiedAddress: session?.address,
                    fields,
                  },
                  {
                    ports: options.demo,
                    limit: (address) => options.limits.signup(request, address, now()),
                    problemEmail: options.problemEmail,
                    ...(options.alphaOwnerSubject === undefined
                      ? {}
                      : { alphaOwnerSubject: options.alphaOwnerSubject }),
                    ...(options.alphaOwnerAddress === undefined
                      ? {}
                      : { alphaOwnerAddress: options.alphaOwnerAddress }),
                  }
                )
              : isEnd
                ? await handleEnd(
                    { method, verifiedAddress: session?.address },
                    { ports: options.demo }
                  )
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
                      {
                        ports: options.demo,
                        choices: options.choices,
                        logo: options.logo,
                        signupOwner: {
                          subject: options.alphaOwnerSubject,
                          address: options.alphaOwnerAddress,
                        },
                        problemEmail: options.problemEmail,
                      }
                    );
      return answer(response, result, isForm);
    } catch (error) {
      report('route', error);
      return refuse(response, 500, 'FAILED');
    }
  };
}
