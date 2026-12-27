import type { accountRequest } from './schema.js';
import {
  InvalidDemoRequestError,
  NAME_MAX,
  hasControl,
  parseVerifiedAddress,
} from './demoRequest.js';

/** What a visitor with no account asks for one with. The address is not yet proved to be theirs. */
export interface AccountRequestInput {
  readonly address?: string | undefined;
  readonly givenName?: string | undefined;
  readonly familyName?: string | undefined;
}

/** The row the table takes; the time is the database's. */
export type NewAccountRequest = Omit<typeof accountRequest.$inferInsert, 'requestedAt'>;

/** A request the table would refuse, caught first. The message names the field and never the value. */
export class InvalidAccountRequestError extends Error {
  constructor(readonly field: keyof AccountRequestInput) {
    super(`account request: ${field} is missing or malformed`);
    this.name = 'InvalidAccountRequestError';
  }
}

function name(field: 'givenName' | 'familyName', value: string | undefined): string {
  const found = (value ?? '').trim();
  if (found === '' || [...found].length > NAME_MAX || hasControl(found, false)) {
    throw new InvalidAccountRequestError(field);
  }
  return found;
}

/** The request as the table holds it: a lower-case address and two names with no space around them. */
export function parseAccountRequest(input: AccountRequestInput): NewAccountRequest {
  let address: string;
  try {
    address = parseVerifiedAddress(input.address?.trim());
  } catch (error) {
    if (error instanceof InvalidDemoRequestError) throw new InvalidAccountRequestError('address');
    throw error;
  }
  return {
    address,
    givenName: name('givenName', input.givenName),
    familyName: name('familyName', input.familyName),
  };
}
