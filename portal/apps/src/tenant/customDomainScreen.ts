import type {
  CustomDomainView,
  EdgeTarget,
  PendingDomainView,
} from 'ghost-platform-portal-data/tenant';
import { escapeHtml } from '../shell/html.js';

/** The route the custom-domain screen is served at. */
export const DOMAIN_PATH = '/domain';

/**
 * The records a pending domain needs. The verification TXT record is always
 * known from the view. The edge record is known only when the edge target is
 * configured; until then the screen says so with a placeholder and makes up nothing.
 */
function recordRows(view: PendingDomainView, edge: EdgeTarget | undefined): string {
  const verification =
    `<tr><td>TXT</td><td><code>${escapeHtml(view.recordName)}</code></td>` +
    `<td><code>${escapeHtml(view.recordValue)}</code></td></tr>`;
  if (edge === undefined) {
    return verification + '<tr><td colspan="3">DOMAIN_EDGE_RECORD_NOT_SET_UP</td></tr>';
  }
  const cname =
    edge.cname === null
      ? ''
      : `<tr><td>CNAME</td><td><code>${escapeHtml(view.fqdn)}</code></td>` +
        `<td><code>${escapeHtml(edge.cname)}</code></td></tr>`;
  const addresses = edge.addresses
    .map(
      (address) =>
        `<tr><td>A</td><td><code>${escapeHtml(view.fqdn)}</code></td>` +
        `<td><code>${escapeHtml(address)}</code></td></tr>`
    )
    .join('');
  return verification + cname + addresses;
}

function renderDomain(domain: CustomDomainView, edge: EdgeTarget | undefined): string {
  const heading = `<h2><code>${escapeHtml(domain.fqdn)}</code></h2>`;
  if (domain.state === 'connected') {
    return `${heading}<p>DOMAIN_STATE_CONNECTED</p>`;
  }
  return (
    `${heading}<p>DOMAIN_STATE_PENDING</p>` +
    '<table><thead><tr><th>DOMAIN_RECORD_TYPE</th><th>DOMAIN_RECORD_NAME</th>' +
    '<th>DOMAIN_RECORD_VALUE</th></tr></thead><tbody>' +
    recordRows(domain, edge) +
    '</tbody></table>'
  );
}

/**
 * The custom-domain page. Every sentence is a placeholder the owner will write;
 * the values shown are the domain's own, escaped here and nowhere else. A
 * connected domain shows no token, since the connection no longer needs it.
 */
export function renderDomainPage(domains: readonly CustomDomainView[], edge?: EdgeTarget): string {
  const body =
    domains.length === 0
      ? '<p>DOMAIN_NONE_YET</p>'
      : domains.map((domain) => renderDomain(domain, edge)).join('');
  return `<h1>DOMAIN_TITLE</h1>${body}`;
}
