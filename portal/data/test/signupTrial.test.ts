import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DemoState } from '../src/demoStates.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { tenantRegister } from '../src/schema.js';
import type { SiteWordsInput } from '../src/siteWords.js';
import { createFixture, trialRequest, type Fixture } from './helpers.js';
import { functionText } from './sqlSabotage.js';

// Which trial a sign-up is tied to, through the production writers. Each rule is proven by
// sabotage too: the same scenario against the committed function, and against a copy with that
// one rule changed. A change that matches nothing throws, so it cannot turn into a no-op.

const DEMO_LINK = 'portal.tenant_register_demo_link()';

const RUNNING = "ARRAY['LIVE', 'REBUILDING', 'EXTENDED', 'EXPIRING']";
const SAME_PERSON =
  "ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')";
const EXACTLY_ONE = ') = 1 THEN';
const WORDS_SIGNUP = 'portal.accept_signup(text, text, text, text)';

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;
let slot = 0;

beforeEach(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
  slot = 0;
});
afterEach(async () => {
  await fx.close();
});

/** A trial of `subject`, brought to LIVE and then through `states`. */
async function trialOf(subject: string, states: readonly DemoState[] = []): Promise<string> {
  const { demoId } = await prospect.submit(trialRequest(subject));
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.bindSlot(demoId, (slot += 1));
  await provisioner.transition(demoId, 'LIVE');
  for (const state of states) {
    if (state === 'EXTENDED') await provisioner.extend(demoId);
    else await provisioner.transition(demoId, state);
  }
  return demoId;
}

/** The trial the database ties to a sign-up `subject` makes now. */
async function tiedAtSignUp(subject: string): Promise<string | null> {
  const name = `trial-${randomUUID().slice(0, 8)}`;
  expect(await prospect.signUp(subject, name)).toBe('created');
  const [row] = await fx.adminDb
    .select({ demoId: tenantRegister.demoId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantName, name));
  if (row === undefined) throw new Error('the sign-up has no register row');
  return row.demoId;
}

/** A sign-up `subject` makes now, and the publication name its register row holds. */
async function nameAtSignUp(subject: string, site?: SiteWordsInput): Promise<string | null> {
  const name = `trial-${randomUUID().slice(0, 8)}`;
  expect(await prospect.signUp(subject, name, site)).toBe('created');
  const [row] = await fx.adminDb
    .select({ publicationName: tenantRegister.publicationName })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantName, name));
  if (row === undefined) throw new Error('the sign-up has no register row');
  return row.publicationName;
}

describe('a sign-up tied to a running trial takes the trial\u2019s publication name', () => {
  it('with no name of its own, the register row holds the name the trial was asked with', async () => {
    const subject = person();
    await trialOf(subject);
    expect(await nameAtSignUp(subject)).toBe(trialRequest(subject).publicationName);
  });

  it('with a name given at sign-up, that name is kept', async () => {
    const subject = person();
    await trialOf(subject);
    expect(await nameAtSignUp(subject, { publicationName: 'Own name' })).toBe('Own name');
  });

  it('with the sign-up writing over it, the name is lost: the first test would be red', async () => {
    const committed = await functionText(fx.admin, WORDS_SIGNUP);
    const kept = 'COALESCE(p_publication_name, r.publication_name)';
    expect(committed.split(kept)).toHaveLength(2);
    await fx.admin.query(committed.replace(kept, 'p_publication_name'));
    const subject = person();
    await trialOf(subject);
    expect(await nameAtSignUp(subject)).toBeNull();
  });
});

/** Replaces the function with a copy that has `from` changed to `to` wherever it stands. */
async function sabotage(from: string, to: string, times: number): Promise<void> {
  const committed = await functionText(fx.admin, DEMO_LINK);
  if (committed.split(from).length !== times + 1) {
    throw new Error(`the target must occur exactly ${times} time(s) in the function`);
  }
  await fx.admin.query(committed.split(from).join(to));
}

const person = (): string => `subject-${randomUUID()}`;

describe('a sign-up made while the trial is running', () => {
  it.each([
    ['LIVE', []],
    ['REBUILDING', ['REBUILDING']],
    ['EXTENDED', ['EXTENDED']],
    ['EXPIRING', ['EXPIRING']],
  ] as const)('is tied to it: %s', async (_state, states) => {
    const subject = person();
    const demoId = await trialOf(subject, states);
    expect(await tiedAtSignUp(subject)).toBe(demoId);
  });

  it('with only LIVE counted, a sign-up from an extended trial has none: the test above would be red', async () => {
    await sabotage(RUNNING, "ARRAY['LIVE']", 1);
    const subject = person();
    await trialOf(subject, ['EXTENDED']);
    expect(await tiedAtSignUp(subject)).toBeNull();
  });
});

describe('a sign-up is tied to no trial', () => {
  it.each([
    ['ended', ['EXPIRING', 'PURGED']],
    ['stopped', ['KILLED']],
    ['frozen', ['FROZEN']],
    ['failed', ['REBUILDING', 'FAILED']],
    ['begun its promotion', ['PROMOTING']],
    ['been promoted', ['PROMOTING', 'PROMOTED']],
  ] as const)('when the trial has %s', async (_how, states) => {
    const subject = person();
    await trialOf(subject, states);
    expect(await tiedAtSignUp(subject)).toBeNull();
  });

  it('with ended trials counted, a sign-up is tied to one: the test above would be red', async () => {
    await sabotage(RUNNING, "ARRAY['LIVE', 'PURGED']", 1);
    const subject = person();
    const demoId = await trialOf(subject, ['EXPIRING', 'PURGED']);
    expect(await tiedAtSignUp(subject)).toBe(demoId);
  });

  it("when the running trial is another person's", async () => {
    await trialOf(person(), ['EXTENDED']);
    expect(await tiedAtSignUp(person())).toBeNull();
  });

  it("with the person not matched, a stranger's trial is tied: the test above would be red", async () => {
    await sabotage(SAME_PERSON, 'ON true', 2);
    const demoId = await trialOf(person(), ['EXTENDED']);
    expect(await tiedAtSignUp(person())).toBe(demoId);
  });

  it('when the person has two running, whichever states they are in', async () => {
    const subject = person();
    await trialOf(subject);
    await trialOf(subject, ['EXTENDED']);
    expect(await tiedAtSignUp(subject)).toBeNull();
  });

  it('with the count not held to one, two running trials give a guess: the test above would be red', async () => {
    await sabotage(EXACTLY_ONE, ') >= 1 THEN', 1);
    const subject = person();
    const both = [await trialOf(subject), await trialOf(subject, ['EXTENDED'])];
    expect(both).toContain(await tiedAtSignUp(subject));
  });
});
