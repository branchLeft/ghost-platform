import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanupSabotageTmp, importSabotaged } from './helpers/sourceSabotage.js';
import type { DigestPinnedRef, Port, Slug, TenantUid } from '../src/brand.js';
import {
  MAX_TENANT_SLUG_LENGTH,
  RESERVED_STACK_NAMES,
  validateSlugAvailability,
} from '../src/naming.js';
import {
  MAIL_SPOOL_DRAIN_NETWORK,
  TENANT_MAIL_SPOOL_STACK,
  assertSpoolPosture,
  mailSpoolCustomerSubnet,
  mailSpoolDocument,
  renderMailSpoolStack,
  type MailSpoolStackArgs,
} from '../src/spool.js';
import * as Spool from '../src/spool.js';
import type { YamlValue } from '../src/yaml.js';

const here = dirname(fileURLToPath(import.meta.url));
const DEMO_GOLDEN = join(here, 'golden', 'mail-spool-compose.demo1.yml');
const CUSTOMER_GOLDEN = join(here, 'golden', 'mail-spool-compose.appt1.yml');

afterAll(() => {
  cleanupSabotageTmp();
});

const DRAIN_PORT = 8095 as Port;
const ALL_UIDS = Array.from({ length: 64 }, (_, i) => (30000 + i) as TenantUid);

type Doc = Record<string, YamlValue>;
type Rec = Record<string, YamlValue>;

/** The image the demo golden pins: the customers' file takes the same one. */
function goldenImage(): DigestPinnedRef {
  const match = /^ {4}image: '([^']+)'$/m.exec(readFileSync(DEMO_GOLDEN, 'utf-8'));
  if (!match) throw new Error('the demo golden has no image line');
  return match[1] as DigestPinnedRef;
}

function customerArgs(overrides: Partial<MailSpoolStackArgs> = {}): MailSpoolStackArgs {
  return {
    image: goldenImage(),
    uids: ALL_UIDS,
    drainPort: DRAIN_PORT,
    form: 'customer',
    ...overrides,
  };
}

function customerDocument(): Doc {
  return structuredClone(mailSpoolDocument(customerArgs())) as Doc;
}

function networkOf(document: Doc, uid: number): Rec {
  return (document.networks as Rec)[`branchleft-mail-${uid}`] as Rec;
}

function spoolEnvironment(document: Doc): Rec {
  return ((document.services as Rec)['mail-spool'] as Rec).environment as Rec;
}

describe("the customers' host spool file", () => {
  it('is rendered byte for byte as the committed appt1 golden', () => {
    expect(renderMailSpoolStack(customerArgs())).toBe(readFileSync(CUSTOMER_GOLDEN, 'utf-8'));
  });

  it('is named mail-spool-for-all-tenant-sites in its project, directory and env file, and keeps the service name', () => {
    const text = renderMailSpoolStack(customerArgs());
    expect(TENANT_MAIL_SPOOL_STACK).toBe('mail-spool-for-all-tenant-sites');
    expect(text).toContain("\nname: 'mail-spool-for-all-tenant-sites'\n");
    expect(text).toContain('# /opt/branchleft/mail-spool-for-all-tenant-sites.\n');
    expect(text).toContain('/etc/branchleft/mail-spool-for-all-tenant-sites.env');
    expect(text).not.toContain('/etc/branchleft/mail-spool.env');
    expect(text).not.toContain('/opt/branchleft/mail-spool.');
    expect(text).not.toContain("\nname: 'mail-spool'\n");
    const document = customerDocument();
    expect(document.name).toBe('mail-spool-for-all-tenant-sites');
    expect(Object.keys(document.services as Rec)).toEqual(['mail-spool']);
    const service = (document.services as Rec)['mail-spool'] as Rec;
    expect(service.volumes).toEqual(['branchleft-mail-spool-data:/data']);
  });

  it('needs no reservation: it is longer than a tenant slug may be, and no register lists it', () => {
    expect(TENANT_MAIL_SPOOL_STACK.length).toBeGreaterThan(MAX_TENANT_SLUG_LENGTH);
    expect(() => validateSlugAvailability(TENANT_MAIL_SPOOL_STACK as Slug)).toThrow(
      new RegExp(`must be at most ${MAX_TENANT_SLUG_LENGTH}`)
    );
    expect(RESERVED_STACK_NAMES).not.toContain(TENANT_MAIL_SPOOL_STACK);
  });

  it('still names the demo file mail-spool, in its project, directory and env file', () => {
    const demo = readFileSync(DEMO_GOLDEN, 'utf-8');
    expect(demo).toContain("\nname: 'mail-spool'\n");
    expect(demo).toContain('# /opt/branchleft/mail-spool.\n');
    expect(demo).toContain('/etc/branchleft/mail-spool.env');
    expect(demo).not.toContain('mail-spool-for-all-tenant-sites');
  });

  it('gives each slot number its own fixed /29, counting up from 10.231.204.0', () => {
    expect(mailSpoolCustomerSubnet(30000)).toBe('10.231.204.0/29');
    expect(mailSpoolCustomerSubnet(30001)).toBe('10.231.204.8/29');
    expect(mailSpoolCustomerSubnet(30031)).toBe('10.231.204.248/29');
    expect(mailSpoolCustomerSubnet(30032)).toBe('10.231.205.0/29');
    expect(mailSpoolCustomerSubnet(30063)).toBe('10.231.205.248/29');
  });

  it('declares every slot network internal, with exactly its own range', () => {
    const document = customerDocument();
    for (const uid of ALL_UIDS) {
      const network = networkOf(document, uid);
      expect(network.internal).toBe(true);
      expect(network.ipam).toEqual({ config: [{ subnet: mailSpoolCustomerSubnet(uid) }] });
    }
  });

  it('carries the drain token as a hash and never as the token itself', () => {
    const environment = spoolEnvironment(customerDocument());
    expect(environment.SHIM_DRAIN_TOKEN_SHA256).toMatch(/^\$\{SHIM_DRAIN_TOKEN_SHA256:\?/);
    expect(environment.SHIM_DRAIN_TOKEN).toBeUndefined();
  });

  it('refuses a slot number outside 30000 to 30063, in this form', () => {
    expect(() => mailSpoolCustomerSubnet(29999)).toThrow(/from 30000 to 30063/);
    expect(() => mailSpoolCustomerSubnet(30064)).toThrow(/from 30000 to 30063/);
    expect(() =>
      renderMailSpoolStack(customerArgs({ uids: [...ALL_UIDS.slice(0, 63), 30064 as TenantUid] }))
    ).toThrow(/from 30000 to 30063/);
  });

  it('refuses a list that gives a slot number twice, or leaves one out', () => {
    expect(() =>
      renderMailSpoolStack(customerArgs({ uids: [...ALL_UIDS.slice(0, 63), 30000 as TenantUid] }))
    ).toThrow(/must not be listed twice/);
    expect(() => renderMailSpoolStack(customerArgs({ uids: ALL_UIDS.slice(0, 63) }))).toThrow(
      /got 63/
    );
  });

  it('refuses an unknown form', () => {
    expect(() => renderMailSpoolStack(customerArgs({ form: 'appt' as unknown as 'demo' }))).toThrow(
      /"demo" or "customer"/
    );
  });
});

describe("the posture check on the customers' form", () => {
  function refuse(document: Doc, pattern: RegExp): void {
    expect(() => assertSpoolPosture(document, DRAIN_PORT, undefined, 'customer')).toThrow(pattern);
  }

  it('accepts the rendered document', () => {
    expect(() =>
      assertSpoolPosture(customerDocument(), DRAIN_PORT, undefined, 'customer')
    ).not.toThrow();
  });

  it('refuses a slot network with no range', () => {
    const document = customerDocument();
    delete networkOf(document, 30005).ipam;
    refuse(document, /branchleft-mail-30005": has no fixed range/);
  });

  it('refuses a range that is not the one its slot number gives', () => {
    const document = customerDocument();
    networkOf(document, 30005).ipam = { config: [{ subnet: '10.231.204.16/29' }] };
    refuse(
      document,
      /has range 10\.231\.204\.16\/29, but its slot number gives 10\.231\.204\.40\/29/
    );
  });

  it('refuses two ranges that share an address', () => {
    const document = customerDocument();
    networkOf(document, 30001).ipam = { config: [{ subnet: '10.231.204.0/29' }] };
    refuse(document, /range 10\.231\.204\.0\/29 overlaps/);
  });

  it('refuses a range outside 10.231.204.0/23', () => {
    const document = customerDocument();
    networkOf(document, 30005).ipam = { config: [{ subnet: '10.231.210.40/29' }] };
    refuse(document, /lies outside 10\.231\.204\.0\/23/);
  });

  it('refuses a slot network that is not internal', () => {
    const document = customerDocument();
    delete networkOf(document, 30002).internal;
    refuse(document, /which is not `internal: true`/);
  });

  it('refuses a slot number with no network declared', () => {
    const document = customerDocument();
    delete (document.networks as Rec)['branchleft-mail-30010'];
    refuse(document, /no network is declared for slot number 30010/);
  });

  it('refuses the drain token in both forms', () => {
    const document = customerDocument();
    spoolEnvironment(document).SHIM_DRAIN_TOKEN = '${SHIM_DRAIN_TOKEN:?set SHIM_DRAIN_TOKEN}';
    refuse(document, /must not carry SHIM_DRAIN_TOKEN:/);
  });

  it('refuses a file with no drain token in either form', () => {
    const document = customerDocument();
    delete spoolEnvironment(document).SHIM_DRAIN_TOKEN_SHA256;
    refuse(document, /must carry SHIM_DRAIN_TOKEN_SHA256 as/);
  });

  it('takes the hash on the demo host too, and refuses the plain token there', () => {
    const document = structuredClone(
      mailSpoolDocument({ image: goldenImage(), uids: ALL_UIDS.slice(0, 7), drainPort: DRAIN_PORT })
    ) as Doc;
    const environment = spoolEnvironment(document);
    expect(environment.SHIM_DRAIN_TOKEN_SHA256).toMatch(/^\$\{SHIM_DRAIN_TOKEN_SHA256:\?/);
    expect(() => assertSpoolPosture(document, DRAIN_PORT)).not.toThrow();
    environment.SHIM_DRAIN_TOKEN = '${SHIM_DRAIN_TOKEN:?set SHIM_DRAIN_TOKEN}';
    expect(() => assertSpoolPosture(document, DRAIN_PORT)).toThrow(
      /must not carry SHIM_DRAIN_TOKEN:/
    );
  });

  it('keeps the drain network as it was', () => {
    const document = customerDocument();
    expect((document.networks as Rec)[MAIL_SPOOL_DRAIN_NETWORK]).toBeDefined();
  });
});

type SpoolModule = typeof Spool;

/** The same source, with one exact text swapped; a miss fails the test, so a
 * sabotage that matches nothing can never pass as green. */
function replaceOrFail(source: string, target: string, replacement: string): string {
  if (!source.includes(target)) {
    throw new Error(`sabotage target not found in spool.ts: ${target}`);
  }
  return source.replace(target, replacement);
}

function sabotaged(mutate: (source: string) => string): Promise<SpoolModule> {
  return importSabotaged<SpoolModule>('spool.ts', mutate);
}

/** The three slot numbers the range is held to, checked against the given module. */
function heldNumbers(spool: SpoolModule): void {
  expect(spool.mailSpoolCustomerSubnet(30000)).toBe('10.231.204.0/29');
  expect(spool.mailSpoolCustomerSubnet(30001)).toBe('10.231.204.8/29');
  expect(spool.mailSpoolCustomerSubnet(30063)).toBe('10.231.205.248/29');
}

describe("source-mutation sabotage of the customers' form", () => {
  it('RED: a range that moves one step fails the held slot numbers; GREEN: the real one holds them', async () => {
    const broken = await sabotaged((s) =>
      replaceOrFail(s, '+ 8 * offset)}/29', '+ 8 * (offset + 1))}/29')
    );
    expect(() => heldNumbers(broken)).toThrow(/10\.231\.204\.0\/29/);
    expect(() => heldNumbers(Spool)).not.toThrow();
  });

  it('RED: a customer network that is not internal is refused at render time; GREEN: the real one is not', async () => {
    const broken = await sabotaged((s) =>
      replaceOrFail(
        s,
        '        internal: true,\n        ipam: { config: [{ subnet: mailSpoolCustomerSubnet(uid) }] },',
        '        ipam: { config: [{ subnet: mailSpoolCustomerSubnet(uid) }] },'
      )
    );
    expect(() => broken.renderMailSpoolStack(customerArgs())).toThrow(/not `internal: true`/);
    expect(() => Spool.renderMailSpoolStack(customerArgs())).not.toThrow();
  });

  it('RED: a renderer that writes both drain-token forms is refused at render time; GREEN: the real one is not', async () => {
    const broken = await sabotaged((s) =>
      replaceOrFail(
        s,
        '[tokenKey]: `\\${${tokenKey}:?set ${tokenKey} in ${secretsPathOf(form)}}`,',
        "[tokenKey]: `\\${${tokenKey}:?set ${tokenKey} in ${secretsPathOf(form)}}`,\n          SHIM_DRAIN_TOKEN: 'sabotaged',"
      )
    );
    expect(() => broken.renderMailSpoolStack(customerArgs())).toThrow(
      /must not carry SHIM_DRAIN_TOKEN:/
    );
    expect(() => Spool.renderMailSpoolStack(customerArgs())).not.toThrow();
  });

  it('RED: a number outside 30000 to 30063 is refused at render time; GREEN: the real one is not', async () => {
    const broken = await sabotaged((s) =>
      replaceOrFail(
        s,
        'uid > MAIL_SPOOL_CUSTOMER_LAST_UID',
        'uid > MAIL_SPOOL_CUSTOMER_LAST_UID + 1'
      )
    );
    const withOutside = customerArgs({ uids: [...ALL_UIDS.slice(0, 63), 30064 as TenantUid] });
    expect(() => broken.renderMailSpoolStack(withOutside)).toThrow(/is not a slot network/);
    expect(() => Spool.renderMailSpoolStack(withOutside)).toThrow(/from 30000 to 30063/);
  });
});
