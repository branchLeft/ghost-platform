import type { OwnRequestView } from 'ghost-platform-portal-data/prospect';
import { escapeHtml } from '../shell/html.js';
import { SIGN_IN_REQUIRED } from './accountPage.js';

/**
 * The front door's provisioning route: `GET /provision` shows the signed-in
 * prospect the request the front door has on record for their address. It
 * never reads another address's request (the data layer's row policy returns
 * the bound address's row alone), and it names no demo id, host or state it
 * cannot read. A request with no signed-in address is refused 401 before the
 * port is called, as `extensionRoute.ts` does.
 */
export interface ProvisionPorts {
  ownRequest(verifiedAddress: string): Promise<OwnRequestView | undefined>;
}

export interface ProvisionRequest {
  readonly method: string;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
}

export interface ProvisionResponse {
  readonly status: number;
  /** Already-escaped markup. */
  readonly body: string;
}

export interface ProvisionDeps {
  readonly ports: ProvisionPorts;
}

export async function handleProvision(
  request: ProvisionRequest,
  deps: ProvisionDeps
): Promise<ProvisionResponse> {
  if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };
  if (request.method !== 'GET') return { status: 405, body: '' };
  const found = await deps.ports.ownRequest(request.verifiedAddress);
  if (found === undefined) {
    return {
      status: 404,
      body: '<h1>No trial request yet.</h1><p>We have no request from this email address.</p>',
    };
  }
  return {
    status: 200,
    body:
      '<h1>Your request is in.</h1><p>This is what we have on record for your trial.</p>' +
      `<p>${escapeHtml(found.publicationName)}</p>` +
      `<p><time datetime="${escapeHtml(found.submittedAt.toISOString())}">` +
      `${escapeHtml(found.submittedAt.toISOString())}</time></p>` +
      (found.mailUntrusted === true
        ? '<p>This trial site only emails its owner, so you will not get a sign-up email. This is on purpose, not a fault.</p>'
        : ''),
  };
}
