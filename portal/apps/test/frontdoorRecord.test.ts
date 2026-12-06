import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { demoRequest } from '../../data/src/schema.js';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import { DEMO_CONSENT_WORDING, DEMO_EXPLAINER_WORDING } from '../src/frontdoor/demoRequestPage.js';
import { handleDemoRequest } from '../src/frontdoor/demoRequestRoute.js';
import { handleProvision } from '../src/frontdoor/provisionRoute.js';

// The front door's routes against the real prospect role and table: a
// signed-in post writes one row with the answers and the database's time, a
// test-listed logo writes none, and the provisioning route reads back the
// address's own row.
let fixture: Fixture;
let prospect: ProspectDb;
const CHOICES = {
  themes: [],
  fonts: [],
  outletTypes: [{ slug: 'outlet-type', label: 'OUTLET_TYPE_LABEL' }],
};
const LOGO = Buffer.from(`LOGO-${randomUUID()}`);
const LOGO_HASH = createHash('sha256').update(LOGO).digest('hex');

beforeAll(async () => {
  fixture = await createFixture();
  prospect = new ProspectDb(fixture.prospect);
}, 60000);

afterAll(async () => {
  await fixture.close();
});

/** The rows the table holds for one verified address, read as the fixture's owner. */
const rowsFor = async (address: string) =>
  (await fixture.adminDb.select().from(demoRequest)).filter(
    (row) => row.verifiedAddress === address
  );

describe('the front door records a demo request', () => {
  it('a signed-in post writes the record with the answers and a timestamp from the database', async () => {
    const address = `front-${randomUUID()}@example.invalid`;
    const response = await handleDemoRequest(
      {
        method: 'POST',
        verifiedSubject: `subject-of-${address}`,
        verifiedAddress: address,
        fields: {
          publicationName: 'PUBLICATION_NAME',
          outletType: 'outlet-type',
          newToGhost: 'no',
          importSource: 'IMPORT_SOURCE',
        },
      },
      {
        ports: prospect,
        choices: CHOICES,
        logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
      }
    );
    expect(response.status).toBe(200);
    const [row] = await rowsFor(address);
    expect(row?.publicationName).toBe('PUBLICATION_NAME');
    expect(row?.newToGhost).toBe(false);
    expect(row?.importSource).toBe('IMPORT_SOURCE');
    expect(row?.consentWording).toBe(DEMO_CONSENT_WORDING);
    expect(row?.explainerWording).toBe(DEMO_EXPLAINER_WORDING);
    expect(row?.submittedAt).toBeInstanceOf(Date);

    const own = await handleProvision(
      { method: 'GET', verifiedAddress: address },
      { ports: prospect }
    );
    expect(own.status).toBe(200);
    expect(own.body).toContain('PUBLICATION_NAME');
  });

  it('a test-listed logo writes no row for its address', async () => {
    const address = `listed-${randomUUID()}@example.invalid`;
    const response = await handleDemoRequest(
      {
        method: 'POST',
        verifiedSubject: `subject-of-${address}`,
        verifiedAddress: address,
        fields: {
          publicationName: 'PUBLICATION_NAME',
          outletType: 'outlet-type',
          newToGhost: 'yes',
          logo: LOGO.toString('base64'),
        },
      },
      {
        ports: prospect,
        choices: CHOICES,
        logo: {
          verdicts: {
            getVerdict: (hash: string) =>
              Promise.resolve(hash === LOGO_HASH ? { classification: 'test' } : undefined),
          },
        },
      }
    );
    expect(response.status).toBe(422);
    expect(await rowsFor(address)).toHaveLength(0);
  });
});
