import { describe, expect, it } from 'vitest';
import {
  ENTRY_EXIT,
  PermanentStepError,
  TenantEntryHost,
  type EntryReply,
  type EntryTransport,
  type EntryVerb,
  type OwnerParameters,
  type StackParameters,
  type StepRequest,
  type TenantEntryInputs,
  type HostEntryPoint,
} from '../../src/index.js';
import { stackFromRow, type StackFacts } from '../../src/stackFromRow.js';
import type { RegisterEntry } from '../../src/ports.js';

// A move's site: a row with a promotion id and mail on, as the register holds it.
const moveRow: RegisterEntry = {
  tenantId: 'demo-tenant',
  mediaFolder: 'demo-tenant',
  stateFolder: 'STATE_FOLDER_PLACEHOLDER',
  mediaBucket: 'branchleft-media-demo-tenant',
  appHostSlot: 'demo-tenant',
  hostnames: [],
  mail: true,
  backups: false,
  mediaMode: 's3',
  imageDigest: 'sha256:8c9f2dc488c03454609e6573674f10f27ca162a440ff3f5910eaab48bafd9f3d',
  promotionId: 'promotion-1',
};

const facts: StackFacts = {
  size: 'standard',
  siteUrl: 'https://demo-tenant.sites.publicpress.co.uk',
  databaseHost: '10.20.1.200',
  databasePort: 3306,
  databaseName: 'ghost_demo_tenant',
  databaseUser: 'ghost_demo_tenant',
  s3Region: 'hel1',
  s3Endpoint: 'https://hel1.your-objectstorage.com',
  mailFrom: 'hello@demo-tenant.branchleft.co.uk',
};

/** The stack a move's first deploy sends: held, built by the same rules the controller uses. */
function heldStack(): StackParameters {
  const built = stackFromRow(moveRow, facts);
  if (!built.ok) throw new Error('the move row must build');
  return built.entry;
}

const unused = (): never => {
  throw new Error('not expected in this test');
};

/** A host that has the stack in place; it records every verb and payload the adapter sends. */
function hostWith(stack: boolean, parameters: () => StackParameters = heldStack) {
  const sent: { verb: EntryVerb; payload?: Readonly<Record<string, unknown>> }[] = [];
  const transport: EntryTransport = {
    async send(verb, _slug, payload): Promise<EntryReply> {
      sent.push({ verb, ...(payload !== undefined && { payload }) });
      if (verb === 'status') {
        const stdout = [
          'claimed-here=yes',
          'uid=10001',
          'port_a=20001',
          'port_b=20002',
          'port_health=20003',
          'volumes=yes',
          'secrets=yes',
          `stack=${stack ? 'yes' : 'no'}`,
          'enabled=yes',
          'slot=yes',
        ].join('\n');
        return { code: ENTRY_EXIT.done, stdout, stderr: '' };
      }
      return { code: ENTRY_EXIT.done, stdout: '', stderr: '' };
    },
  };
  const inputs: TenantEntryInputs = {
    owner: (): Promise<OwnerParameters> => unused(),
    secrets: unused,
    stack: async () => parameters(),
    deployKey: unused,
  };
  const fallback: HostEntryPoint = { run: unused };
  const host = new TenantEntryHost({ transport, inputs, fallback });
  return { host, sent };
}

const releaseRequest = (): StepRequest => ({
  key: 'tenant/release-mail',
  id: 'release-mail',
  idempotencyKey: 'tenant/release-mail/1',
  inputs: { slot: 'demo-tenant' },
});

describe('release-mail: a move releases its held mail by restack', () => {
  it('sends restack with the held stack, its transport set to SMTP, and nothing else changed', async () => {
    const { host, sent } = hostWith(true);
    await host.run(releaseRequest());
    const restack = sent.find((s) => s.verb === 'restack');
    expect(restack).toBeDefined();
    const installed = heldStack();
    const payload = restack?.payload as {
      size: string;
      mail: boolean;
      environment: Record<string, unknown>;
    };
    expect(payload.size).toBe(installed.size);
    expect(payload.mail).toBe(true);
    expect(payload.environment['mail__transport']).toBe('SMTP');
    // The host freezes every setting but the transport: each must equal what the stack installed.
    for (const [name, value] of Object.entries(installed.environment)) {
      if (name === 'mail__transport') continue;
      expect(payload.environment[name]).toEqual(value);
    }
    expect(Object.keys(payload.environment).sort()).toEqual(
      Object.keys(installed.environment).sort()
    );
    // The held transport really is stub, so the release is a change the host will allow.
    expect(installed.environment['mail__transport']).toBe('stub');
  });

  it('sends nothing for a site with no mail', async () => {
    const { host, sent } = hostWith(true, () => ({ ...heldStack(), mail: false }));
    await host.run(releaseRequest());
    expect(sent.some((s) => s.verb === 'restack')).toBe(false);
  });

  it('refuses when the stack is not in place on the host, and sends no restack', async () => {
    const { host, sent } = hostWith(false);
    await expect(host.run(releaseRequest())).rejects.toBeInstanceOf(PermanentStepError);
    expect(sent.some((s) => s.verb === 'restack')).toBe(false);
  });
});
