import type { OwnRequestView } from 'ghost-platform-portal-data/prospect';
import { escapeHtml } from '../shell/html.js';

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

export const SIGN_IN_REQUIRED = '<h1>SIGN_IN_REQUIRED_HEADING</h1><p>SIGN_IN_REQUIRED_BODY</p>';

/** Page words this route renders that are placeholders for the owner's copy. The gate scans this object. */
export const PROVISION_ROUTE_COPY = {
  noRequestHeading: 'NO_REQUEST_HEADING',
  noRequestBody: 'NO_REQUEST_BODY',
  requestRecordedHeading: 'REQUEST_RECORDED_HEADING',
  requestRecordedBody: 'REQUEST_RECORDED_BODY',
} as const;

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
      body: `<h1>${PROVISION_ROUTE_COPY.noRequestHeading}</h1><p>${PROVISION_ROUTE_COPY.noRequestBody}</p>`,
    };
  }
  return {
    status: 200,
    body:
      `<h1>${PROVISION_ROUTE_COPY.requestRecordedHeading}</h1><p>${PROVISION_ROUTE_COPY.requestRecordedBody}</p>` +
      `<p>${escapeHtml(found.publicationName)}</p>` +
      `<p><time datetime="${escapeHtml(found.submittedAt.toISOString())}">` +
      `${escapeHtml(found.submittedAt.toISOString())}</time></p>`,
  };
}
