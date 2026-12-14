import {
  ACCEPTABLE_KINDS,
  TenantNotRegisteredError,
  TenantReturnRefusedError,
  type EstateSettings,
} from 'ghost-platform-portal-data/owner';
import {
  approvePromotionRequest,
  listPromotionRequests,
  type AcceptableDocument,
  type Approval,
  type PromotionRequest,
  type PromotionRequestState,
  type PromotionTier,
} from 'ghost-platform-provisioning-controller/provisioning-api';
import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';
import { KIND_LABEL } from './documentsScreen.js';
import type { SignupLock } from './signupLock.js';

/**
 * Where the owner console reaches the provisioning API, and the credential it
 * presents there. The console's own: the tenant portal's credential is never
 * given to this application.
 */
export interface ProvisioningOptions {
  /** The API's origin, from `CONSOLE_PROVISIONING_URL`. */
  readonly baseUrl: string;
  /** The owner credential, read from a file; never a literal. */
  readonly ownerCredential: string;
}

/**
 * The verified sign-up address of the demo request a promotion request was
 * raised from, read with the owner role; undefined when there is none.
 */
export type SignupAddressOf = (demoId: string) => Promise<string | undefined>;

/** Which of these tenant ids the register still holds: a sign-up that lapsed is no longer there. */
export type RegisteredAmong = (tenantIds: readonly string[]) => Promise<ReadonlySet<string>>;

/**
 * Where an approval the API answered with is written to the portal database,
 * for the controller to read there. The write is idempotent on the approval's
 * id, so the owner repeating a click, or the API answering again with the same
 * approval, records one row.
 */
export type RecordApproval = (approval: {
  readonly approvalId: string;
  readonly tenantId: string;
  readonly approvedAt: string;
  readonly scopes: readonly string[];
}) => Promise<unknown>;

/** What the console's database writer offers an approval: the plain record, and the record that places. */
export interface ApprovalWriter {
  recordApproval: RecordApproval;
  approveAndPlace: (
    approval: Parameters<RecordApproval>[0],
    estate: EstateSettings
  ) => Promise<unknown>;
}

/**
 * The recorder every approval goes through, the Approve action's, the departures
 * list's and the reconcile's alike. With the estate's settings it is
 * `approveAndPlace`: the approval is recorded and a real tenant with no place is
 * given its host, slot and storage names in the same transaction. Without them it
 * is the plain record, as it was before placement existed.
 */
export function approvalRecorder(
  db: ApprovalWriter,
  estate: EstateSettings | undefined
): RecordApproval {
  return (approval) =>
    estate === undefined ? db.recordApproval(approval) : db.approveAndPlace(approval, estate);
}

/**
 * Writes the approval the API returned, or does nothing when there is none or
 * no recorder is wired. A failure is the one named step `record-approval`, never
 * the database's message: the approval is already with the API, and the queue
 * then lists the request as approved with no control to repeat the click, so
 * `approvalReconcile.ts` writes it again from the API's own list. That includes
 * an estate with no free host: nothing was allocated or recorded, and the next
 * pass tries again.
 */
export async function recordApprovalOf(
  record: RecordApproval | undefined,
  approval: Approval | null
): Promise<void> {
  if (record === undefined || approval === null) return;
  try {
    await record({
      approvalId: approval.approval_id,
      tenantId: approval.tenant_id,
      approvedAt: approval.approved_at,
      scopes: approval.scopes,
    });
  } catch (error) {
    // A tenant that has left is refused for good: the reconcile must not retry it.
    if (error instanceof TenantReturnRefusedError) throw new ProvisioningError(RETURN_REFUSED);
    // A tenant the register does not hold: its own named step, so the reconciler reports it once
    // and goes on, trying it again each pass in case the row appears.
    throw new ProvisioningError(
      error instanceof TenantNotRegisteredError ? TENANT_NOT_REGISTERED : 'record-approval'
    );
  }
}

/** The step named when an approval's tenant is not in the register. */
export const TENANT_NOT_REGISTERED = 'approval-tenant-not-registered';

type Page = (bound: true, identity: Signed) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

export interface RequestsScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

/** The step name of an approval refused because its tenant has left: never retried. */
export const RETURN_REFUSED = 'return-refused';

/** What the shell logs when a call fails: the name, never the message. */
export class ProvisioningError extends Error {
  constructor(step: string) {
    super(step);
    this.name = 'ProvisioningError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CALL_TIMEOUT_MS = 5000;
/** The most recent approvals shown under the queue. */
const APPROVED_SHOWN = 20;

export const QUEUE_PATH = '/requests';
export const APPROVE_PATH = '/requests/approve';
export const NOT_FOUND_PATH = '/requests/not-found';
export const NOT_APPROVABLE_PATH = '/requests/not-approvable';
/** Where an approval lands when its sign-up has lapsed and been freed: refused before the API is asked. */
export const SIGNUP_LAPSED_PATH = '/requests/signup-lapsed';
/** Where an approval refused for documents the tenant has not accepted lands; the kinds are in the path. */
export const DOCUMENTS_NOT_ACCEPTED_PATH = '/requests/documents-not-accepted';
/** Where an approval lands when this deployment cannot yet read acceptance: refused by name, nothing changed. */
export const DOCUMENTS_GATE_NOT_CONFIGURED_PATH = '/requests/documents-gate-not-configured';

/**
 * The page for a refusal that names these documents. The path carries the
 * kinds, drawn only from the closed list the contract allows and always in its
 * order, so a page exists for each combination and nothing a caller sends is
 * ever put in one. No kind named is the page that names none.
 */
export function documentsRefusalPath(pending: readonly AcceptableDocument[] | undefined): string {
  const named = ACCEPTABLE_KINDS.filter((kind) => pending?.includes(kind) === true);
  return named.length === 0
    ? DOCUMENTS_NOT_ACCEPTED_PATH
    : `${DOCUMENTS_NOT_ACCEPTED_PATH}/${named.join('-')}`;
}

/** Every non-empty combination of the acceptable kinds, in the contract's order. */
function kindCombinations(): AcceptableDocument[][] {
  return ACCEPTABLE_KINDS.reduce<AcceptableDocument[][]>(
    (found, kind) => [...found, ...found.map((one) => [...one, kind]), [kind]],
    []
  );
}

const TIER_LABEL: Readonly<Record<PromotionTier, string>> = {
  essentials: 'TIER_ESSENTIALS',
  'professional-enquiry': 'TIER_PROFESSIONAL_ENQUIRY',
};

const NONE: RequestsScreen = { nav: [], pages: {}, actions: {} };

/**
 * The owner console's request queue and its one Approve action. With no
 * provisioning configuration there is no page, no action and no nav entry.
 *
 * Every call goes through the generated client. The action runs only for a
 * session whose organisation is the owner's: the console's verifier already
 * admits only that organisation holding the owner role, and this checks again
 * before any approval is sent, so a session that reached the action by any
 * other road still approves nothing.
 *
 * Approve sends the request's verified sign-up address with the call, read
 * from the demo request the owner already has access to. A pending Essentials
 * request whose address cannot be read is not approved: the owner would
 * otherwise approve a tenant that could never be given its owner address. The
 * address is never logged, shown or put in an error.
 */
export function createRequestsScreen(
  provisioning: ProvisioningOptions | undefined,
  ownerOrgId: string,
  signupAddressOf: SignupAddressOf,
  recordApproval?: RecordApproval,
  registeredAmong?: RegisteredAmong,
  lock?: SignupLock
): RequestsScreen {
  if (provisioning === undefined) return NONE;
  const exclusive = <T>(work: () => Promise<T>): Promise<T> =>
    lock === undefined ? work() : lock.exclusive(work);

  const call = () => ({
    baseUrl: provisioning.baseUrl,
    auth: provisioning.ownerCredential,
    throwOnError: false as const,
    redirect: 'error' as const,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

  async function list(state: PromotionRequestState): Promise<readonly PromotionRequest[]> {
    const result = await listPromotionRequests({ ...call(), query: { state } });
    if (result.data === undefined) throw new ProvisioningError('list');
    return result.data.items;
  }

  /** The path to send the owner to once an approval has been tried. */
  async function approve(requestId: string): Promise<string> {
    if (!UUID.test(requestId)) return NOT_FOUND_PATH;
    // Only a request still waiting needs the address: one already approved is
    // answered with its original approval, and a professional enquiry is
    // refused by the API whatever it carries.
    const waiting = (await list('pending')).find((request) => request.request_id === requestId);
    // A sign-up that lapsed has no register row to approve: refused here, before the API is
    // asked, so no approval is ever held that the database cannot take.
    if (
      waiting !== undefined &&
      registeredAmong !== undefined &&
      !(await registeredAmong([waiting.tenant_id])).has(waiting.tenant_id)
    ) {
      return SIGNUP_LAPSED_PATH;
    }
    let body: { signup_address: string } | undefined;
    if (waiting?.tier === 'essentials') {
      const address = await signupAddressOf(waiting.demo_id);
      if (address === undefined) throw new ProvisioningError('signup-address');
      body = { signup_address: address };
    }
    const result = await approvePromotionRequest({
      ...call(),
      path: { id: requestId },
      ...(body === undefined ? {} : { body }),
    });
    if (result.data !== undefined) {
      await recordApprovalOf(recordApproval, result.data.approval);
      return QUEUE_PATH;
    }
    // A network failure leaves no response at all.
    const status = (result.response as Response | undefined)?.status;
    if (status === 404) return NOT_FOUND_PATH;
    if (status === 409) {
      const refusal = result.error;
      if (refusal !== undefined && 'code' in refusal) {
        if (refusal.code === 'documents-not-accepted') {
          return documentsRefusalPath(refusal.pending_documents);
        }
        if (refusal.code === 'documents-gate-not-configured') {
          return DOCUMENTS_GATE_NOT_CONFIGURED_PATH;
        }
      }
      return NOT_APPROVABLE_PATH;
    }
    throw new ProvisioningError('approve');
  }

  const queue: Page = async () => {
    const [listed, approved] = await Promise.all([list('pending'), list('approved')]);
    // A sign-up that lapsed is never offered: only requests whose tenant the register holds.
    const held =
      registeredAmong === undefined
        ? undefined
        : await registeredAmong(listed.map((request) => request.tenant_id));
    const pending =
      held === undefined ? listed : listed.filter((request) => held.has(request.tenant_id));
    const lapsed =
      listed.length > pending.length
        ? `<p>REQUESTS_LAPSED ${listed.length - pending.length}</p>`
        : '';
    const waiting =
      pending.length === 0
        ? '<p>REQUESTS_EMPTY</p>'
        : `<table><thead><tr><th>REQUEST_ID</th><th>REQUEST_TIER</th><th>REQUEST_MADE_AT</th><th></th></tr></thead><tbody>${pending
            .map(pendingRow)
            .join('')}</tbody></table>`;
    const done =
      approved.length === 0
        ? ''
        : `<h2>REQUESTS_APPROVED_HEADING</h2><ul>${approved
            .slice(-APPROVED_SHOWN)
            .reverse()
            .map(approvedItem)
            .join('')}</ul>`;
    return `<h1>REQUESTS_HEADING</h1>${waiting}${lapsed}${done}`;
  };

  const outcome =
    (line: string, more = ''): Page =>
    () =>
      Promise.resolve(`<p>${line}</p>${more}<p><a href="${QUEUE_PATH}">BACK_TO_REQUESTS</a></p>`);

  /** The approval was refused: it changed nothing, and the request still waits. Names each document pending. */
  const documentsRefusal = (kinds: readonly AcceptableDocument[]): Page =>
    outcome(
      'DOCUMENTS_NOT_ACCEPTED',
      kinds.length === 0
        ? ''
        : `<ul>${kinds.map((kind) => `<li>${KIND_LABEL[kind]}</li>`).join('')}</ul>`
    );

  const approveAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');
    // One thing at a time with the expiry tick (see signupLock.ts).
    return exclusive(() => approve(form.get('request_id') ?? ''));
  };

  return {
    nav: [{ label: 'NAV_REQUESTS', href: QUEUE_PATH }],
    pages: {
      [QUEUE_PATH]: queue,
      [NOT_FOUND_PATH]: outcome('REQUEST_NOT_FOUND'),
      [NOT_APPROVABLE_PATH]: outcome('REQUEST_NOT_APPROVABLE'),
      [SIGNUP_LAPSED_PATH]: outcome('REQUEST_SIGNUP_LAPSED'),
      [DOCUMENTS_GATE_NOT_CONFIGURED_PATH]: outcome('DOCUMENTS_GATE_NOT_CONFIGURED'),
      [DOCUMENTS_NOT_ACCEPTED_PATH]: documentsRefusal([]),
      ...Object.fromEntries(
        kindCombinations().map((kinds) => [documentsRefusalPath(kinds), documentsRefusal(kinds)])
      ),
    },
    actions: { [APPROVE_PATH]: approveAction },
  };
}

function pendingRow(request: PromotionRequest): string {
  // A professional enquiry is recorded and listed, but the contract refuses to
  // approve one, so it carries no button.
  const button =
    request.tier === 'essentials'
      ? `<form method="post" action="${APPROVE_PATH}"><input type="hidden" name="request_id" value="${escapeHtml(request.request_id)}"><button type="submit">APPROVE</button></form>`
      : '';
  return `<tr><td><code>${escapeHtml(request.request_id)}</code></td><td>${TIER_LABEL[request.tier]}</td><td>${escapeHtml(request.requested_at)}</td><td>${button}</td></tr>`;
}

function approvedItem(request: PromotionRequest): string {
  const at = request.approval === null ? '' : escapeHtml(request.approval.approved_at);
  return `<li><code>${escapeHtml(request.request_id)}</code> ${TIER_LABEL[request.tier]} REQUEST_APPROVED_AT ${at}</li>`;
}
