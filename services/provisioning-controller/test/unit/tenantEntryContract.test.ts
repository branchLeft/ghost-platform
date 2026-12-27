import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ENTRY_EXIT,
  ENTRY_VERBS,
  StatusClaims,
  TenantEntryHost,
  type EntryClaim,
  type EntryReply,
  type EntryTransport,
  type EntryVerb,
  type HostEntryPoint,
  type OwnerParameters,
  type StackParameters,
  type StepRequest,
  type TenantEntryInputs,
} from '../../src/index.js';

// The verbs, exit codes and status keys the host program must honour, from the one contract file
// that render-core owns and every other repo vendors. This test holds the controller's own
// constants and parser to that file.
interface EntryContract {
  readonly entryVerbs: readonly string[];
  readonly entryExitCodes: Readonly<Record<string, number>>;
  readonly entryStatusKeys: readonly string[];
}

const contract = JSON.parse(
  readFileSync(
    new URL('../../../../render-core/contract/tenant-entry.json', import.meta.url),
    'utf8'
  )
) as EntryContract;

type StepId = StepRequest['id'];
type Change = Readonly<Record<string, string | null>>;

const SLOT = 'example-slot';
const KEY = 'ssh-ed25519 AAAA-example';
const TEMPLATE = 'EXAMPLE_KEY=\n';
const VALUES = { EXAMPLE_KEY: 'example' };
const PARAMETERS: StackParameters = {
  size: 'standard',
  mail: false,
  environment: { url: 'https://example.invalid' },
};
/** A promotion's released stack: mail on, on the provider's own transport (what `release-mail` restacks with). */
const RELEASED: StackParameters = {
  size: 'standard',
  mail: true,
  environment: { url: 'https://example.invalid', mail__transport: 'SMTP' },
};
const OWNER: OwnerParameters = {
  colour: 'a',
  name: 'Example Owner',
  siteUrl: 'https://example.invalid',
  siteTitle: 'Example site',
};

/** The numbers a status reply carries for a claimed slug; the claim the controller must read. */
const NUMBERS: Readonly<Record<string, string>> = {
  uid: '30004',
  port_a: '40012',
  port_b: '40013',
  port_health: '40014',
};
const CLAIM: EntryClaim = { uid: 30004, portA: 40012, portB: 40013, portHealth: 40014 };

/**
 * A full status reply, one line per key the contract lists. A key in `change` takes that value, or
 * is left out when its value is null. Every other key is yes, or the claim's number.
 */
function statusReply(change: Change = {}): EntryReply {
  const lines: string[] = [];
  for (const key of contract.entryStatusKeys) {
    const value = change[key] === undefined ? (NUMBERS[key] ?? 'yes') : change[key];
    if (value !== null) lines.push(`${key}=${value}`);
  }
  return { code: ENTRY_EXIT.done, stdout: lines.join('\n') + '\n', stderr: '' };
}

/** Answers `status` with the given reply, and records every other verb it is sent. */
class StubHost implements EntryTransport {
  readonly verbs: EntryVerb[] = [];

  constructor(private readonly status: EntryReply) {}

  async send(verb: EntryVerb): Promise<EntryReply> {
    if (verb === 'status') return this.status;
    this.verbs.push(verb);
    return { code: ENTRY_EXIT.done, stdout: 'done\n', stderr: '' };
  }
}

const NOT_SERVED: HostEntryPoint = {
  run: async () => {
    throw new Error('the adapter serves this step; the fallback is not asked');
  },
};

interface Outcome {
  readonly verbs: readonly EntryVerb[];
  readonly claims: readonly EntryClaim[];
  readonly threw: string | null;
}

/** What the adapter does for one step, given a status reply: the verbs it sends and whether it refuses. */
async function outcome(id: StepId, status: EntryReply, promoted = false): Promise<Outcome> {
  const transport = new StubHost(status);
  const claims: EntryClaim[] = [];
  const inputs: TenantEntryInputs = {
    owner: async () => OWNER,
    secrets: async () => ({ template: TEMPLATE, values: VALUES }),
    stack: async (_request, claim) => {
      claims.push(claim);
      return promoted ? RELEASED : PARAMETERS;
    },
    deployKey: async () => KEY,
  };
  const host = new TenantEntryHost({ transport, inputs, fallback: NOT_SERVED });
  let threw: string | null = null;
  try {
    await host.run({
      key: `${SLOT}/${id}`,
      id,
      idempotencyKey: `${SLOT}/${id}@digest`,
      inputs: promoted ? { slot: SLOT, promotion_id: 'promo-example' } : { slot: SLOT },
    });
  } catch (error) {
    threw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  return { verbs: transport.verbs, claims, threw };
}

describe('ENTRY_VERBS and ENTRY_EXIT are the contract', () => {
  it('ENTRY_VERBS, sorted, equals entryVerbs', () => {
    expect([...ENTRY_VERBS].sort()).toEqual(contract.entryVerbs);
  });

  it('ENTRY_EXIT equals entryExitCodes', () => {
    expect(ENTRY_EXIT).toEqual(contract.entryExitCodes);
  });
});

describe('the status reply: every key the contract lists is read, and changes what happens', () => {
  it('a full reply reads the claim the host gave, through the status read and the stack step', async () => {
    expect(await new StatusClaims(new StubHost(statusReply())).claimOf(SLOT)).toEqual(CLAIM);
    expect((await outcome('render-compose-file', statusReply({ stack: 'no' }))).claims).toEqual([
      CLAIM,
    ]);
  });

  // Each key: the step that reads it, the reply before, and the change (a value, or null to leave
  // the key out). The before-reply is the baseline the change is measured against.
  const CASES: readonly (readonly [string, StepId, Change, Change])[] = [
    ['claimed-here', 'render-host-secrets', { 'claimed-here': 'no' }, {}],
    ['volumes', 'render-host-secrets', { volumes: 'no' }, {}],
    ['secrets', 'render-host-secrets', { secrets: 'no' }, {}],
    ['stack', 'render-compose-file', { stack: 'no' }, {}],
    ['enabled', 'create-app-host-slot', { enabled: 'no' }, {}],
    ['slot', 'create-app-host-slot', { slot: 'no' }, {}],
    ['uid', 'render-compose-file', { uid: null }, { stack: 'no' }],
    ['port_a', 'render-compose-file', { port_a: null }, { stack: 'no' }],
    ['port_b', 'render-compose-file', { port_b: null }, { stack: 'no' }],
    ['port_health', 'render-compose-file', { port_health: null }, { stack: 'no' }],
    // A promotion's release reads the unit's state: an older host that prints none is refused before the restack.
    ['unit', 'release-mail', { unit: null }, {}],
  ];

  it('has a case for every key the contract lists, and no other', () => {
    expect(new Set(CASES.map((c) => c[0]))).toEqual(new Set(contract.entryStatusKeys));
  });

  it.each(CASES)(
    '%s: a changed or missing key changes what the %s step does',
    async (_key, id, change, base) => {
      const promoted = id === 'release-mail';
      const before = await outcome(id, statusReply(base), promoted);
      const after = await outcome(id, statusReply({ ...base, ...change }), promoted);
      expect(after).not.toEqual(before);
    }
  );

  it.each(['claimed-here', 'uid', 'port_a', 'port_b', 'port_health'])(
    '%s left out: the status read refuses, so no claim is read',
    async (key) => {
      await expect(
        new StatusClaims(new StubHost(statusReply({ [key]: null }))).claimOf(SLOT)
      ).rejects.toThrow();
    }
  );
});

describe('the status keys the parser looks up match entryStatusKeys, both ways', () => {
  // parseStatus builds its map inside itself, so a reply cannot show which keys it asked for. The
  // call shapes below are the only places the status keys are looked up in the source.
  const source = readFileSync(new URL('../../src/tenantEntryHost.ts', import.meta.url), 'utf8');
  const looked = [
    ...source.matchAll(/(?:yes\(lines, |number\(|lines\.(?:has|get)\()'([^']+)'/g),
  ].map((match) => match[1] ?? '');

  it('every key the parser or claimOf looks up is in entryStatusKeys, and every listed key is looked up', () => {
    expect([...new Set(looked)].sort()).toEqual([...contract.entryStatusKeys].sort());
  });
});
