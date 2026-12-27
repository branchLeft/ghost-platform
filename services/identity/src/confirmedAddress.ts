import type { Verdict } from './tokens.js';
import type { TokenVerifier } from './verifier.js';

/** The sign-in service's own answer about the person a token was issued to. */
const USERINFO_PATH = '/oidc/v1/userinfo';
const DEFAULT_TIMEOUT_MS = 5000;

export interface ConfirmedAddressOptions {
  readonly issuer: string;
  readonly fetch?: typeof fetch;
  /** The longest the question may take before the sign-in is refused. */
  readonly timeoutMs?: number;
}

const trimSlash = (url: string): string => (url.endsWith('/') ? url.slice(0, -1) : url);

/**
 * A verifier that also refuses a person whose address the sign-in service has not
 * confirmed, and adds the confirmed address to the verdict.
 *
 * The address is not in the access token: Zitadel puts only roles, the organisation and
 * other custom claims there. So once `verifier` has passed the token, the service is asked
 * with it. The token must have been given the `email` scope, or the answer holds no address.
 *
 * Fails closed: no answer, a refusal, an answer about somebody else, and an address that is
 * absent or not confirmed (`email_verified` exactly true) are all refusals.
 */
export function withConfirmedAddress(
  verifier: TokenVerifier,
  options: ConfirmedAddressOptions
): TokenVerifier {
  const fetchImpl = options.fetch ?? fetch;

  async function addressOf(token: string, subject: string): Promise<string | null> {
    const response = await fetchImpl(`${trimSlash(options.issuer)}${USERINFO_PATH}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const answer: unknown = await response.json();
    if (typeof answer !== 'object' || answer === null) return null;
    const { sub, email, email_verified: confirmed } = answer as Record<string, unknown>;
    return sub === subject && confirmed === true && typeof email === 'string' && email.length > 0
      ? email
      : null;
  }

  return {
    async verify(token: string): Promise<Verdict> {
      const verdict = await verifier.verify(token);
      if (!verdict.ok) return verdict;
      const address = await addressOf(token, verdict.subject).catch(() => null);
      return address === null
        ? { ok: false, reason: 'address is not confirmed' }
        : { ...verdict, address };
    },
  };
}
