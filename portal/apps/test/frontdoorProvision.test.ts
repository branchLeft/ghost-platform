import { describe, expect, it } from 'vitest';
import { handleProvision, type ProvisionDeps } from '../src/frontdoor/provisionRoute.js';

const RECORDED = {
  demoId: 'demo-id',
  publicationName: 'PUBLICATION_NAME',
  submittedAt: new Date('2026-12-05T10:00:00.000Z'),
};

/** `null` stands for no request on record. */
function deps(found: typeof RECORDED | null = RECORDED): ProvisionDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ports: {
      ownRequest: (address: string) => {
        asked.push(address);
        return Promise.resolve(found ?? undefined);
      },
    },
  };
}

describe('the provisioning route', () => {
  it('refuses an unauthenticated request with 401 and asks the port nothing', async () => {
    const d = deps();
    const response = await handleProvision({ method: 'GET', verifiedAddress: undefined }, d);
    expect(response.status).toBe(401);
    expect(d.asked).toHaveLength(0);
  });

  it('shows a signed-in prospect the request on record for their own address, with its time', async () => {
    const d = deps();
    const response = await handleProvision({ method: 'GET', verifiedAddress: 'a@example.test' }, d);
    expect(response.status).toBe(200);
    expect(d.asked).toEqual(['a@example.test']);
    // The typed name is echoed with its underscore as a character reference.
    expect(response.body).toContain('PUBLICATION&#95;NAME');
    expect(response.body).toContain('2026-12-05T10:00:00.000Z');
  });

  it('answers 404 when the signed-in address has no request', async () => {
    const response = await handleProvision(
      { method: 'GET', verifiedAddress: 'a@example.test' },
      deps(null)
    );
    expect(response.status).toBe(404);
  });

  it('answers 405 to any method but GET', async () => {
    const response = await handleProvision(
      { method: 'POST', verifiedAddress: 'a@example.test' },
      deps()
    );
    expect(response.status).toBe(405);
  });
});
