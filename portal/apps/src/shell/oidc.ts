import { createHash, randomBytes } from 'node:crypto';

/** What the portal asks Zitadel for: the roles and the user's organisation must
 * be in the token, and the project audience makes it a token for this project. */
export function scopesFor(projectId: string, extra: readonly string[] = []): string {
  return [
    'openid',
    'urn:zitadel:iam:org:projects:roles',
    'urn:zitadel:iam:user:resourceowner',
    `urn:zitadel:iam:org:project:id:${projectId}:aud`,
    ...extra,
  ].join(' ');
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export function newPkce(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export interface OidcClient {
  readonly issuer: string;
  readonly clientId: string;
  readonly projectId: string;
  readonly redirectUri: string;
  /** Scopes added to the defaults. A customer's sign-in asks for `email`, without which the sign-in service gives no address. */
  readonly extraScopes?: readonly string[];
  /**
   * Asks the sign-in service to show its account chooser, even when the browser
   * already holds a session there. Without it, a refused account is returned
   * again at once, and a refusal's way back loops on the same session.
   */
  readonly selectAccount?: boolean;
}

const trimSlash = (url: string): string => (url.endsWith('/') ? url.slice(0, -1) : url);

export function authorizeUrl(client: OidcClient, state: string, challenge: string): string {
  const url = new URL(`${trimSlash(client.issuer)}/oauth/v2/authorize`);
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    response_type: 'code',
    scope: scopesFor(client.projectId, client.extraScopes ?? []),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  if (client.selectAccount === true) params.set('prompt', 'select_account');
  url.search = params.toString();
  return url.toString();
}

/**
 * Where the browser goes to end the sign-in service's own session, so that the
 * next sign-in asks for a password instead of returning the person at once.
 * The return must be a registered post-logout URI of this client.
 */
export function endSessionUrl(client: OidcClient, postLogoutRedirectUri: string): string {
  const url = new URL(`${trimSlash(client.issuer)}/oidc/v1/end_session`);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    post_logout_redirect_uri: postLogoutRedirectUri,
  }).toString();
  return url.toString();
}

/** Exchanges the code for the access token. Any failure is null, never a detail. */
export async function exchangeCode(
  client: OidcClient,
  code: string,
  verifier: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<string | null> {
  try {
    const response = await fetchImpl(`${trimSlash(client.issuer)}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.clientId,
        redirect_uri: client.redirectUri,
        code,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { access_token?: unknown };
    return typeof body.access_token === 'string' && body.access_token.length > 0
      ? body.access_token
      : null;
  } catch {
    return null;
  }
}

/** The `exp` of a token whose signature has already been verified. */
export function expiryOf(token: string): number | null {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')
    );
    const exp = (payload as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}
