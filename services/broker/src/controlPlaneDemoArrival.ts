/**
 * The production `sendArrival` for the provisioning step (ProvisionDeps): the
 * owner's copy first, then the prospect's arrival mail, with the reserved test
 * address class kept apart from real mail in both directions. See
 * controlPlaneDemoArrival.md.
 *
 * Every arrival is classified before anything is sent:
 *   reserved  a well-formed address on `.invalid` (testMailSink.ts): held in the
 *             sink and never handed to a real mailer;
 *   real      one plain address that is not on `.invalid`: handed to the real
 *             prospect mailer, and never held in the sink;
 *   refused   anything else (several addresses, a display name, a `.invalid`
 *             address the sink would not hold): nothing is sent or held.
 */
import type { Arrival } from './controlPlaneDemoProvision.js';
import { copyPassphraseToOwner, type OwnerCopyDeps } from './controlPlaneDemoOwnerCopy.js';
import { divertReservedArrival } from './testMailDivert.js';
import { isReservedTestAddress, type MailSinkStore } from './testMailSink.js';

export type ArrivalAddressClass = 'reserved' | 'real' | 'refused';

/**
 * Whether a trial may send mail to a real address. A trusted trial's transactional
 * mail goes out; an untrusted trial's is refused, and nothing is sent.
 */
export type TrialTrust = 'trusted' | 'untrusted';

// One address and nothing else: no space, comma, semicolon, angle bracket, quote,
// bracket or backslash, so a second recipient or a display name cannot ride along.
const PLAIN_ADDRESS = /^[^\s@,;<>"'()[\]\\]+@[^\s@,;<>"'()[\]\\]+$/;
const RESERVED_TLD = 'invalid';

/**
 * Decides where an arrival's address may go. A `.invalid` address that the sink
 * would not hold is refused, never relayed: the class is never a way into real mail.
 */
export function classifyArrivalAddress(address: string): ArrivalAddressClass {
  if (isReservedTestAddress(address)) return 'reserved';
  const trimmed = address.trim();
  if (!PLAIN_ADDRESS.test(trimmed)) return 'refused';
  const domain = trimmed.slice(trimmed.lastIndexOf('@') + 1).toLowerCase();
  const labels = domain.split('.');
  if (labels.includes('') || labels[labels.length - 1] === RESERVED_TLD) return 'refused';
  return 'real';
}

export interface SendArrivalDeps {
  /** Where a reserved test address's arrival, and its owner copy, is held for the runner to read. */
  readonly sink: MailSinkStore;
  /** The owner's own copy of the passphrase, sent before any arrival (see controlPlaneDemoOwnerCopy.ts). */
  readonly ownerCopy: OwnerCopyDeps;
  /**
   * The real path to a prospect. None exists in the broker package today (the
   * portal's SMTP mailer carries support tickets only), so it is optional: when
   * it is absent, an arrival for a real address is refused and nothing is sent.
   */
  readonly sendToProspect?: (arrival: Arrival) => Promise<void>;
  /**
   * Whether a real prospect address may be sent to at all. Missing means nobody:
   * a real address is refused unless this returns true. It is given the address
   * trimmed and in lower case.
   */
  readonly acceptsProspect?: (address: string) => boolean;
  /**
   * The trust of the trial that owns the arrival's hostname. Missing, or a
   * hostname it does not know, means untrusted: a real address is refused.
   */
  readonly trustOf?: (hostname: string) => TrialTrust | undefined;
  /** Reason codes only: never an address or a passphrase. */
  readonly log: (line: string) => void;
}

/** Thrown, with a fixed message, when an arrival is refused before anything is sent. */
export class ArrivalRefusedError extends Error {
  constructor(
    readonly reason: 'address' | 'no-real-mailer' | 'not-accepted' | 'untrusted-trial'
  ) {
    super(
      reason === 'address'
        ? 'arrival refused: the address is not one plain address'
        : reason === 'no-real-mailer'
          ? 'arrival refused: no real mail path is configured for a prospect address'
          : reason === 'untrusted-trial'
            ? 'arrival refused: the trial is untrusted, so its mail is not sent'
            : 'arrival refused: the prospect address is not accepted for a real arrival'
    );
    this.name = 'ArrivalRefusedError';
  }
}

/**
 * The owner's copy for one arrival. A reserved test address's copy is held in
 * the sink beside its arrival and never mailed to the owner: on a test run the
 * owner gets no mail (owner ruling on test runs, 7 Dec). A prospect's copy goes
 * to the owner's mailbox as before. The owner address is still validated first.
 */
function ownerCopyFor(
  deps: SendArrivalDeps,
  arrival: Arrival,
  kind: ArrivalAddressClass
): OwnerCopyDeps {
  if (kind !== 'reserved') return deps.ownerCopy;
  return {
    ownerEmail: deps.ownerCopy.ownerEmail,
    log: deps.ownerCopy.log,
    mailer: {
      send: async (mail) => {
        const outcome = await deps.sink.put(arrival.address, {
          subject: mail.subject,
          text: mail.text,
        });
        if (outcome !== 'stored') {
          throw new Error('owner copy: the sink did not hold the test copy');
        }
      },
    },
  };
}

/**
 * Builds the `sendArrival` the provisioning step is given. It resolves only
 * once the arrival has gone (to the sink or to the real mailer) and throws when
 * it has not, so the attempt fails rather than reaching LIVE with a passphrase
 * nobody was sent. The owner's copy is sent first for every arrival: for a
 * reserved test address it goes to the sink with the arrival, for a prospect to
 * the owner's mailbox. The arrival is refused before the copy when it could not go.
 */
export function createSendArrival(deps: SendArrivalDeps): (arrival: Arrival) => Promise<void> {
  const refuseReal = async (): Promise<void> => {
    throw new ArrivalRefusedError('no-real-mailer');
  };
  const toProspect = deps.sendToProspect ?? refuseReal;
  const divert = divertReservedArrival({
    sink: deps.sink,
    sendToProspect: toProspect,
    log: deps.log,
  });
  return async (arrival) => {
    const kind = classifyArrivalAddress(arrival.address);
    if (kind === 'refused') {
      deps.log('arrival: address refused, nothing sent');
      throw new ArrivalRefusedError('address');
    }
    if (kind === 'real' && deps.sendToProspect === undefined) {
      deps.log('arrival: no real mail path configured, nothing sent');
      throw new ArrivalRefusedError('no-real-mailer');
    }
    if (kind === 'real' && deps.acceptsProspect?.(arrival.address.trim().toLowerCase()) !== true) {
      deps.log('arrival: prospect address not accepted, nothing sent');
      throw new ArrivalRefusedError('not-accepted');
    }
    if (kind === 'real' && deps.trustOf?.(arrival.hostname) !== 'trusted') {
      deps.log('arrival: trial is untrusted, nothing sent');
      throw new ArrivalRefusedError('untrusted-trial');
    }
    await copyPassphraseToOwner(ownerCopyFor(deps, arrival, kind), {
      hostname: arrival.hostname,
      slot: arrival.slot,
      expiresAt: arrival.expiresAt,
      passphrase: arrival.passphrase,
    });
    await divert(arrival);
  };
}
