import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TokenVerifier } from 'ghost-platform-identity/dist/index.js';
import { createClientLimit, type ClientLimitOptions } from './clientLimit.js';
import { assertCookiePrefix, cookieName, parseCookies, setCookie } from './cookies.js';
import { portalErrorLine, signInRefusedLine, type PortalErrorStep } from './errorLine.js';
import { escapeHtml, renderPage, type NavItem, type PageBrand, type PageTheme } from './html.js';
import { STATIC_FILES } from './staticFiles.js';
import { PORTAL_CONTENT_SECURITY_POLICY } from '../contentSecurityPolicy.js';
import {
  authorizeUrl,
  endSessionUrl,
  expiryOf,
  exchangeCode,
  newPkce,
  type OidcClient,
} from './oidc.js';
import { PendingLoginSealer } from './pendingLogin.js';
import { ExpiringStore, SpentLogins, type SessionRecord } from './sessions.js';

const LOGIN_TTL_SECONDS = 600;
const DEFAULT_SESSION_SECONDS = 3600;
/**
 * How long the session cookie outlives the server session it names. The server still refuses an
 * expired session, but the browser keeps the cookie, so an expired visitor is recognised as stale
 * and sent to sign in again rather than given a bare 404 for having no cookie.
 */
const SESSION_COOKIE_GRACE_SECONDS = 7 * 24 * 3600;
const TOKEN_EXCHANGE_TIMEOUT_MS = 5000;

const MAX_FORM_BYTES = 4096;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': PORTAL_CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  // Not `no-referrer`: with that policy a browser sends `Origin: null` on a
  // same-origin form POST, and `act` below refuses every action whose Origin
  // is not the public origin, so no button on any screen would work.
  // `same-origin` sends the real Origin to this application and nothing to any
  // other site, so the Referer still never leaves it.
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
};

export interface Signed {
  readonly subject: string;
  readonly orgId: string;
  /** The address the sign-in service verified; present only for an application
   * that asked for one (the front door) and whose token carries it. */
  readonly address?: string;
  /** The person's name as the sign-in service gave it; present only for an application whose
   * verifier asks for it (the tenant portal) and whose token and answer carry one. */
  readonly name?: string;
}

export interface ShellOptions<S> extends OidcClient {
  /** The one verifier of this application: its own client, role and organisations. */
  readonly verifier: TokenVerifier;
  /** The public origin, for example `https://portal.example`. Sign-in returns here. */
  readonly publicOrigin: string;
  /**
   * Names this application's cookies, `<prefix>_session` and `<prefix>_login`.
   * Required, with no default: browsers do not isolate cookies by port, so on
   * loopback development two applications share one jar and would replace each
   * other's session if they shared names. The `__Host-` prefix protects only
   * production, so every application takes its own.
   */
  readonly cookiePrefix: string;
  readonly title: string;
  readonly nav: readonly NavItem[];
  /**
   * Optional: the navigation for one bound scope, read on each page. Absent,
   * every scope gets `nav`. A scope gets only what its kind is offered.
   */
  readonly navFor?: (bound: S) => Promise<readonly NavItem[]>;
  readonly signOutLabel: string;
  /** Given, the header shows this mark and these words instead of the title. */
  readonly headerBrand?: PageBrand;
  /**
   * Runs once, at sign-in, with the organisation the verified token carries.
   * What it returns is kept in the session and handed to `landing`; null
   * refuses the sign-in. Nothing from a later request reaches it, and with
   * `rebindEachRequest` it is given the same signed identity again.
   */
  readonly bind: (identity: Signed) => Promise<S | null>;
  /**
   * Asks `bind` again before every signed-in page and action, and uses its fresh
   * answer: null ends the session there and then, so a person who may no longer
   * sign in does not keep what they have open. Off, the sign-in's answer lasts as
   * long as the session.
   */
  readonly rebindEachRequest?: boolean;
  /** Renders the landing area from the session alone; the request is not an argument. */
  readonly landing: (bound: S, identity: Signed) => Promise<string>;
  /**
   * The colour theme this signed-in person chose, read on each page. Absent, every page is light and
   * the header offers no switch. Given with `theme`, the header offers the switch.
   */
  readonly themeOf?: (identity: Signed) => Promise<PageTheme>;
  /**
   * The signed-in action that saves a theme choice, and the two button labels. The action takes the
   * fields `theme` and `next` (the page to return to) and returns to `next`.
   */
  readonly theme?: {
    readonly action: string;
    readonly labels: Readonly<Record<PageTheme, string>>;
  };
  /**
   * Further signed-in pages by path, rendered like the landing area from the
   * session alone, with the request's query parameters as the third argument
   * (for a named item, such as `?id=`). A path outside this set, or any that
   * shadows the shell's own, is not served.
   */
  readonly pages?: Readonly<
    Record<string, (bound: S, identity: Signed, query: URLSearchParams) => Promise<string>>
  >;
  /**
   * Signed-in form posts by path. Each runs with the session's bound value and
   * the posted fields, and returns the path to redirect to. A post from any
   * origin but this application's is refused, as is a missing origin.
   */
  readonly actions?: Readonly<
    Record<string, (bound: S, identity: Signed, form: URLSearchParams) => Promise<string>>
  >;
  /**
   * A larger form size, in bytes, for named actions that carry pasted text;
   * every other action keeps the default of 4096 bytes. A path that is not an
   * action here is ignored.
   */
  readonly formLimits?: Readonly<Record<string, number>>;
  readonly clock?: () => number;
  readonly fetch?: typeof fetch;
  readonly sessionSeconds?: number;
  /**
   * Called with one JSON line, the failing step and the error's name and
   * nothing else, wherever the shell swallows a handler's error. The message,
   * the stack, the code and the tokens never reach it. A hook that throws is
   * ignored: logging must not change an answer.
   */
  readonly onError?: (line: string) => void;
  /** False only for local development over plain HTTP. */
  readonly secureCookies?: boolean;
  /** The whole page for a refusal, by its code. Absent, the code itself is the answer. */
  readonly refusalPage?: (code: string) => string;
  /**
   * The refusal code for a signed-in caller the bind no longer admits. Absent, the caller is sent to
   * `/login` (a silent bounce); given, the session ends and the caller is refused with this code.
   */
  readonly unboundCode?: string;
  /**
   * A per-client limit on `GET /login` and the callback, keyed on the client
   * address the trusted proxies vouch for and answered `429` with
   * `retry-after`. Absent, nothing is limited: behind the edge the socket peer
   * is the edge itself, so without a list of proxies to believe every visitor
   * would share one bucket.
   */
  readonly clientLimit?: ClientLimitOptions;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

/** The shell's handler, and the one read of its session an application may make
 * outside its own pages: the front door reads the signed-in address from it, as
 * the console reads its session through `landing`. */
export interface Shell extends Handler {
  /** The signed-in identity of this request's session cookie; undefined when signed out. */
  readonly signedIn: (request: IncomingMessage) => Signed | undefined;
  /**
   * True when the request carries this application's session cookie and no live session answers it:
   * the cookie is expired or unknown. False for a live session, and for a request with no cookie.
   */
  readonly staleSession: (request: IncomingMessage) => boolean;
}

/** The identity a session carries, the same for a page, an action and `signedIn`. */
function identityOf(session: SessionRecord<unknown>): Signed {
  return {
    subject: session.subject,
    orgId: session.orgId,
    ...(session.address === undefined ? {} : { address: session.address }),
    ...(session.name === undefined ? {} : { name: session.name }),
  };
}

function send(
  response: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  extra = {}
) {
  response.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, ...extra });
  response.end(body);
}

const text = (response: ServerResponse, status: number, body: string, extra = {}): void =>
  send(response, status, 'text/plain; charset=utf-8', body, extra);

/**
 * One application's whole HTTP surface. The tenant portal and the owner
 * console each build their own with their own client, verifier and binding;
 * this holds no tenant logic and imports neither storage entry point.
 */
export function createShell<S>(options: ShellOptions<S>): Shell {
  assertCookiePrefix(options.cookiePrefix);
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
  const fetchImpl = options.fetch ?? fetch;
  const secure = options.secureCookies ?? true;
  const sessionSeconds = options.sessionSeconds ?? DEFAULT_SESSION_SECONDS;
  const sessionName = cookieName(`${options.cookiePrefix}_session`, secure);
  const loginName = cookieName(`${options.cookiePrefix}_login`, secure);
  const sessions = new ExpiringStore<SessionRecord<S>>(clock);
  // A pending sign-in travels in the browser's cookie, sealed, and is never
  // held here: an unauthenticated start must not use up capacity.
  const logins = new PendingLoginSealer();
  const spent = new SpentLogins(clock);
  const clientLimit =
    options.clientLimit === undefined ? undefined : createClientLimit(options.clientLimit);

  const refuse = (response: ServerResponse, status: number, code: string, extra = {}): void =>
    options.refusalPage === undefined
      ? text(response, status, code, extra)
      : send(response, status, 'text/html; charset=utf-8', options.refusalPage(code), extra);

  function report(step: PortalErrorStep, error: unknown): void {
    if (options.onError === undefined) return;
    try {
      options.onError(portalErrorLine(step, error));
    } catch {
      // Nowhere left to report to.
    }
  }

  /** A refused sign-in: one log line with its reason code, then the refusal page. */
  const refuseSignIn = (
    response: ServerResponse,
    status: number,
    reason: string,
    extra = {}
  ): void => {
    if (options.onError !== undefined) {
      try {
        options.onError(signInRefusedLine(reason));
      } catch {
        // Nowhere left to report to.
      }
    }
    refuse(response, status, 'SIGN_IN_REFUSED', extra);
  };

  async function signIn(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', options.publicOrigin);
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code') ?? '';
    const cookies = parseCookies(request.headers.cookie);
    const clearLogin = setCookie(loginName, '', { maxAge: 0, secure });
    const pending = logins.open(cookies.get(loginName), clock());
    if (!pending || state === '' || pending.state !== state || code === '') {
      return refuseSignIn(response, 400, 'login-missing', { 'set-cookie': clearLogin });
    }
    // A pending sign-in that already opened a session is refused before the token endpoint.
    if (spent.has(pending.state)) {
      return refuseSignIn(response, 400, 'login-spent', { 'set-cookie': clearLogin });
    }
    const token = await exchangeCode(
      options,
      code,
      pending.verifier,
      fetchImpl,
      TOKEN_EXCHANGE_TIMEOUT_MS
    );
    const verdict = token === null ? null : await options.verifier.verify(token);
    if (token === null) {
      return refuseSignIn(response, 403, 'token-not-exchanged', { 'set-cookie': clearLogin });
    }
    if (verdict === null) {
      return refuseSignIn(response, 403, 'token-not-verified', { 'set-cookie': clearLogin });
    }
    if (!verdict.ok) {
      return refuseSignIn(response, 403, verdict.reason, { 'set-cookie': clearLogin });
    }
    // Taken only once the token is verified, so only a real sign-in can spend one.
    const claim = spent.claim(pending.state, pending.expiresAt);
    if (claim === 'spent') {
      return refuseSignIn(response, 400, 'login-spent-late', { 'set-cookie': clearLogin });
    }
    if (claim === 'full') return refuse(response, 503, 'UNAVAILABLE', { 'set-cookie': clearLogin });
    const identity: Signed = {
      subject: verdict.subject,
      orgId: verdict.orgId,
      ...(verdict.address === undefined ? {} : { address: verdict.address }),
      ...(verdict.name === undefined ? {} : { name: verdict.name }),
    };
    let bound: S | null;
    try {
      bound = await options.bind(identity);
    } catch (error) {
      report('bind', error);
      return refuse(response, 503, 'UNAVAILABLE', { 'set-cookie': clearLogin });
    }
    if (bound === null)
      return refuseSignIn(response, 403, 'bind-refused', { 'set-cookie': clearLogin });
    const now = clock();
    const tokenExpiry = expiryOf(token) ?? now;
    const expiresAt = Math.min(now + sessionSeconds, tokenExpiry);
    const id = sessions.put({ ...identity, expiresAt, bound });
    if (id === null) return refuse(response, 503, 'UNAVAILABLE', { 'set-cookie': clearLogin });
    response.writeHead(302, {
      ...SECURITY_HEADERS,
      location: '/',
      'set-cookie': [
        clearLogin,
        setCookie(sessionName, id, {
          maxAge: expiresAt - now + SESSION_COOKIE_GRACE_SECONDS,
          secure,
        }),
      ],
    });
    response.end();
  }

  function beginLogin(response: ServerResponse): void {
    const pkce = newPkce();
    const state = randomBytes(32).toString('base64url');
    const sealed = logins.seal({
      verifier: pkce.verifier,
      state,
      expiresAt: clock() + LOGIN_TTL_SECONDS,
    });
    response.writeHead(302, {
      ...SECURITY_HEADERS,
      location: authorizeUrl(options, state, pkce.challenge),
      'set-cookie': setCookie(loginName, sealed, { maxAge: LOGIN_TTL_SECONDS, secure }),
    });
    response.end();
  }

  /**
   * This request's session, or null once it has answered instead: to `/login` when
   * there is none or it may no longer sign in, and with a refusal when that cannot
   * be asked.
   */
  async function sessionFor(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<SessionRecord<S> | null> {
    const id = parseCookies(request.headers.cookie).get(sessionName);
    const session = sessions.get(id);
    if (session && options.rebindEachRequest !== true) return session;
    if (session) {
      let bound: S | null;
      try {
        bound = await options.bind({ subject: session.subject, orgId: session.orgId });
      } catch (error) {
        report('bind', error);
        refuse(response, 503, 'UNAVAILABLE');
        return null;
      }
      if (bound !== null) return { ...session, bound };
      sessions.delete(id);
      if (options.unboundCode !== undefined) {
        refuse(response, 403, options.unboundCode);
        return null;
      }
    }
    response.writeHead(302, { ...SECURITY_HEADERS, location: '/login' });
    response.end();
    return null;
  }

  async function landing(
    request: IncomingMessage,
    response: ServerResponse,
    render: (
      bound: S,
      identity: Signed,
      query: URLSearchParams
    ) => Promise<string> = options.landing
  ): Promise<void> {
    const session = await sessionFor(request, response);
    if (session === null) return;
    const identity = identityOf(session);
    const requested = new URL(request.url ?? '/', options.publicOrigin);
    let body: string;
    let theme: PageTheme | undefined;
    try {
      body = await render(session.bound, identity, requested.searchParams);
      theme = options.themeOf === undefined ? undefined : await options.themeOf(identity);
    } catch (error) {
      report('landing', error);
      return refuse(response, 500, 'FAILED');
    }
    const switchTo: PageTheme | undefined =
      theme === undefined ? undefined : theme === 'dark' ? 'light' : 'dark';
    send(
      response,
      200,
      'text/html; charset=utf-8',
      renderPage({
        title: options.title,
        nav: options.navFor === undefined ? options.nav : await options.navFor(session.bound),
        signOutLabel: options.signOutLabel,
        body,
        theme,
        brand: options.headerBrand,
        themeToggle:
          options.theme === undefined || switchTo === undefined
            ? undefined
            : {
                next: switchTo,
                action: options.theme.action,
                returnTo: requested.pathname + requested.search,
                label: options.theme.labels[switchTo],
              },
      })
    );
  }

  async function readForm(
    request: IncomingMessage,
    limit: number
  ): Promise<URLSearchParams | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > limit) return null;
      chunks.push(chunk as Buffer);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }

  async function act(
    request: IncomingMessage,
    response: ServerResponse,
    run: (bound: S, identity: Signed, form: URLSearchParams) => Promise<string>,
    limit: number
  ): Promise<void> {
    if (request.headers.origin !== options.publicOrigin) return refuse(response, 403, 'REFUSED');
    const session = await sessionFor(request, response);
    if (session === null) return;
    const form = await readForm(request, limit);
    if (form === null) return refuse(response, 413, 'TOO_LARGE');
    let location: string;
    try {
      location = await run(session.bound, identityOf(session), form);
    } catch (error) {
      report('action', error);
      return refuse(response, 400, 'REFUSED');
    }
    response.writeHead(303, { ...SECURITY_HEADERS, location });
    response.end();
  }

  /**
   * Ends our session and the sign-in service's own, so the next visit asks for a sign-in
   * rather than returning the person at once. A POST answers 200 with a meta refresh: the
   * pages' form-action 'self' policy blocks a redirect after a form post to another site.
   */
  function signOut(request: IncomingMessage, response: ServerResponse, method: string): void {
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== options.publicOrigin)
      return refuse(response, 403, 'REFUSED');
    if (method === 'GET' && request.headers['sec-fetch-site'] === 'cross-site')
      return refuse(response, 403, 'REFUSED');
    sessions.delete(parseCookies(request.headers.cookie).get(sessionName));
    const clear = setCookie(sessionName, '', { maxAge: 0, secure });
    const next = endSessionUrl(options, `${options.publicOrigin}/login`);
    if (method === 'POST') {
      return send(
        response,
        200,
        'text/html; charset=utf-8',
        `<!doctype html><meta http-equiv="refresh" content="0;url=${escapeHtml(next)}">`,
        { 'set-cookie': clear }
      );
    }
    response.writeHead(302, { ...SECURITY_HEADERS, location: next, 'set-cookie': clear });
    response.end();
  }

  const handler: Handler = async (request, response) => {
    const method = request.method ?? 'GET';
    let path: string;
    try {
      path = new URL(request.url ?? '/', options.publicOrigin).pathname;
    } catch {
      // A request target that does not parse (e.g. `//[`) is refused, not thrown: a throw here escapes the server callback and ends the process.
      return refuse(response, 400, 'BAD_REQUEST');
    }
    const callbackPath = new URL(options.redirectUri).pathname;
    type Route = { readonly methods: readonly string[]; readonly run: () => void | Promise<void> };
    const routes: Record<string, Route> = {
      '/healthz': { methods: ['GET'], run: () => text(response, 200, 'ok') },
      // The shell's stylesheet and fonts, from the one static table both applications share.
      ...Object.fromEntries(
        STATIC_FILES.map(
          ([path, asset]) =>
            [
              path,
              { methods: ['GET'], run: () => send(response, 200, asset.type, asset.body) },
            ] as const
        )
      ),
      '/login': { methods: ['GET'], run: () => beginLogin(response) },
      [callbackPath]: { methods: ['GET'], run: () => signIn(request, response) },
      '/logout': { methods: ['GET', 'POST'], run: () => signOut(request, response, method) },
      '/': { methods: ['GET'], run: () => landing(request, response) },
    };
    for (const [extra, render] of Object.entries(options.pages ?? {})) {
      if (!Object.hasOwn(routes, extra)) {
        routes[extra] = { methods: ['GET'], run: () => landing(request, response, render) };
      }
    }
    for (const [extra, run] of Object.entries(options.actions ?? {})) {
      if (!Object.hasOwn(routes, extra)) {
        routes[extra] = {
          methods: ['POST'],
          run: () => act(request, response, run, options.formLimits?.[extra] ?? MAX_FORM_BYTES),
        };
      }
    }
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!route) return refuse(response, 404, 'NOT_FOUND');
    if (!route.methods.includes(method)) return refuse(response, 405, 'METHOD_NOT_ALLOWED');
    // Counted before anything else is done for the request: no cookie is
    // opened, no token endpoint is called and no cookie is set for a client
    // that is over its limit.
    if (clientLimit !== undefined && (path === '/login' || path === callbackPath)) {
      const verdict =
        path === '/login'
          ? clientLimit.login(request, clock() * 1000)
          : clientLimit.callback(request, clock() * 1000);
      if (!verdict.allowed) {
        return refuse(response, 429, 'RATE_LIMITED', {
          'retry-after': String(verdict.retryAfterSeconds),
        });
      }
    }
    try {
      await route.run();
    } catch (error) {
      report('handler', error);
      if (!response.headersSent) refuse(response, 500, 'FAILED');
    }
  };
  return Object.assign(handler, {
    signedIn: (request: IncomingMessage): Signed | undefined => {
      const session = sessions.get(parseCookies(request.headers.cookie).get(sessionName));
      if (!session) return undefined;
      return identityOf(session);
    },
    staleSession: (request: IncomingMessage): boolean => {
      const id = parseCookies(request.headers.cookie).get(sessionName);
      return id !== undefined && sessions.get(id) === null;
    },
  });
}

export { escapeHtml };
