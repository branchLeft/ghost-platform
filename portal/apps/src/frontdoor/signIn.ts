import {
  CALLBACK_PATH,
  createTokenVerifier,
  ROLE_PROSPECT,
} from 'ghost-platform-identity/dist/index.js';
import { createShell, type Shell } from '../shell/app.js';
import type { FrontDoorConfig } from './config.js';

/**
 * The front door's sign-in: the shell's own `/login` and callback, with the
 * prospect application's verifier. The verifier admits only the prospect
 * organisation holding the prospect role, and refuses any address the sign-in
 * service has not verified. The shell keeps the session; the front door reads it
 * through `signedIn`, as the console reads its session through its landing.
 */
export function createFrontDoorSignIn(
  config: FrontDoorConfig,
  options: { readonly onError?: (line: string) => void } = {}
): Shell {
  const verifier = createTokenVerifier({
    issuer: config.issuer,
    clientId: config.clientId,
    requiredRole: ROLE_PROSPECT,
    allowedOrgIds: new Set([config.prospectOrgId]),
    leewaySeconds: 30,
    requireVerifiedAddress: true,
  });
  return createShell<true>({
    issuer: config.issuer,
    clientId: config.clientId,
    projectId: config.projectId,
    redirectUri: `${config.publicOrigin}${CALLBACK_PATH}`,
    publicOrigin: config.publicOrigin,
    // The address comes from the `email` claim; the identity service sets
    // `email_verified` and the verifier refuses an unverified one.
    extraScopes: ['email'],
    verifier,
    cookiePrefix: 'frontdoor',
    secureCookies: config.secureCookies,
    title: 'FRONT_DOOR_TITLE',
    nav: [],
    signOutLabel: 'SIGN_OUT',
    bind: () => Promise.resolve(true),
    // The front door serves its own pages; the shell's landing is never routed.
    landing: () => Promise.resolve(''),
    onError: options.onError,
  });
}
