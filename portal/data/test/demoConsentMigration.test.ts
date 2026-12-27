import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { demoRequest } from '../src/schema.js';
import { createFixture, type Fixture } from './helpers.js';

// A request recorded before the form had a box to tick holds the consent wording although nobody
// agreed to it. The migration that lets the column be empty takes it away from every such row.

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 60000);

afterAll(async () => {
  await fx.close();
});

const MIGRATIONS = fileURLToPath(new URL('../drizzle/', import.meta.url));

it('takes the consent away from a request recorded before the box, and nothing else', async () => {
  const demoId = randomUUID();
  await fx.adminDb.insert(demoRequest).values({
    demoId,
    verifiedSubject: demoId,
    verifiedAddress: `${demoId}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  const read = async () =>
    (await fx.adminDb.select().from(demoRequest).where(eq(demoRequest.demoId, demoId)))[0];
  const before = await read();
  expect(before?.consentWording).toBe('CONSENT_CONTACT_WORDING');

  const [file] = readdirSync(MIGRATIONS).filter((name) =>
    name.endsWith('_demo_request_form_answers.sql')
  );
  const sql = readFileSync(join(MIGRATIONS, file!), 'utf8');
  // The column and its check are there already: the fixture has run every migration.
  const consent = sql
    .split('--> statement-breakpoint')
    .filter((statement) => statement.includes('"consent_wording"'));
  expect(consent).toHaveLength(2);
  for (const statement of consent) await fx.admin.query(statement);

  expect(await read()).toEqual({ ...before, consentWording: null });
});
