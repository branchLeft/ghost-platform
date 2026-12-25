import type { Verdict } from './tokens.js';
import type { TokenVerifier } from './verifier.js';

/** The sign-in service's own answer about the person a token was issued to. */
const USERINFO_PATH = '/oidc/v1/userinfo';
const DEFAULT_TIMEOUT_MS = 5000;

export interface OptionalIdentityOptions {
  readonly issuer: string;
  readonly fetch?: typeof fetch;
  /** The longest the question may take before the answer is given without the claims. */
  readonly timeoutMs?: number;
}

const trimSlash = (url: string): string => (url.endsWith('/') ? url.slice(0, -1) : url);

/**
 * A verifier that adds the person's name and confirmed address to the verdict when the
 * sign-in service gives them, and refuses nobody for lacking either.
 *
 * Once `verifier` has passed the token, the service is asked with it. The token must have
 * been given the `profile` scope for a name and the `email` scope for an address. The address
 * is present only when the service says it is confirmed (`email_verified` exactly true); an
 * unconfirmed or absent address is left out, and so is a name that is absent or blank.
 *
 * Fails open for these claims only: no answer, a refusal, or an answer about somebody else
 * leaves both out, and the sign-in itself still stands, because the token was verified above.
 * Use `withConfirmedAddress` where a refusal for an unconfirmed address is wanted.
 */
export function withOptionalIdentity(
  verifier: TokenVerifier,
  options: OptionalIdentityOptions
): TokenVerifier {
  const fetchImpl = options.fetch ?? fetch;

  async function claimsOf(
    token: string,
    subject: string
  ): Promise<{ readonly name?: string; readonly address?: string }> {
    try {
      const response = await fetchImpl(`${trimSlash(options.issuer)}${USERINFO_PATH}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      if (!response.ok) return {};
      const answer: unknown = await response.json();
      if (typeof answer !== 'object' || answer === null) return {};
      const { sub, email, email_verified: confirmed, name } = answer as Record<string, unknown>;
      if (sub !== subject) return {};
      return {
        ...(typeof name === 'string' && name.trim().length > 0 ? { name } : {}),
        ...(confirmed === true && typeof email === 'string' && email.length > 0
          ? { address: email }
          : {}),
      };
    } catch {
      return {};
    }
  }

  return {
    async verify(token: string): Promise<Verdict> {
      const verdict = await verifier.verify(token);
      if (!verdict.ok) return verdict;
      return { ...verdict, ...(await claimsOf(token, verdict.subject)) };
    },
  };
}
