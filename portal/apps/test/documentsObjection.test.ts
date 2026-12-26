import { describe, expect, it } from 'vitest';
import { bindTenant, type HealthView, type TenantScope } from 'ghost-platform-portal-data/tenant';
import { renderDocuments, type UpcomingShown } from '../src/shell/documentsHtml.js';
import {
  createSupportRoutes,
  OBJECT_SEND_PATH,
  OBJECTION_SENT_PATH,
} from '../src/tenant/supportRoutes.js';
import { SENT_PATH } from '../src/tenant/supportSubmitter.js';
import {
  FAKE_CONTACT,
  FAKE_RECIPIENT,
  FAKE_SENDER,
  formOf,
  reading,
  RecordingMailer,
} from './supportHarness.js';

const TENANT_ONE = '11111111-1111-4111-8111-111111111111';
const TENANT_TWO = '22222222-2222-4222-8222-222222222222';
const SUBJECT_ID = 'subject-id-user-a-7f3e';
const at = new Date(1_800_000_000_000);

const upcoming = (version: number): UpcomingShown => ({
  document: {
    kind: 'subprocessors',
    version,
    title: 'SUBPROCESSORS_TITLE',
    body: 'BODY',
    entries: [],
    effectiveAt: at,
  },
  added: [{ name: 'NEWCO', purpose: 'PURPOSE_PLACEHOLDER' }],
  removed: [],
});

/** A reader answering per scope only, with one announced change for tenant one and none for tenant two. */
class FakeUpcoming {
  announced: readonly UpcomingShown[] = [upcoming(3)];
  readonly scopes: string[] = [];
  async upcomingSubprocessors(scope: TenantScope): Promise<readonly UpcomingShown[]> {
    this.scopes.push(scope.tenantId);
    return scope.tenantId === TENANT_ONE ? this.announced : [];
  }
  async ownRegistration(scope: TenantScope): Promise<{ tenantId: string }> {
    return { tenantId: scope.tenantId };
  }
  async ownHealth(): Promise<HealthView> {
    return reading();
  }
}

function build() {
  const reader = new FakeUpcoming();
  const mailer = new RecordingMailer();
  const routes = createSupportRoutes(
    { mailer, recipient: FAKE_RECIPIENT, sender: FAKE_SENDER },
    reader,
    () => 5000
  );
  const act = (scope: TenantScope, fields: Record<string, string>) =>
    routes.actions[OBJECT_SEND_PATH]!(scope, { subject: SUBJECT_ID }, formOf(fields));
  return { reader, mailer, routes, act };
}

describe('the documents page acceptance list', () => {
  it('never shows the subject id, whatever the row stores', () => {
    const html = renderDocuments(
      [],
      new Set(),
      [
        {
          kind: 'terms',
          version: 1,
          acceptedBy: 'ACCEPTED_BY_TEST_VALUE',
          acceptedAt: at,
          acceptedName: null,
          acceptedAddress: null,
        },
      ],
      []
    );
    expect(html).toContain('TERMS VERSION 1 ACCEPTED ON');
    expect(html).not.toContain(SUBJECT_ID);
    expect(html).not.toContain('ACCEPTED_BY');
  });

  it('shows the announced change with an objection link only where support is on', () => {
    const withLink = renderDocuments([], new Set(), [], [upcoming(3)], '/documents/object');
    expect(withLink).toContain('<a href="/documents/object">HOW_TO_OBJECT_LINK_PLACEHOLDER</a>');
    const without = renderDocuments([], new Set(), [], [upcoming(3)]);
    expect(without).toContain('HOW_TO_OBJECT_PLACEHOLDER');
    expect(without).not.toContain('<a href');
  });

  it('escapes a hostile objection path', () => {
    const html = renderDocuments([], new Set(), [], [upcoming(3)], '"><script>x</script>');
    expect(html).not.toContain('<script>');
  });
});

describe('an objection to a coming change', () => {
  it('reaches the mailer once, with the document named and the fixed category', async () => {
    const { mailer, act } = build();
    const path = await act(bindTenant(TENANT_ONE), {
      contact: FAKE_CONTACT,
      message: 'MESSAGE_TEXT',
    });
    expect(path).toBe(OBJECTION_SENT_PATH);
    expect(mailer.sent).toHaveLength(1);
    const [sent] = mailer.sent;
    expect(sent?.subject).toBe(`OBJECTION ${TENANT_ONE} SUBPROCESSORS_V3`);
    expect(sent?.body).toContain('CATEGORY: OBJECTION');
    expect(sent?.body).toContain('DOCUMENT: SUBPROCESSORS VERSION 3');
    expect(sent?.body).toContain('MESSAGE_TEXT');
    expect(sent?.replyTo).toBe(FAKE_CONTACT);
  });

  it('sends nothing when no change is announced for the tenant', async () => {
    const { mailer, act } = build();
    const path = await act(bindTenant(TENANT_TWO), { contact: FAKE_CONTACT, message: 'M' });
    expect(path).toBe('/documents');
    expect(mailer.sent).toHaveLength(0);
  });

  it('sends nothing for an invalid contact, and the form path stays the support form path', async () => {
    const { mailer, act, routes } = build();
    await expect(
      act(bindTenant(TENANT_ONE), { contact: 'not-an-address', message: 'M' })
    ).rejects.toThrow();
    expect(mailer.sent).toHaveLength(0);
    expect(routes.objectPath).toBe('/documents/object');
    expect(SENT_PATH).not.toBe(OBJECTION_SENT_PATH);
  });

  it('writes a hostile message and contact into the body and never as a header', async () => {
    const { mailer, act } = build();
    await act(bindTenant(TENANT_ONE), {
      contact: FAKE_CONTACT,
      message: 'LINE_ONE\r\nBcc: someone@example.com',
    });
    const [sent] = mailer.sent;
    expect(sent?.body).toContain('LINE_ONE\r\nBcc: someone@example.com');
    expect(sent?.subject).not.toMatch(/[\r\n\0]/);
    expect(sent?.replyTo).not.toMatch(/[\r\n\0]/);
    expect(sent?.to).toBe(FAKE_RECIPIENT);
  });

  it('is not served when support is off', () => {
    const routes = createSupportRoutes(undefined, new FakeUpcoming(), () => 5000);
    expect(routes.objectPath).toBeUndefined();
    expect(routes.actions[OBJECT_SEND_PATH]).toBeUndefined();
    expect(routes.pages['/documents/object']).toBeUndefined();
  });
});
