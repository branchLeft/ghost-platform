import { describe, expect, it } from 'vitest';
import {
  ApprovalRequiredError,
  ApprovalScopeError,
  RegisterEntryInvalidError,
  RegisterEntryMissingError,
  STEP_IDS,
  digestOf,
  planOnboarding,
  type ApprovalScope,
  type PlanPorts,
  type RecordedApproval,
  type RegisterEntry,
} from '../../src/index.js';

const ENTRY: RegisterEntry = {
  tenantId: 'TENANT_ID_PLACEHOLDER',
  mediaFolder: 'MEDIA_FOLDER_PLACEHOLDER',
  stateFolder: 'STATE_FOLDER_PLACEHOLDER',
  mediaBucket: 'BUCKET_PLACEHOLDER',
  appHostSlot: 'SLOT_PLACEHOLDER',
  legacyPlacement: { port: 20001, uid: 20001 },
  hostnames: ['host-one.example.invalid', 'host-two.example.invalid'],
};

const APPROVAL: RecordedApproval = {
  approvalId: 'APPROVAL_ID_PLACEHOLDER',
  tenantId: ENTRY.tenantId,
  approvedAt: '2026-01-01T00:00:00Z',
  scopes: ['setup', 'web-address', 'first-deploy'],
};

function doubles(opts: {
  approval?: RecordedApproval | undefined;
  entry?: RegisterEntry | undefined;
}): PlanPorts & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    approvals: { find: async () => opts.approval },
    register: {
      read: async (tenantId) => {
        reads.push(tenantId);
        return opts.entry;
      },
    },
  };
}

describe('planOnboarding', () => {
  it('is refused with no recorded approval, and reads nothing else', async () => {
    const ports = doubles({ approval: undefined, entry: ENTRY });
    await expect(planOnboarding('APPROVAL_ID_PLACEHOLDER', ports)).rejects.toBeInstanceOf(
      ApprovalRequiredError
    );
    expect(ports.reads).toEqual([]);
  });

  it('is refused when the ledger answers with a different approval than the one asked for', async () => {
    const ports = doubles({
      approval: { ...APPROVAL, approvalId: 'OTHER_APPROVAL_PLACEHOLDER' },
      entry: ENTRY,
    });
    await expect(planOnboarding('APPROVAL_ID_PLACEHOLDER', ports)).rejects.toBeInstanceOf(
      ApprovalRequiredError
    );
    expect(ports.reads).toEqual([]);
  });

  it('is refused when the approval leaves out any part of the one approval', async () => {
    const scopes: ApprovalScope[] = ['setup'];
    const ports = doubles({ approval: { ...APPROVAL, scopes }, entry: ENTRY });
    const err = await planOnboarding(APPROVAL.approvalId, ports).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApprovalScopeError);
    expect((err as ApprovalScopeError).missing).toEqual(['web-address', 'first-deploy']);
    expect(ports.reads).toEqual([]);
  });

  it('builds the whole plan from the approval and the register and nothing else', async () => {
    const ports = doubles({ approval: APPROVAL, entry: ENTRY });
    const plan = await planOnboarding(APPROVAL.approvalId, ports);

    expect(ports.reads).toEqual([ENTRY.tenantId]);
    expect(plan.approvalId).toBe(APPROVAL.approvalId);
    expect(plan.tenantId).toBe(ENTRY.tenantId);
    expect(plan.steps.map((s) => s.id)).toEqual([...STEP_IDS]);
    expect(plan.steps.map((s) => s.order)).toEqual(STEP_IDS.map((_, i) => i + 1));

    const deploy = plan.steps.find((s) => s.id === 'first-deploy');
    expect(deploy?.inputs).toEqual({ slot: 'SLOT_PLACEHOLDER' });
    const media = plan.steps.find((s) => s.id === 'mint-media-credential');
    // The slot is sent with the request for the app host's status question; it is not digested.
    expect(media?.inputs).toEqual({
      bucket: 'BUCKET_PLACEHOLDER',
      prefix: 'MEDIA_FOLDER_PLACEHOLDER',
      slot: 'SLOT_PLACEHOLDER',
    });
    const by = (id: string): (typeof plan.steps)[number] | undefined =>
      plan.steps.find((s) => s.id === id);
    expect(by('render-host-secrets')?.dependsOn).toEqual([
      'create-database',
      'mint-media-credential',
    ]);
    expect(by('first-deploy')?.dependsOn).toEqual(['create-app-host-slot', 'publish-mail-dns']);
    const edge = plan.steps.find((s) => s.id === 'publish-hostnames');
    expect(edge?.inputs['hostnames']).toEqual(ENTRY.hostnames);
  });

  it('keys each step uniquely and stably so a later run can record per-step state', async () => {
    const ports = doubles({ approval: APPROVAL, entry: ENTRY });
    const a = await planOnboarding(APPROVAL.approvalId, ports);
    const b = await planOnboarding(APPROVAL.approvalId, ports);
    expect(new Set(a.steps.map((s) => s.key)).size).toBe(a.steps.length);
    expect(a).toEqual(b);
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
    expect(a.steps[0]?.key).toBe('TENANT_ID_PLACEHOLDER/confirm-register-assignment');
  });

  it('orders every step after the steps it depends on', async () => {
    const plan = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: ENTRY })
    );
    const position = new Map(plan.steps.map((s) => [s.id, s.order]));
    for (const step of plan.steps) {
      for (const dep of step.dependsOn) {
        expect(position.get(dep)).toBeLessThan(step.order);
      }
    }
  });

  it('carries only names of secrets, never a value', async () => {
    const plan = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: ENTRY })
    );
    for (const step of plan.steps) {
      expect(Object.keys(step.inputs).some((k) => /password|token|key$/i.test(k))).toBe(false);
    }
  });

  it('changes a step digest when the register changes', async () => {
    const first = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: ENTRY })
    );
    const moved = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: { ...ENTRY, appHostSlot: 'OTHER_SLOT_PLACEHOLDER' } })
    );
    const pick = (p: typeof first) => p.steps.find((s) => s.id === 'first-deploy')?.inputDigest;
    expect(pick(first)).not.toBe(pick(moved));
    expect(digestOf({ b: 1, a: 2 })).toBe(digestOf({ a: 2, b: 1 }));
  });

  it('refuses a tenant with no register entry, or one that answers for another tenant', async () => {
    await expect(
      planOnboarding(APPROVAL.approvalId, doubles({ approval: APPROVAL, entry: undefined }))
    ).rejects.toBeInstanceOf(RegisterEntryMissingError);
    await expect(
      planOnboarding(
        APPROVAL.approvalId,
        doubles({ approval: APPROVAL, entry: { ...ENTRY, tenantId: 'OTHER_ID_PLACEHOLDER' } })
      )
    ).rejects.toBeInstanceOf(RegisterEntryMissingError);
  });

  it('names every unusable register field rather than guessing', async () => {
    const entry: RegisterEntry = {
      ...ENTRY,
      mediaFolder: '',
      stateFolder: '',
      mediaBucket: 'has space',
      appHostSlot: '',
      hostnames: ['NOT A HOST'],
    };
    const err = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry })
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegisterEntryInvalidError);
    expect((err as RegisterEntryInvalidError).fields).toEqual([
      'mediaFolder',
      'stateFolder',
      'mediaBucket',
      'appHostSlot',
      'hostnames',
    ]);
  });

  it.each([['Has-Capitals'], ['1-leading-digit'], ['trailing-'], ['x'.repeat(27)], ['']])(
    'refuses a slug that is %j, and accepts one that is a tenant name',
    async (slug) => {
      const err = await planOnboarding(
        APPROVAL.approvalId,
        doubles({ approval: APPROVAL, entry: { ...ENTRY, slug } })
      ).catch((e: unknown) => e);
      expect((err as RegisterEntryInvalidError).fields).toEqual(['slug']);
    }
  );

  it('accepts a slug that is a tenant name', async () => {
    const plan = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: { ...ENTRY, slug: 'demo-tenant' } })
    );
    expect(plan.tenantId).toBe(ENTRY.tenantId);
  });

  it.each([
    ['the tenant id', { stateFolder: 'tenant_id_placeholder' }],
    ['the media folder', { stateFolder: 'MEDIA_FOLDER_PLACEHOLDER' }],
    ['a value containing the slot', { stateFolder: 'x-slot_placeholder-y' }],
    ['a value with a slash', { stateFolder: 'STATE/OTHER' }],
  ])('refuses a state folder that is %s', async (_name, change) => {
    const err = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: { ...ENTRY, ...change } })
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegisterEntryInvalidError);
    expect((err as RegisterEntryInvalidError).fields).toEqual(['stateFolder']);
  });

  it('accepts an empty hostname list: a private slot, with its public-name steps not applicable', async () => {
    const plan = await planOnboarding(
      APPROVAL.approvalId,
      doubles({ approval: APPROVAL, entry: { ...ENTRY, hostnames: [] } })
    );
    expect(plan.steps.find((s) => s.id === 'publish-hostnames')?.notApplicable).toBe(
      'no-hostnames'
    );
  });
});
