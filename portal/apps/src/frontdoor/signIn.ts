import {
  CALLBACK_PATH,
  createTokenVerifier,
  ROLE_PROSPECT,
  type TokenVerifierOptions,
  withConfirmedAddress,
} from 'ghost-platform-identity/dist/index.js';
import { createShell, type Shell } from '../shell/app.js';
import type { FrontDoorConfig } from './config.js';
import { refusalPage } from './refusalPage.js';

/**
 * The front door's sign-in: the shell's own `/login` and callback, with the
 * prospect application's verifier. The verifier admits only the prospect
 * organisation holding the prospect role, and refuses any address the sign-in
 * service, asked with the token, does not say is confirmed. The shell keeps the
 * session; the front door reads it through `signedIn`, as the console reads its
 * session through its landing.
 */
export function createFrontDoorSignIn(
  config: FrontDoorConfig,
  options: {
    readonly onError?: (line: string) => void;
    readonly fetch?: typeof fetch;
    readonly fetchKeys?: TokenVerifierOptions['fetchKeys'];
    readonly clock?: () => number;
  } = {}
): Shell {
  const verifier = createTokenVerifier({
    issuer: config.issuer,
    clientId: config.clientId,
    requiredRole: ROLE_PROSPECT,
    allowedOrgIds: new Set([config.prospectOrgId]),
    leewaySeconds: 30,
    clock: options.clock,
    fetchKeys: options.fetchKeys,
  });
  const confirmed = withConfirmedAddress(verifier, {
    issuer: config.issuer,
    fetch: options.fetch,
  });
  return createShell<true>({
    issuer: config.issuer,
    clientId: config.clientId,
    projectId: config.projectId,
    redirectUri: `${config.publicOrigin}${CALLBACK_PATH}`,
    publicOrigin: config.publicOrigin,
    // Without this scope the sign-in service gives no address, and nobody is admitted.
    extraScopes: ['email'],
    selectAccount: true,
    verifier: confirmed,
    clock: options.clock,
    fetch: options.fetch,
    cookiePrefix: 'frontdoor',
    secureCookies: config.secureCookies,
    title: 'PublicPress',
    nav: [],
    signOutLabel: 'Log out',
    refusalPage,
    clientLimit: { trustedProxies: config.trustedProxies },
    bind: () => Promise.resolve(true),
    // The front door serves its own pages; the shell's landing is never routed.
    landing: () => Promise.resolve(''),
    onError: options.onError,
  });
}
