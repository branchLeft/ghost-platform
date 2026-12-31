import {
  ACCEPTABLE_KINDS,
  NoPlacementCapacityError,
  TenantNameMissingError,
  TenantNotPaidError,
  TenantNotRegisteredError,
  TenantReturnRefusedError,
  TenantSignInNotReadyError,
  TenantTrialError,
  UpgradeHoldRefusedError,
  type ApprovalBlocker,
  type ApprovalReadiness,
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
import { referenceIsAcceptable } from './billingScreen.js';
import { dayText, machineTime } from './dayText.js';
import { KIND_LABEL } from './documentsScreen.js';
import type { SignupLock } from './signupLock.js';
import { moveOf, type ApprovedMove } from './moveRecord.js';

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
 * The verified sign-up address behind a promotion request, read with the owner
 * role: the trial's, or for a sign-up with no trial the one it was made with.
 * Undefined when there is none.
 */
export type SignupAddressOf = (demoId: string, tenantId: string) => Promise<string | undefined>;

/**
 * The demo id of the request the provisioning API makes for a sign-up with no
 * trial: the nil UUID, no demo's own. Such a site is built new.
 */
export const NO_TRIAL_DEMO_ID = '00000000-0000-0000-0000-000000000000';

/** Which of these tenant ids the register still holds: a sign-up that lapsed is no longer there. */
export type RegisteredAmong = (tenantIds: readonly string[]) => Promise<ReadonlySet<string>>;

/** The names each registered tenant chose, keyed by tenant id; a tenant not held is absent. */
export type NamesOf = (
  tenantIds: readonly string[]
) => Promise<ReadonlyMap<string, { siteName: string | null; publicationName: string | null }>>;

/**
 * Where an approval the API answered with is written to the portal database,
 * for the controller to read there. The write is idempotent on the approval's
 * id, so the owner repeating a click, or the API answering again with the same
 * approval, records one row. A promotion's approval comes with the `move` it
 * starts, and the two are written in one transaction or not at all.
 */
export type RecordApproval = (approval: {
  readonly approvalId: string;
  readonly tenantId: string;
  readonly approvedAt: string;
  readonly scopes: readonly string[];
  readonly move?: ApprovedMove;
}) => Promise<unknown>;

/**
 * What the console reads and writes before it asks the provisioning API to approve: the same
 * rules the database holds (`OwnerDb.approvalReadinessOf`), so an approval the database would
 * refuse is never sent, and the one write that marks a tenant paid (`OwnerDb.markPaid`).
 * Always present: the rules hold whether or not the console has estate settings.
 */
export interface ApprovalChecks {
  /** `demoId` is the trial the request names, held against the one the tenant came from. */
  readinessOf(tenantId: string, demoId: string | undefined): Promise<ApprovalReadiness | null>;
  markPaid(tenantId: string, reference: string): Promise<unknown>;
  /** Writes the invoice reference, leaving the payment state as it is or unpaid. */
  recordReference(tenantId: string, reference: string): Promise<unknown>;
}

/** What the console's database writer offers an approval: the checked record, which places when given settings. */
export interface ApprovalWriter {
  approveAndPlace: (
    approval: Omit<Parameters<RecordApproval>[0], 'move'>,
    estate: EstateSettings | undefined,
    move: ApprovedMove | undefined
  ) => Promise<unknown>;
}

/**
 * The recorder every approval goes through, the Approve action's, the departures
 * list's and the reconcile's alike. It is always `approveAndPlace`: the approval
 * is held to the trial, payment, name and sign-in rules and recorded with the
 * move it starts, and with the
 * estate's settings a real tenant with no place is given its host, slot and
 * storage names in the same transaction. Without them nothing is allocated.
 */
export function approvalRecorder(
  db: ApprovalWriter,
  estate: EstateSettings | undefined
): RecordApproval {
  return ({ move, ...approval }) => db.approveAndPlace(approval, estate, move);
}

/**
 * Writes the approval the API returned, or does nothing when there is none or
 * no recorder is wired. A failure is the one named step `record-approval`, never
 * the database's message: the approval is already with the API, and the queue
 * then lists the request as approved with no control to repeat the click, so
 * `approvalReconcile.ts` writes it again from the API's own list. That includes
 * an estate with no free host: nothing was allocated or recorded, and the next
 * pass tries again. `request` is the promotion request the approval is of, which
 * names the move written with it; a departure has none.
 */
export async function recordApprovalOf(
  record: RecordApproval | undefined,
  approval: Approval | null,
  request?: PromotionRequest
): Promise<void> {
  if (record === undefined || approval === null) return;
  const move = request === undefined ? undefined : moveOf(request, approval);
  try {
    await record({
      approvalId: approval.approval_id,
      tenantId: approval.tenant_id,
      approvedAt: approval.approved_at,
      scopes: approval.scopes,
      ...(move === undefined ? {} : { move }),
    });
  } catch (error) {
    throw new ProvisioningError(stepOf(error));
  }
}

/** The step named when an approval's tenant is not in the register. */
export const TENANT_NOT_REGISTERED = 'approval-tenant-not-registered';

/**
 * The step an approval's refusal is named by. Three are waiting, not failing: the approval is with
 * the API, and the database will take it once the tenant has paid, its sign-in is in order or a
 * place is free, so the reconcile tries again. A tenant that has left is refused for good, and so
 * is one whose trial is not there to promote: the trial is linked at sign-up and never later. So is
 * one whose customer asked for erasure after the API approved.
 */
function stepOf(error: unknown): string {
  if (error instanceof TenantReturnRefusedError) return RETURN_REFUSED;
  if (error instanceof TenantTrialError) return error.reason;
  if (error instanceof UpgradeHoldRefusedError && error.refusal === 'erasure-open') {
    return ERASURE_REQUESTED;
  }
  // A tenant the register does not hold: its own named step, so the reconciler reports it once
  // and goes on, trying it again each pass in case the row appears.
  if (error instanceof TenantNotRegisteredError) return TENANT_NOT_REGISTERED;
  if (error instanceof TenantNotPaidError) return NOT_PAID;
  if (error instanceof TenantSignInNotReadyError) return SIGN_IN_NOT_READY;
  if (error instanceof TenantNameMissingError) return NAME_MISSING;
  if (error instanceof NoPlacementCapacityError) return NO_FREE_PLACE;
  return 'record-approval';
}

type Page = (bound: true, identity: Signed) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

export interface RequestsScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

/** The step name of an approval refused because its tenant has left: never retried. */
export const RETURN_REFUSED = 'return-refused';
/** The step names of an approval refused because the tenant has no trial to promote, or another: never retried. */
export const NO_TRIAL = 'no-trial';
export const OTHER_TRIAL = 'other-trial';
/** The step name of an approval refused because its customer has asked for erasure: never retried. */
export const ERASURE_REQUESTED = 'erasure-requested';
/** Every step that is refused for good, with the page the owner is told on. */
const REFUSED_FOR_GOOD: Readonly<Record<string, string>> = {
  [RETURN_REFUSED]: '/requests/return-refused',
  [NO_TRIAL]: '/requests/blocked/no-trial',
  [OTHER_TRIAL]: '/requests/blocked/other-trial',
  [ERASURE_REQUESTED]: '/requests/erasure-requested',
};
/** The page for a failure that is refused for good; undefined for any other. */
export function refusedForGoodPathOf(error: unknown): string | undefined {
  return error instanceof ProvisioningError ? REFUSED_FOR_GOOD[error.message] : undefined;
}
/** The step names of an approval the database holds back for now: tried again at every pass. */
export const NOT_PAID = 'not-paid';
export const SIGN_IN_NOT_READY = 'sign-in-not-ready';
export const NAME_MISSING = 'name-missing';
export const NO_FREE_PLACE = 'no-free-place';
/** Every step that means "waiting", in the order the queue lists them. */
export const WAITING_STEPS = [NOT_PAID, NAME_MISSING, SIGN_IN_NOT_READY, NO_FREE_PLACE] as const;
export type WaitingStep = (typeof WAITING_STEPS)[number];

/** Whether a failure is one of the waiting steps. */
export function waitingStepOf(error: unknown): WaitingStep | undefined {
  return error instanceof ProvisioningError
    ? WAITING_STEPS.find((step) => step === error.message)
    : undefined;
}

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
/** Mark paid with the invoice reference, then approve. */
export const PAY_AND_APPROVE_PATH = '/requests/pay-and-approve';
export const REFERENCE_REFUSED_PATH = '/requests/reference-refused';
/** Records the invoice reference of a waiting request, the invoice having been sent. */
export const INVOICE_SENT_PATH = '/requests/invoice-sent';
export const INVOICE_RECORDED_PATH = '/requests/invoice-recorded';
export const RETURN_REFUSED_PATH = '/requests/return-refused';
/** Where an approval lands when the customer asked for erasure after the API took it: never recorded. */
export const ERASURE_REQUESTED_PATH = '/requests/erasure-requested';
/** Where an approval lands when a rule stops it before the API is asked: nothing was sent. */
export const BLOCKED_PATH = '/requests/blocked';
/** Where an approval lands when the sign-up has no address on record: nothing was sent, and the page says why. */
export const SIGNUP_ADDRESS_MISSING_PATH = '/requests/signup-address-missing';
/** Where an approval lands when the API took it and the database is holding it back for now. */
export const WAITING_PATH = '/requests/waiting';
const blockedPath = (blocker: ApprovalBlocker | 'not-registered'): string =>
  `${BLOCKED_PATH}/${blocker}`;
const BLOCKERS: readonly (ApprovalBlocker | 'not-registered')[] = [
  'no-trial',
  'trial-not-ended',
  'other-trial',
  'no-open-hold',
  'not-paid',
  'name-missing',
  'sign-in-not-ready',
  'no-free-place',
  'returned',
  'no-sign-in',
  'sign-up-broken',
  'not-registered',
];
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
  essentials: 'Essentials',
  'professional-enquiry': 'Professional enquiry',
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
  lock?: SignupLock,
  checks?: ApprovalChecks,
  namesOf?: NamesOf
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

  /**
   * Whether a rule stops this tenant's approval now, as the page to send the owner to; undefined
   * when none does. Only reads: nothing is written here, so a refused click changes nothing.
   */
  async function stoppedBy(
    { tenant_id: tenantId, demo_id: demoId }: PromotionRequest,
    reference?: string
  ): Promise<string | undefined> {
    if (checks === undefined) return undefined;
    const readiness = await checks.readinessOf(tenantId, trialNamedBy(demoId));
    if (readiness === null) return blockedPath('not-registered');
    const blockers =
      reference === undefined
        ? readiness.blockers
        : readiness.blockers.filter((blocker) => blocker !== 'not-paid');
    const [first] = blockers;
    if (first !== undefined) return blockedPath(first);
    return undefined;
  }

  /**
   * Marks the tenant paid with the owner's reference when the payment rule is what is unmet. Call
   * only after `stoppedBy` has passed and the address is on record.
   */
  async function markPaidIfDue(
    { tenant_id: tenantId, demo_id: demoId }: PromotionRequest,
    reference?: string
  ): Promise<void> {
    if (checks === undefined || reference === undefined) return;
    const readiness = await checks.readinessOf(tenantId, trialNamedBy(demoId));
    // One database write, the same values again if the click is repeated.
    if (readiness?.blockers.includes('not-paid')) {
      await checks.markPaid(tenantId, reference);
    }
  }

  /** The path to send the owner to once an approval has been tried. */
  async function approve(requestId: string, reference?: string): Promise<string> {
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
      // The same rules the database holds, before the API is asked, so the API's ledger never
      // holds an approval the database refused. A blocked request goes to its blocked page first,
      // whatever address it has on record.
      const stopped = await stoppedBy(waiting, reference);
      if (stopped !== undefined) return stopped;
      // The address is read before any payment is marked: a sign-up with none on record is
      // refused here, so no payment is marked and then the approval fails.
      const address = await signupAddressOf(waiting.demo_id, waiting.tenant_id);
      if (address === undefined) return SIGNUP_ADDRESS_MISSING_PATH;
      body = { signup_address: address };
      await markPaidIfDue(waiting, reference);
    }
    const result = await approvePromotionRequest({
      ...call(),
      path: { id: requestId },
      ...(body === undefined ? {} : { body }),
    });
    if (result.data !== undefined) {
      try {
        await recordApprovalOf(recordApproval, result.data.approval, result.data);
      } catch (error) {
        // The API has it and the database is holding it back: say so, and that it is retried.
        const step = waitingStepOf(error);
        if (step !== undefined) return `${WAITING_PATH}/${step}`;
        const refused = refusedForGoodPathOf(error);
        if (refused !== undefined) return refused;
        throw error;
      }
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
    const registered =
      held === undefined ? listed : listed.filter((request) => held.has(request.tenant_id));
    const lapsed =
      listed.length > registered.length
        ? `<p>Left off because the sign-up lapsed: ${listed.length - registered.length}</p>`
        : '';
    const checked = await Promise.all(
      registered.map(async (request) => ({
        request,
        readiness:
          checks === undefined || request.tier !== 'essentials'
            ? undefined
            : await checks.readinessOf(request.tenant_id, trialNamedBy(request.demo_id)),
      }))
    );
    // The API cannot tell a sign-up from any other tenant with no trial, so the database does:
    // one the rules say can never be approved without a trial asked for nothing and is not listed.
    const offered = checked.filter(
      ({ request, readiness }) =>
        request.demo_id !== NO_TRIAL_DEMO_ID || readiness?.blockers.includes('no-trial') !== true
    );
    const pending = offered.map(({ request }) => request);
    const names =
      namesOf === undefined
        ? new Map<string, { siteName: string | null; publicationName: string | null }>()
        : await namesOf([
            ...pending.map((request) => request.tenant_id),
            ...approved.map((request) => request.tenant_id),
          ]);
    const readiness = offered.map((one) => one.readiness);
    const columns =
      checks === undefined ? '' : '<th>Payment</th><th>Log-in</th><th>Server place</th>';
    const nameColumn = namesOf === undefined ? '' : '<th>Names</th>';
    const waiting =
      pending.length === 0
        ? '<p>Nothing is waiting.</p>'
        : `<table class="keep-heads"><thead><tr><th>Reference</th>${nameColumn}<th>Plan</th><th>Asked</th>${columns}<th></th></tr></thead><tbody>${pending
            .map((request, index) =>
              pendingRow(
                request,
                checks === undefined ? undefined : (readiness[index] ?? null),
                namesOf === undefined
                  ? undefined
                  : `<td>${namesHtml(request.tenant_id, names.get(request.tenant_id))}</td>`
              )
            )
            .join('')}</tbody></table>`;
    const done =
      approved.length === 0
        ? ''
        : `<h2>Approved.</h2><ul>${approved
            .slice(-APPROVED_SHOWN)
            .reverse()
            .map((request) => approvedItem(request, names.get(request.tenant_id)))
            .join('')}</ul>`;
    return `<h1>Waiting for your approval.</h1>${waiting}${lapsed}${done}`;
  };

  const outcome =
    (line: string, more = ''): Page =>
    () =>
      Promise.resolve(`<p>${line}</p>${more}<p><a href="${QUEUE_PATH}">Back to approvals</a></p>`);

  /** The approval was refused: it changed nothing, and the request still waits. Names each document pending. */
  const documentsRefusal = (kinds: readonly AcceptableDocument[]): Page =>
    outcome(
      'Not approved. They have not yet accepted:',
      kinds.length === 0
        ? ''
        : `<ul>${kinds.map((kind) => `<li>${KIND_LABEL[kind]}</li>`).join('')}</ul>`
    );

  const approveAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');
    // One thing at a time with the expiry tick (see signupLock.ts).
    return exclusive(() => approve(form.get('request_id') ?? ''));
  };

  /** The one click for an unpaid customer: the invoice reference, marked paid, approved. */
  const payAndApproveAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');
    const reference = form.get('reference') ?? '';
    // Without the database's rules in this process there is nothing to mark paid in.
    if (checks === undefined) return NOT_APPROVABLE_PATH;
    if (reference === '' || !referenceIsAcceptable(reference)) return REFERENCE_REFUSED_PATH;
    // One thing at a time with the expiry tick, as for Approve.
    return exclusive(() => approve(form.get('request_id') ?? '', reference));
  };

  /** The owner sent the invoice: its reference is recorded now, so a late payment has a home. */
  const invoiceSentAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new ProvisioningError('not-owner');
    const reference = form.get('reference') ?? '';
    if (checks === undefined) return NOT_APPROVABLE_PATH;
    if (reference === '' || !referenceIsAcceptable(reference)) return REFERENCE_REFUSED_PATH;
    const id = form.get('request_id') ?? '';
    const waiting = (await list('pending')).find((request) => request.request_id === id);
    if (waiting === undefined) return NOT_FOUND_PATH;
    await checks.recordReference(waiting.tenant_id, reference);
    return INVOICE_RECORDED_PATH;
  };

  return {
    nav: [{ label: 'Approvals', href: QUEUE_PATH }],
    pages: {
      [QUEUE_PATH]: queue,
      [NOT_FOUND_PATH]: outcome('REQUEST_NOT_FOUND'),
      [NOT_APPROVABLE_PATH]: outcome('REQUEST_NOT_APPROVABLE'),
      [SIGNUP_LAPSED_PATH]: outcome('REQUEST_SIGNUP_LAPSED'),
      [SIGNUP_ADDRESS_MISSING_PATH]: outcome(
        'This sign-up cannot be approved yet.',
        '<p>The sign-up has no address on record. Nothing was approved, and nothing was sent.</p>'
      ),
      [REFERENCE_REFUSED_PATH]: outcome('REQUEST_REFERENCE_REFUSED'),
      [INVOICE_RECORDED_PATH]: outcome('Invoice recorded.'),
      [RETURN_REFUSED_PATH]: outcome('APPROVAL_RETURN_REFUSED'),
      [ERASURE_REQUESTED_PATH]: outcome('APPROVAL_ERASURE_REQUESTED'),
      ...Object.fromEntries(
        BLOCKERS.map((blocker) => [blockedPath(blocker), outcome(blockedLine(blocker))])
      ),
      ...Object.fromEntries(
        WAITING_STEPS.map((step) => [`${WAITING_PATH}/${step}`, outcome(waitingLine(step))])
      ),
      [DOCUMENTS_GATE_NOT_CONFIGURED_PATH]: outcome('DOCUMENTS_GATE_NOT_CONFIGURED'),
      [DOCUMENTS_NOT_ACCEPTED_PATH]: documentsRefusal([]),
      ...Object.fromEntries(
        kindCombinations().map((kinds) => [documentsRefusalPath(kinds), documentsRefusal(kinds)])
      ),
    },
    actions: {
      [APPROVE_PATH]: approveAction,
      [PAY_AND_APPROVE_PATH]: payAndApproveAction,
      [INVOICE_SENT_PATH]: invoiceSentAction,
    },
  };
}

const PAYMENT_LABEL: Readonly<Record<ApprovalReadiness['payment'], string>> = {
  unpaid: 'Not paid',
  paid: 'Paid',
  overdue: 'Overdue',
};
const SIGN_IN_LABEL: Readonly<Record<ApprovalReadiness['signIn'], string>> = {
  ready: 'Ready',
  refused: 'Cannot log in',
  exempt: 'Not needed',
};
const PLACE_LABEL: Readonly<Record<ApprovalReadiness['place'], string>> = {
  placed: 'Has one',
  free: 'One free',
  full: 'None free',
  'not-allocated': 'Not assigned here',
};

/** The trial a request names; undefined for a sign-up with none. */
function trialNamedBy(demoId: string): string | undefined {
  return demoId === NO_TRIAL_DEMO_ID ? undefined : demoId;
}

/** Why Approve is off, in the page's placeholder words, for each rule. */
function blockedLine(blocker: ApprovalBlocker | 'not-registered'): string {
  switch (blocker) {
    case 'no-trial':
      return 'There is no trial to move.';
    case 'trial-not-ended':
      return 'APPROVE_BLOCKED_TRIAL_NOT_ENDED';
    case 'other-trial':
      return "The request is for someone else's trial.";
    case 'no-open-hold':
      return 'The upgrade request is no longer open.';
    case 'not-paid':
      return 'Not paid.';
    case 'name-missing':
      return 'No name recorded.';
    case 'sign-in-not-ready':
      return 'APPROVE_BLOCKED_SIGN_IN';
    case 'no-free-place':
      return 'No server place is free.';
    case 'returned':
      return 'This customer has left.';
    case 'no-sign-in':
      return 'An internal site nobody can log in to.';
    case 'sign-up-broken':
      return 'Their sign-up did not finish, so they cannot log in.';
    case 'not-registered':
      return 'Not in the tenant register.';
  }
}

/** What the owner is told when the API has the approval and the database holds it back. */
function waitingLine(step: WaitingStep): string {
  switch (step) {
    case 'not-paid':
      return 'Approved. It goes ahead by itself once they have paid.';
    case 'name-missing':
      return 'Approved. It goes ahead by itself once a name is recorded.';
    case 'sign-in-not-ready':
      return 'Approved. It goes ahead by itself once they can log in.';
    case 'no-free-place':
      return 'Approved. It goes ahead by itself once a server place is free.';
  }
}

/** The parent of every site's address, as the sign-up page tells the customer it. */
const SITE_ADDRESS_PARENT = 'sites.publicpress.co.uk';

/**
 * The names a waiting or approved row shows, each escaped; a name not given says so. The tenant id
 * sits beside them, so a name the customer chose cannot be taken for another customer's.
 */
export function namesHtml(
  tenantId: string,
  names: { siteName: string | null; publicationName: string | null } | undefined
): string {
  const line = (label: string, value: string | null | undefined) => {
    const shown =
      value === undefined || value === null || value === '' ? 'Not given' : escapeHtml(value);
    return `<span>${label} ${shown}</span>`;
  };
  // The address the site will have: its name under the sites parent. Shown only when a name is held.
  const siteName = names?.siteName;
  const address =
    siteName === undefined || siteName === null || siteName === ''
      ? null
      : `${siteName}.${SITE_ADDRESS_PARENT}`;
  // One name to a line, so the publication, the site and the tenant do not run together.
  return `${line('Publication:', names?.publicationName)}<br>${line('Site:', siteName)}<br>${line('REQUEST_SITE_ADDRESS', address)}<br><span>Tenant: <code>${escapeHtml(tenantId)}</code></span>`;
}

/**
 * One waiting request. `readiness` is undefined when the console has no rules to show; null when
 * the tenant is not registered. A professional enquiry is recorded and listed, but the contract
 * refuses to approve one, so it carries no button.
 */
function pendingRow(
  request: PromotionRequest,
  readiness?: ApprovalReadiness | null,
  names?: string
): string {
  const id = escapeHtml(request.request_id);
  const approveForm = (action: string, extra: string, button: string, disabled: boolean) =>
    `<form method="post" action="${action}"><input type="hidden" name="request_id" value="${id}">${extra}<button type="submit"${disabled ? ' disabled' : ''}>${button}</button></form>`;
  let cells = '';
  let action = '';
  if (request.tier === 'essentials') {
    if (readiness === undefined) {
      action = approveForm(APPROVE_PATH, '', 'Approve', false);
    } else if (readiness === null) {
      cells = '<td></td><td></td><td></td>';
      action = `${approveForm(APPROVE_PATH, '', 'Approve', true)}<p>${blockedLine('not-registered')}</p>`;
    } else {
      cells = `<td>${PAYMENT_LABEL[readiness.payment]}</td><td>${SIGN_IN_LABEL[readiness.signIn]}</td><td>${PLACE_LABEL[readiness.place]}</td>`;
      const [first] = readiness.blockers;
      if (first === undefined) {
        action = approveForm(APPROVE_PATH, '', 'Approve', false);
      } else {
        const reasons = readiness.blockers.map((b) => `<li>${blockedLine(b)}</li>`).join('');
        // Only payment stands in the way: the one click takes the reference, marks paid and approves.
        const onlyPayment = readiness.blockers.every((b) => b === 'not-paid');
        const pay = onlyPayment
          ? approveForm(
              PAY_AND_APPROVE_PATH,
              `<label>Invoice reference <input type="text" name="reference" required maxlength="64" value="${escapeHtml(readiness.billingReference ?? '')}"></label>`,
              'Mark paid and approve',
              false
            )
          : '';
        // An unpaid customer's invoice reference is recorded when the owner sends the invoice.
        const invoice =
          readiness.payment === 'unpaid'
            ? `${approveForm(
                INVOICE_SENT_PATH,
                `<label>Invoice reference <input type="text" name="reference" required maxlength="64" value="${escapeHtml(readiness.billingReference ?? '')}"></label>`,
                'Record invoice sent',
                false
              )}${readiness.billingReference === null ? '<p>No invoice recorded.</p>' : ''}`
            : '';
        action = `${approveForm(APPROVE_PATH, '', 'Approve', true)}<ul>${reasons}</ul>${pay}${invoice}`;
      }
    }
  } else if (readiness !== undefined) {
    cells = '<td></td><td></td><td></td>';
  }
  return `<tr><td><code>${id}</code></td>${names ?? ''}<td>${TIER_LABEL[request.tier]}</td><td><time datetime="${escapeHtml(machineTime(request.requested_at))}">${escapeHtml(dayText(request.requested_at))}</time></td>${cells}<td>${action}</td></tr>`;
}

function approvedItem(
  request: PromotionRequest,
  names?: { siteName: string | null; publicationName: string | null }
): string {
  const at = request.approval === null ? '' : escapeHtml(dayText(request.approval.approved_at));
  const who = names === undefined ? '' : ` ${namesHtml(request.tenant_id, names)}`;
  return `<li><code>${escapeHtml(request.request_id)}</code>${who} ${TIER_LABEL[request.tier]} approved ${at}</li>`;
}
