import { describe, expect, it } from 'vitest';
import { enquiryRecipientOf } from '../src/tenant/professionalRoutes.js';
import { SUPPORT_VARIABLES, loadSupportSettings } from '../src/tenant/supportConfig.js';
import { FAKE_RECIPIENT, FAKE_SENDER } from './supportHarness.js';

const PASSWORD_FILE = '/FAKE_PASSWORD_FILE';
const SECRET = 'PASSWORD_MARKER_e7a1';
const ENQUIRY_ADDRESS = 'enquiry-inbox@example.org';

const VALID: Record<string, string> = {
  [SUPPORT_VARIABLES.host]: 'mx.example.org',
  [SUPPORT_VARIABLES.port]: '465',
  [SUPPORT_VARIABLES.security]: 'IMPLICIT',
  [SUPPORT_VARIABLES.user]: FAKE_SENDER,
  [SUPPORT_VARIABLES.passwordFile]: PASSWORD_FILE,
  [SUPPORT_VARIABLES.sender]: FAKE_SENDER,
  [SUPPORT_VARIABLES.recipient]: FAKE_RECIPIENT,
};

const reads = (path: string): string => {
  if (path !== PASSWORD_FILE) throw new Error('ENOENT');
  return SECRET;
};

describe('the enquiry recipient', () => {
  it('is loaded when PORTAL_ENQUIRY_RECIPIENT is a valid address, beside the support recipient', () => {
    const env = { ...VALID, [SUPPORT_VARIABLES.enquiryRecipient]: ENQUIRY_ADDRESS };
    const { support, disabledBecause } = loadSupportSettings(env, reads);
    expect(disabledBecause).toEqual([]);
    expect(support?.enquiryRecipient).toBe(ENQUIRY_ADDRESS);
    expect(support?.recipient).toBe(FAKE_RECIPIENT);
  });

  it('is absent when the variable is unset, so the support recipient is used', () => {
    const { support, disabledBecause } = loadSupportSettings(VALID, reads);
    expect(disabledBecause).toEqual([]);
    expect(support?.enquiryRecipient).toBeUndefined();
    expect(support).toBeDefined();
  });

  it('is absent when the variable is set to blanks, as for the other optional-looking values', () => {
    const env = { ...VALID, [SUPPORT_VARIABLES.enquiryRecipient]: '   ' };
    const { support, disabledBecause } = loadSupportSettings(env, reads);
    expect(disabledBecause).toEqual([]);
    expect(support?.enquiryRecipient).toBeUndefined();
  });

  it('switches support off, naming only the variable, when it is set and invalid', () => {
    const env = { ...VALID, [SUPPORT_VARIABLES.enquiryRecipient]: 'FAKE_BAD_ENQUIRY' };
    const { support, disabledBecause } = loadSupportSettings(env, reads);
    expect(support).toBeUndefined();
    expect(disabledBecause).toEqual([SUPPORT_VARIABLES.enquiryRecipient]);
    expect(JSON.stringify(disabledBecause)).not.toContain('FAKE_BAD_ENQUIRY');
  });

  it('enquiries go to the enquiry recipient when set, and to the support recipient when not', () => {
    const base = { mailer: { send: async () => undefined }, recipient: FAKE_RECIPIENT, sender: FAKE_SENDER };
    expect(enquiryRecipientOf(base)).toBe(FAKE_RECIPIENT);
    expect(enquiryRecipientOf({ ...base, enquiryRecipient: ENQUIRY_ADDRESS })).toBe(ENQUIRY_ADDRESS);
  });
});
