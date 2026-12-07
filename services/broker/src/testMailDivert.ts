/**
 * The arrival divert (option M1 of the live-journey mail design). Wraps the arrival sender so
 * that an arrival for a reserved test address is held in the test mail sink and
 * never handed to the relay. Every other arrival goes to the real sender
 * unchanged, so a prospect's arrival behaves exactly as it did before.
 *
 * The owner's due-diligence copy is NOT diverted here. Whether a test run's copy
 * still mails the owner is not decided: OWNER_COPY_ON_TEST_RUN_PLACEHOLDER (the
 * open ruling). Until it is ruled, controlPlaneDemoOwnerCopy.ts is
 * unchanged.
 */
import type { Arrival } from './controlPlaneDemoProvision.js';
import { isReservedTestAddress, type MailSinkStore } from './testMailSink.js';

/** Placeholder for the open due-diligence copy ruling on test runs. Not read by any code. */
export const OWNER_COPY_ON_TEST_RUN_PLACEHOLDER = 'OWNER_COPY_ON_TEST_RUN_PLACEHOLDER';

export interface ArrivalDivertDeps {
  readonly sink: MailSinkStore;
  /** The real arrival sender, used for every address outside the reserved class. */
  readonly sendToProspect: (arrival: Arrival) => Promise<void>;
  /** Reason codes only: never an address or a passphrase. */
  readonly log: (line: string) => void;
}

/**
 * The text held for a test run. The prose is ALL_CAPS placeholders for the owner to
 * write; only the fields the runner reads are filled in, as key=value.
 */
export function arrivalMailFor(arrival: Arrival): { subject: string; text: string } {
  return {
    subject: 'ARRIVAL_MAIL_SUBJECT_PLACEHOLDER',
    text: [
      'ARRIVAL_MAIL_BODY_PLACEHOLDER',
      `hostname=${arrival.hostname}`,
      `passphrase=${arrival.passphrase}`,
      `expires=${arrival.expiresAt.toISOString()}`,
    ].join('\n'),
  };
}

/**
 * Returns an arrival sender that diverts a reserved test address into the sink.
 * A divert that holds nothing (the sink refused the address) throws, so the
 * attempt fails visibly rather than reporting a delivered arrival nobody can read.
 */
export function divertReservedArrival(
  deps: ArrivalDivertDeps
): (arrival: Arrival) => Promise<void> {
  return async (arrival) => {
    if (isReservedTestAddress(arrival.address)) {
      const outcome = await deps.sink.put(arrival.address, arrivalMailFor(arrival));
      if (outcome !== 'stored') {
        throw new Error('arrival divert: the sink did not hold the test mail');
      }
      deps.log('arrival: reserved test address diverted to the sink');
      return;
    }
    await deps.sendToProspect(arrival);
  };
}
