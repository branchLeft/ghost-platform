import { CONSENT_WORDING_VERSION } from '../src/tenant/consentWording.js';

/**
 * The consent record an Essentials request carries. Approval is refused with
 * `consent-missing` for a request without one, so every fixture that asks for
 * Essentials passes this.
 */
export const ESSENTIALS_CONSENT = {
  id: '6f1c2a4e-9b7d-4c3e-8a21-0d5e7f9a1b2c',
  recorded_at: '2026-12-01T10:00:00.000Z',
  wording_version: CONSENT_WORDING_VERSION,
};
