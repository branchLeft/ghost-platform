import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNER_CREDENTIAL,
  TENANT_A,
  raw,
  startMock,
  type RunningMock,
} from '../support/mockHarness.js';
import { CONSENT } from './consentRecord.js';

let running: RunningMock | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

// A synthetic address: no real person or tenant is named in these tests.
const ADDRESS = 'signup-address@example.test';
const JSON_HEADERS = { 'content-type': 'application/json', 'x-owner-credential': OWNER_CREDENTIAL };

/** A pending Essentials request, and every address the store was handed at approval. */
async function pending(): Promise<{
  readonly baseUrl: string;
  readonly id: string;
  readonly handedOver: (string | undefined)[];
}> {
  running = await startMock();
  const { mock, baseUrl } = running;
  const created = mock.store.createRequest(TENANT_A, 'essentials', CONSENT);
  if (created.kind !== 'recorded') throw new Error('no request');
  const handedOver: (string | undefined)[] = [];
  const real = mock.store.approve.bind(mock.store);
  mock.store.approve = (id, address) => {
    handedOver.push(address);
    return real(id, address);
  };
  return { baseUrl, id: created.request.request_id, handedOver };
}

describe('approve carries the verified sign-up address', () => {
  it('hands the address to the store when the call carries it', async () => {
    const { baseUrl, id, handedOver } = await pending();
    const answer = await raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: JSON_HEADERS,
      body: JSON.stringify({ signup_address: ADDRESS }),
    });
    expect(answer.status).toBe(200);
    expect(handedOver).toEqual([ADDRESS]);
    expect(JSON.stringify(answer.json)).not.toContain(ADDRESS);
  });

  it('refuses an Essentials approval with no body, as an older console sends it', async () => {
    const { baseUrl, id, handedOver } = await pending();
    const answer = await raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: { 'x-owner-credential': OWNER_CREDENTIAL },
    });
    expect([answer.status, answer.json]).toEqual([
      400,
      { status: 400, title: 'signup-address-required' },
    ]);
    expect(handedOver).toEqual([undefined]);
  });

  it('refuses an Essentials approval with an empty object', async () => {
    const { baseUrl, id } = await pending();
    const answer = await raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect([answer.status, answer.json]).toEqual([
      400,
      { status: 400, title: 'signup-address-required' },
    ]);
  });

  it('refuses a malformed address without echoing it', async () => {
    const { baseUrl, id, handedOver } = await pending();
    const bad = 'not-an-address-SECRET-MARKER';
    const answer = await raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: JSON_HEADERS,
      body: JSON.stringify({ signup_address: bad }),
    });
    expect(answer.status).toBe(400);
    expect(JSON.stringify(answer.json)).not.toContain('SECRET-MARKER');
    expect(handedOver).toEqual([]);
  });

  it('ignores a field the contract does not name, and never echoes it', async () => {
    const { baseUrl, id } = await pending();
    const answer = await raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: JSON_HEADERS,
      body: JSON.stringify({ other: ADDRESS }),
    });
    expect(JSON.stringify(answer.json)).not.toContain(ADDRESS);
  });
});
