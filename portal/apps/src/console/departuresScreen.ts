import {
  approveDeparture,
  listDepartures,
  type Departure,
  type DepartureProgress,
} from 'ghost-platform-provisioning-controller/provisioning-api';
import { RESIDUAL_WINDOW } from 'ghost-platform-portal-data/owner';
import type { Signed } from '../shell/app.js';
import { renderResidualWindow } from '../shell/erasureHtml.js';
import { escapeHtml, type NavItem } from '../shell/html.js';
import {
  ProvisioningError,
  recordApprovalOf,
  type ProvisioningOptions,
  type RecordApproval,
} from './requestsScreen.js';

type Page = (bound: true, identity: Signed) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

export interface DeparturesScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CALL_TIMEOUT_MS = 5000;
/** A closed-list value from the API, as the page's own placeholder for it. */
const CODE = /^[a-z][a-z-]*$/;

export const DEPARTURES_PATH = '/departures';
export const DEPARTURE_APPROVE_PATH = '/departures/approve';
export const DEPARTURE_NOT_FOUND_PATH = '/departures/not-found';

const NONE: DeparturesScreen = { nav: [], pages: {}, actions: {} };

/** `step-complete` as `DEPARTURE_EVENT_STEP_COMPLETE`; a value outside the closed list is `..._UNKNOWN`. */
function label(prefix: string, value: string): string {
  return CODE.test(value)
    ? `${prefix}_${value.toUpperCase().replace(/-/g, '_')}`
    : `${prefix}_UNKNOWN`;
}

/**
 * The owner console's departure screen: the one Approve action that starts a
 * tenant's departure, and what the controller has reported since. With no
 * provisioning configuration there is no page, no action and no nav entry.
 *
 * Approve records an approval and nothing else: the page never says the data
 * is gone, and it states the residual window only for a departure whose
 * backup key the controller has reported destroyed. The action runs only for
 * a session whose organisation is the owner's: the console's verifier admits
 * only that organisation holding the owner role, and this checks again before
 * any approval is sent, so a session that reached the action by any other road
 * still approves nothing.
 */
export function createDeparturesScreen(
  provisioning: ProvisioningOptions | undefined,
  ownerOrgId: string,
  registeredTenants: () => Promise<readonly string[]>,
  recordApproval?: RecordApproval
): DeparturesScreen {
  if (provisioning === undefined) return NONE;

  const call = () => ({
    baseUrl: provisioning.baseUrl,
    auth: provisioning.ownerCredential,
    throwOnError: false as const,
    redirect: 'error' as const,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

  async function departures(): Promise<readonly Departure[]> {
    const result = await listDepartures(call());
    if (result.data === undefined) throw new ProvisioningError('list-departures');
    return result.data.items;
  }

  /** The path to send the owner to once an approval has been tried. */
  async function approve(tenantId: string): Promise<string> {
    if (!UUID.test(tenantId)) return DEPARTURE_NOT_FOUND_PATH;
    const result = await approveDeparture({ ...call(), path: { tenant: tenantId } });
    if (result.data !== undefined) {
      await recordApprovalOf(recordApproval, result.data.approval);
      return DEPARTURES_PATH;
    }
    // A network failure leaves no response at all.
    const status = (result.response as Response | undefined)?.status;
    if (status === 404) return DEPARTURE_NOT_FOUND_PATH;
    throw new ProvisioningError('approve-departure');
  }

  const page: Page = async () => {
    const [approved, tenants] = await Promise.all([departures(), registeredTenants()]);
    const departing = new Set(approved.map((departure) => departure.tenant_id));
    const waiting = tenants.filter((tenant) => !departing.has(tenant));
    const candidates =
      waiting.length === 0
        ? '<p>DEPARTURE_NO_TENANTS</p>'
        : `<table><thead><tr><th>DEPARTURE_TENANT_ID</th><th></th></tr></thead><tbody>${waiting
            .map(candidateRow)
            .join('')}</tbody></table>`;
    const running =
      approved.length === 0
        ? ''
        : `<h2>DEPARTURES_APPROVED_HEADING</h2>${approved.map(departureSection).join('')}`;
    return `<h1>DEPARTURES_HEADING</h1><p>DEPARTURE_APPROVAL_STARTS_ONLY</p>${candidates}${running}`;
  };

  const notFound: Page = () =>
    Promise.resolve(
      `<p>DEPARTURE_TENANT_NOT_FOUND</p><p><a href="${DEPARTURES_PATH}">BACK_TO_DEPARTURES</a></p>`
    );

  const approveAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');
    return approve(form.get('tenant_id') ?? '');
  };

  return {
    nav: [{ label: 'NAV_DEPARTURES', href: DEPARTURES_PATH }],
    pages: { [DEPARTURES_PATH]: page, [DEPARTURE_NOT_FOUND_PATH]: notFound },
    actions: { [DEPARTURE_APPROVE_PATH]: approveAction },
  };
}

function candidateRow(tenantId: string): string {
  const button = `<form method="post" action="${DEPARTURE_APPROVE_PATH}"><input type="hidden" name="tenant_id" value="${escapeHtml(tenantId)}"><button type="submit">DEPARTURE_APPROVE</button></form>`;
  return `<tr><td><code>${escapeHtml(tenantId)}</code></td><td>${button}</td></tr>`;
}

function progressItem(event: DepartureProgress): string {
  const step = event.step === undefined ? '' : ` ${label('DEPARTURE_STEP', event.step)}`;
  const reason = event.reason === undefined ? '' : ` <code>${escapeHtml(event.reason)}</code>`;
  return `<li>${label('DEPARTURE_EVENT', event.type)}${step}${reason} <time datetime="${escapeHtml(event.at)}">${escapeHtml(event.at)}</time></li>`;
}

/**
 * One approved departure: when it was approved, what the controller has
 * reported, and, only once the controller reports the backup key destroyed,
 * the residual window counted from that moment. Before that the page says no
 * residual window has begun, and states none.
 */
function departureSection(departure: Departure): string {
  const events =
    departure.progress.length === 0
      ? '<p>DEPARTURE_NO_PROGRESS_YET</p>'
      : `<ul>${departure.progress.map(progressItem).join('')}</ul>`;
  const destroyedAt =
    departure.backup_key_destroyed_at === null ? null : new Date(departure.backup_key_destroyed_at);
  const residual =
    destroyedAt === null || Number.isNaN(destroyedAt.getTime())
      ? '<p>DEPARTURE_NO_RESIDUAL_WINDOW_YET</p>'
      : renderResidualWindow({
          state: 'key_destroyed',
          requestedAt: new Date(departure.approval.approved_at),
          keyDestroyedAt: destroyedAt,
          residual: RESIDUAL_WINDOW,
        });
  return (
    `<section><h3><code>${escapeHtml(departure.tenant_id)}</code></h3>` +
    `<dl><dt>DEPARTURE_APPROVED_AT</dt><dd><time datetime="${escapeHtml(departure.approval.approved_at)}">${escapeHtml(departure.approval.approved_at)}</time></dd></dl>` +
    `<h4>DEPARTURE_PROGRESS_HEADING</h4>${events}${residual}</section>`
  );
}
