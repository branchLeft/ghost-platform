import type { ConsentRecord } from '../../src/generated/index.js';

/** A consent record the portal would send for an Essentials request: a fixed one for tests that do not read it. */
export const CONSENT: ConsentRecord = {
  id: '00000000-0000-4000-8000-0000000000c1',
  recorded_at: '2026-01-01T00:00:00.000Z',
  wording_version: 'essentials-upgrade-v1',
};
