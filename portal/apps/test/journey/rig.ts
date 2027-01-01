import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CALLBACK_PATH,
  ROLE_OWNER,
  ROLE_PROSPECT,
  ROLE_TENANT_ADMIN,
} from 'ghost-platform-identity/dist/index.js';
import { DocumentsReaderDb } from 'ghost-platform-portal-data/documents-reader';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  FIXTURE_DATABASE,
  ORG_A,
  ORG_B,
  signUpFromTrial,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from '../../../data/test/helpers.js';
import type { PortalDb } from '../../../data/src/db.js';
import { createMock } from '../../../../services/provisioning-controller/mock/server.js';
import { documentsGateOver } from '../../src/provisioning/documentsGate.js';
import { CLIENT_CONSOLE, CLIENT_PORTAL, CLIENT_PROSPECT, PROJECT_ID } from '../idp.js';
import { startTestIdp, type TestIdp } from '../idpServer.js';
import { generateTestCertificate } from '../selfSignedCert.js';
import { startSmtpHarness, type SmtpHarness } from '../supportSmtpServer.js';
import { freePort, startApp, waitUntilServing, type AppSpec, type Running } from './processes.js';
import { MUTANT_DIR } from '../sourceSabotage.js';
import type { Target } from './target.js';

export const OWNER_ORG_ID = 'org-owner-journey';
/** The organisation of the customer who signed up from a trial. */
/** The customer's one login: the same person signs up and signs in to the portal. */
const CUSTOMER_SUBJECT = 'journey-customer-admin';
/** The organisation prospects sign up into; the front door admits only it. */
export const PROSPECT_ORG_ID = 'org-prospects-journey';
/** Throwaway addresses on a reserved name, read by nothing outside this run. */
export const PROSPECT_ADDRESS = 'journey-prospect@example.test';
export const PROSPECT_UNVERIFIED_ADDRESS = 'journey-unverified@example.test';

/** The Ghost version the seeded health readings report; a screen that shows it proves it read the reading. */
export const JOURNEY_GHOST_VERSION = '6.55.0';

/** Where an image sees the rig's files. */
const IMAGE_MOUNT = '/rig';
const LOOPBACK = '127.0.0.1';
const SMTP_ACCOUNT = 'journey-support@example.test';
const SMTP_RECIPIENT = 'journey-inbox@example.test';
/**
 * The data layer's fixture logins share one throwaway password
 * (portal/data/test/helpers.ts); the logins' names are read from its pools.
 */
const FIXTURE_LOGIN_PASSWORD = 'test-only-not-a-secret';

export interface Rig {
  readonly portalOrigin: string;
  readonly consoleOrigin: string;
  /** The front door, served on its own origin under its own database login (the prospect role). */
  readonly frontdoorOrigin: string;
  readonly idp: TestIdp;
  /** The demo tenant the journey signs in as: a DEMO row in the fixture register. */
  readonly demoTenantId: string;
  /** The customer the Essentials journey signs in as: signed up from a trial by the product's own writers. */
  readonly customerTenantId: string;
  /** The trial that customer came from, as the database linked it at the sign-up. */
  readonly customerDemoId: string;
  /** Asks the provisioning API for Essentials as the demo slot, which its own page no longer offers. */
  requestAsDemoSlot(): Promise<void>;
  /** The promotion requests the provisioning API holds as approved. */
  approvedAtApi(): number;
  /** The real tenant the journey signs in as: a REAL row in the fixture register. */
  readonly realTenantId: string;
  /** The data layer's owner entry point on the fixture database, for seeding what a walk needs to find. */
  readonly ownerDb: OwnerDb;
  /** The fixture database's own connection, for seeding what the owner entry point cannot write. */
  readonly adminDb: PortalDb;
  /** The mail the tenant portal sent: a real SMTP server standing in for the mail host. */
  readonly mail: SmtpHarness;
  /** What each process said so far, for a failure message. */
  logs(): string;
  close(): Promise<void>;
}

type Started = Running & { exited(): boolean };

function databaseUrl(login: string | undefined, adminUrl: string): string {
  if (login === undefined) throw new Error('the fixture pool names no login');
  const admin = new URL(adminUrl);
  const url = new URL(`postgres://${LOOPBACK}/${FIXTURE_DATABASE}`);
  url.hostname = admin.hostname;
  url.port = admin.port;
  url.username = login;
  url.password = FIXTURE_LOGIN_PASSWORD;
  return url.toString();
}

const describeLogs = (processes: readonly Started[]): string =>
  processes.map((p) => `--- ${p.name}\n${p.output()}`).join('\n');

/** The one day before today: a document published to be in force. */
const YESTERDAY_MS = 24 * 60 * 60 * 1000;

/** The public origins a live walk drives: the tenant portal, the owner console and the sign-in they use. */
export interface LiveOrigins {
  readonly portalOrigin: string;
  readonly consoleOrigin: string;
  readonly idpOrigin: string;
}

/**
 * The live rig: the same walk against the public names. It starts no
 * container: no Postgres, no identity provider, no mail double, no application
 * process. The screens sign in through the public identity provider.
 */
export interface LiveRig extends LiveOrigins {
  readonly mode: 'live';
  close(): Promise<void>;
}

/**
 * One line of the front door's built code, changed for a control case. `from`
 * must occur exactly once in the file; `to` replaces it.
 */
export interface FrontDoorSabotage {
  /** A file under `dist/frontdoor`, as the build names it, for example `provisionRoute.js`. */
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

export interface ContainerRigOptions {
  readonly allowPlaceholderCopy?: boolean;
  readonly publishedDocuments?: boolean;
  /** Runs the front door from a copy of the built checkout with this change. A checkout target only. */
  readonly frontdoorSabotage?: FrontDoorSabotage;
}

/** portal/apps, the folder whose `dist/` a checkout target runs. */
const APPS_DIR = fileURLToPath(new URL('../../', import.meta.url));

/**
 * A copy of the built checkout, one front-door file changed, in a folder under
 * portal/apps so the copy's bare imports still resolve to its node_modules.
 */
function sabotagedDist(sabotage: FrontDoorSabotage): { root: string; remove: () => void } {
  const root = join(MUTANT_DIR, `journey-${randomBytes(6).toString('hex')}`);
  cpSync(join(APPS_DIR, 'dist'), join(root, 'dist'), { recursive: true });
  // The copy reads the stylesheet and fonts from beside its `dist`, as the built checkout does.
  cpSync(join(APPS_DIR, 'static'), join(root, 'static'), { recursive: true });
  const path = join(root, 'dist', 'frontdoor', sabotage.file);
  const source = readFileSync(path, 'utf8');
  if (source.split(sabotage.from).length !== 2) {
    throw new Error(`sabotage: ${sabotage.from} does not occur exactly once in ${sabotage.file}`);
  }
  writeFileSync(path, source.replace(sabotage.from, sabotage.to));
  return { root, remove: () => rmSync(root, { recursive: true, force: true }) };
}

export interface LiveRigOptions {
  readonly mode: 'live';
  readonly origins: LiveOrigins;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * One public origin, as a live walk is given it. https always; plain http only
 * for a loopback address a local stub serves. Nothing here names a host.
 */
export function originFrom(name: string, raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') throw new Error(`${name} is not set`);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  const secure =
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!secure) throw new Error(`${name} must be an https origin`);
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error(`${name} is an origin: no path, query or fragment`);
  }
  return url.origin;
}

/** The live origins named by JOURNEY_LIVE_PORTAL_ORIGIN, JOURNEY_LIVE_CONSOLE_ORIGIN and JOURNEY_LIVE_IDP_ORIGIN. */
export function liveOriginsFromEnv(env: Readonly<Record<string, string | undefined>>): LiveOrigins {
  return {
    portalOrigin: originFrom('JOURNEY_LIVE_PORTAL_ORIGIN', env['JOURNEY_LIVE_PORTAL_ORIGIN']),
    consoleOrigin: originFrom('JOURNEY_LIVE_CONSOLE_ORIGIN', env['JOURNEY_LIVE_CONSOLE_ORIGIN']),
    idpOrigin: originFrom('JOURNEY_LIVE_IDP_ORIGIN', env['JOURNEY_LIVE_IDP_ORIGIN']),
  };
}

/**
 * The journey's rig. The tenant portal and the owner console run as their own
 * processes (from the built checkout, or from the image), each configured only
 * by the variables and files it reads in production, against: the data layer's
 * fixture database (migrated by the provisioning command, a DEMO tenant in the
 * register), the HTTP test identity provider, the provisioning API mock served
 * on a loopback port by the rig itself, and an SMTP server standing in for the
 * mail host. Needs `PORTAL_TEST_DATABASE_URL`, like the data-layer tests.
 *
 * The mock's approval waits on the same documents gate the provisioning service
 * loads in production, over the fixture database. With no document published
 * there is nothing for a tenant to accept; `publishedDocuments` publishes the
 * terms and the usage document, both in force, so the customer has two to
 * accept before the owner's Approve goes through.
 */
export function startRig(target: Target, options?: ContainerRigOptions): Promise<Rig>;
export function startRig(target: Target, options: LiveRigOptions): Promise<LiveRig>;
export function startRig(
  target: Target,
  options: ContainerRigOptions | LiveRigOptions = {}
): Promise<Rig | LiveRig> {
  if ('mode' in options) return startLiveRig(options.origins);
  return startContainerRig(target, options);
}

/** The live rig: returns the public origins and starts nothing. */
async function startLiveRig(origins: LiveOrigins): Promise<LiveRig> {
  return {
    mode: 'live',
    portalOrigin: originFrom('portalOrigin', origins.portalOrigin),
    consoleOrigin: originFrom('consoleOrigin', origins.consoleOrigin),
    idpOrigin: originFrom('idpOrigin', origins.idpOrigin),
    close: () => Promise.resolve(),
  };
}

async function startContainerRig(target: Target, options: ContainerRigOptions): Promise<Rig> {
  const adminUrl = process.env['PORTAL_TEST_DATABASE_URL'];
  if (adminUrl === undefined) throw new Error('PORTAL_TEST_DATABASE_URL is not set');
  if (options.frontdoorSabotage !== undefined && target.kind !== 'dist') {
    throw new Error('a front-door sabotage runs from the built checkout only, not an image');
  }
  const cleanups: Array<() => Promise<void>> = [];
  const processes: Started[] = [];
  const close = async (): Promise<void> => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    cleanups.length = 0;
  };
  try {
    const fixture: Fixture = await createFixture();
    cleanups.push(() => fixture.close());

    // World-readable on purpose: an image runs as its own user and must read
    // these. Everything in them is a throwaway made for this run.
    const dir = mkdtempSync(join(tmpdir(), 'journey-rig-'));
    chmodSync(dir, 0o755);
    cleanups.push(() => Promise.resolve(rmSync(dir, { recursive: true, force: true })));
    const file = (name: string, content: string): string => {
      writeFileSync(join(dir, name), content, { mode: 0o644 });
      return target.kind === 'dist' ? join(dir, name) : `${IMAGE_MOUNT}/${name}`;
    };

    const idp = await startTestIdp({
      users: [
        {
          id: 'demo-admin',
          label: 'DEMO_ADMIN',
          subject: 'journey-demo-admin',
          org: ORG_B,
          role: ROLE_TENANT_ADMIN,
        },
        {
          id: 'customer-admin',
          label: 'CUSTOMER_ADMIN',
          subject: CUSTOMER_SUBJECT,
          org: PROSPECT_ORG_ID,
          role: ROLE_PROSPECT,
          email: 'customer@example.invalid',
          emailVerified: true,
        },
        {
          id: 'real-admin',
          label: 'REAL_ADMIN',
          subject: 'journey-real-admin',
          org: ORG_A,
          role: ROLE_TENANT_ADMIN,
        },
        {
          id: 'owner',
          label: 'OWNER',
          subject: 'journey-owner',
          org: OWNER_ORG_ID,
          role: ROLE_OWNER,
        },
        // A prospect whose address the sign-in service verified, and one it did not.
        {
          id: 'prospect',
          label: 'PROSPECT',
          subject: 'journey-prospect',
          org: PROSPECT_ORG_ID,
          role: ROLE_PROSPECT,
          email: PROSPECT_ADDRESS,
          emailVerified: true,
        },
        {
          id: 'prospect-unverified',
          label: 'PROSPECT_UNVERIFIED',
          subject: 'journey-prospect-unverified',
          org: PROSPECT_ORG_ID,
          role: ROLE_PROSPECT,
          email: PROSPECT_UNVERIFIED_ADDRESS,
          emailVerified: false,
        },
      ],
      clients: [
        { clientId: CLIENT_PORTAL, redirectUris: [] },
        { clientId: CLIENT_CONSOLE, redirectUris: [] },
        { clientId: CLIENT_PROSPECT, redirectUris: [] },
      ],
    });
    cleanups.push(() => idp.close());

    const certificate = generateTestCertificate({
      dnsNames: ['localhost'],
      ipAddresses: [LOOPBACK],
    });
    const smtpPassword = randomBytes(12).toString('hex');
    const mail = await startSmtpHarness({
      cert: certificate,
      security: 'starttls',
      user: SMTP_ACCOUNT,
      password: smtpPassword,
    });
    cleanups.push(() => mail.close());

    const ownerDb = new OwnerDb(fixture.owner);
    if (options.publishedDocuments === true) {
      for (const kind of ['terms', 'usage'] as const) {
        await ownerDb.publishDocument({
          kind,
          title: `JOURNEY_${kind.toUpperCase()}_TITLE`,
          body: `JOURNEY_${kind.toUpperCase()}_BODY`,
          effectiveAt: new Date(Date.now() - YESTERDAY_MS),
        });
      }
    }

    const [portalPort, consolePort, frontdoorPort] = await Promise.all([
      freePort(),
      freePort(),
      freePort(),
    ]);
    const portalOrigin = `http://${LOOPBACK}:${String(portalPort)}`;
    const consoleOrigin = `http://${LOOPBACK}:${String(consolePort)}`;
    const frontdoorOrigin = `http://${LOOPBACK}:${String(frontdoorPort)}`;
    idp.allowRedirect(CLIENT_PORTAL, `${portalOrigin}${CALLBACK_PATH}`);
    idp.allowRedirect(CLIENT_CONSOLE, `${consoleOrigin}${CALLBACK_PATH}`);
    idp.allowRedirect(CLIENT_PROSPECT, `${frontdoorOrigin}${CALLBACK_PATH}`);

    // The customer, made by the product's own writers: the prospect's request, the lifecycle to
    // LIVE and the sign-up, linked to the trial by the database. One later event is stood in
    // for: the invoice being paid.
    const customer = await signUpFromTrial(fixture, 1, 'journey-customer', CUSTOMER_SUBJECT);
    await ownerDb.markPaid(customer.tenantId, 'JOURNEY-INVOICE-1');

    const TENANT_KEY = randomBytes(32).toString('hex');
    const credentialOf = (tenantId: string): string =>
      createHmac('sha256', TENANT_KEY).update(tenantId).digest('hex');
    const ownerCredential = randomBytes(16).toString('hex');
    const mockErrors: string[] = [];
    const mock = createMock({
      credentials: {
        owner: ownerCredential,
        tenants: new Map(
          [TENANT_B, customer.tenantId].map((tenantId) => [credentialOf(tenantId), tenantId])
        ),
      },
      tenants: [TENANT_B],
      documents: documentsGateOver(new DocumentsReaderDb(fixture.documentsReader)),
      onError: (error) => mockErrors.push(error instanceof Error ? error.name : 'error'),
    });
    // The mock reads no register: it is told of the customer's trial under the database's own id,
    // which is what the service reads for itself (`trialToApproval.test.ts` runs the real one).
    const address = `${customer.label}.example.test`;
    mock.store.seedDemo(
      {
        demo_id: customer.demoId,
        address,
        state: 'LIVE',
        expires_at: new Date(Date.now() + 7 * YESTERDAY_MS).toISOString(),
      },
      customer.tenantId,
      [address]
    );
    await new Promise<void>((resolve) => mock.server.listen(0, LOOPBACK, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mock.server.close(() => resolve());
          mock.server.closeAllConnections();
        })
    );
    const provisioningUrl = `http://${LOOPBACK}:${String((mock.server.address() as AddressInfo).port)}`;

    const outputs = file(
      'outputs.json',
      JSON.stringify({
        ownerOrgId: OWNER_ORG_ID,
        projectId: PROJECT_ID,
        clientIds: { console: CLIENT_CONSOLE, portal: CLIENT_PORTAL, prospect: CLIENT_PROSPECT },
        prospectOrgId: PROSPECT_ORG_ID,
        tenantOrgIds: { demo: ORG_B, real: ORG_A },
      })
    );
    const tenantDatabase = file(
      'tenant-database-url',
      databaseUrl(fixture.tenant.options.user, adminUrl)
    );
    const ownerDatabase = file(
      'owner-database-url',
      databaseUrl(fixture.owner.options.user, adminUrl)
    );
    const prospectDatabase = file(
      'prospect-database-url',
      databaseUrl(fixture.prospect.options.user, adminUrl)
    );
    // The mock holds each credential as the estate key derives it, so the portal's derived value matches.
    const tenantKeyFile = file('tenant-key', `${TENANT_KEY}\n`);
    const ownerCredentialFile = file('owner-credential', `${ownerCredential}\n`);
    const smtpPasswordFile = file('smtp-password', `${smtpPassword}\n`);
    const smtpCa = file('smtp-ca.pem', certificate.cert);

    const tenant: AppSpec = {
      app: 'tenant',
      port: portalPort,
      filesDir: dir,
      mountPoint: IMAGE_MOUNT,
      env: {
        PORTAL_OUTPUTS_FILE: outputs,
        PORTAL_PUBLIC_ORIGIN: portalOrigin,
        PORTAL_ISSUER_URL: idp.issuer,
        // The configured alpha owner: the customer the Essentials journey signs in as. Without it the gate refuses them.
        PORTAL_ALPHA_OWNER_SUBJECT: CUSTOMER_SUBJECT,
        PORTAL_DATABASE_URL_FILE: tenantDatabase,
        PORTAL_PROVISIONING_URL: provisioningUrl,
        PORTAL_PROVISIONING_TENANT_KEY_FILE: tenantKeyFile,
        // The rig is a ring under inspection: every placeholder the screens hold may be read.
        ...(options.allowPlaceholderCopy === false ? {} : { PORTAL_ALLOW_PLACEHOLDER_COPY: '1' }),
        // The walks cover moderation pages; the switch is off by default in the config.
        PORTAL_MODERATION_ON: '1',
        PORTAL_SUPPORT_SMTP_HOST: LOOPBACK,
        PORTAL_SUPPORT_SMTP_PORT: String(mail.port),
        PORTAL_SUPPORT_SMTP_SECURITY: 'STARTTLS',
        PORTAL_SUPPORT_SMTP_USER: SMTP_ACCOUNT,
        PORTAL_SUPPORT_SMTP_PASSWORD_FILE: smtpPasswordFile,
        PORTAL_SUPPORT_SENDER: SMTP_ACCOUNT,
        PORTAL_SUPPORT_RECIPIENT: SMTP_RECIPIENT,
        NODE_EXTRA_CA_CERTS: smtpCa,
      },
    };
    const owner: AppSpec = {
      app: 'console',
      port: consolePort,
      filesDir: dir,
      mountPoint: IMAGE_MOUNT,
      env: {
        CONSOLE_OUTPUTS_FILE: outputs,
        CONSOLE_PUBLIC_ORIGIN: consoleOrigin,
        CONSOLE_CUSTOMER_PORTAL_ORIGIN: 'https://portal.example.test',
        CONSOLE_ISSUER_URL: idp.issuer,
        CONSOLE_DATABASE_URL_FILE: ownerDatabase,
        CONSOLE_PROVISIONING_URL: provisioningUrl,
        CONSOLE_PROVISIONING_CREDENTIAL_FILE: ownerCredentialFile,
      },
    };
    const sabotaged =
      options.frontdoorSabotage === undefined
        ? undefined
        : sabotagedDist(options.frontdoorSabotage);
    if (sabotaged !== undefined) cleanups.push(() => Promise.resolve(sabotaged.remove()));
    const frontdoor: AppSpec = {
      app: 'frontdoor',
      port: frontdoorPort,
      filesDir: dir,
      mountPoint: IMAGE_MOUNT,
      ...(sabotaged === undefined ? {} : { distRoot: sabotaged.root }),
      env: {
        FRONTDOOR_PUBLIC_ORIGIN: frontdoorOrigin,
        FRONTDOOR_DEMO_ZONE: 'demo.example.test',
        FRONTDOOR_ISSUER_URL: idp.issuer,
        FRONTDOOR_OUTPUTS_FILE: outputs,
        FRONTDOOR_DATABASE_URL_FILE: prospectDatabase,
        FRONTDOOR_TRUSTED_PROXIES: '192.0.2.250',
        FRONTDOOR_AUDIENCE: 'public',
        // Sign-up is open here, so the image check must be on: config refuses
        // open sign-up while it is off.
        STORAGE_GATEWAY_PICTURE_CHECK: 'true',
        // The same ring switch as the tenant portal: a ring under inspection may show the placeholders.
        ...(options.allowPlaceholderCopy === false ? {} : { PORTAL_ALLOW_PLACEHOLDER_COPY: '1' }),
      },
    };
    const portal = startApp(target, tenant);
    processes.push(portal);
    cleanups.push(() => portal.stop());
    const owner_ = startApp(target, owner);
    processes.push(owner_);
    cleanups.push(() => owner_.stop());
    const front = startApp(target, frontdoor);
    processes.push(front);
    cleanups.push(() => front.stop());

    await Promise.all([
      waitUntilServing(portalOrigin, portal),
      waitUntilServing(consoleOrigin, owner_),
      waitUntilServing(frontdoorOrigin, front),
    ]);

    // A health reading for each tenant, so a screen that carries the tenant's
    // Ghost version has one to carry: written through the data layer's own
    // entry point, as the collector writes it.
    const scrape = [
      'drain_sidecar_drained 0',
      `drain_sidecar_ghost_version_info{version="${JOURNEY_GHOST_VERSION}"} 1`,
      'drain_sidecar_version_match 1',
    ].join('\n');
    await ownerDb.recordReading(TENANT_A, [scrape], new Date());
    await ownerDb.recordReading(TENANT_B, [scrape], new Date());

    return {
      portalOrigin,
      consoleOrigin,
      frontdoorOrigin,
      idp,
      demoTenantId: TENANT_B,
      customerTenantId: customer.tenantId,
      customerDemoId: customer.demoId,
      async requestAsDemoSlot() {
        const reply = await fetch(`${provisioningUrl}/tenants/${TENANT_B}/promotion-requests`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-credential': credentialOf(TENANT_B),
          },
          body: JSON.stringify({
            tier: 'essentials',
            consent: {
              id: randomUUID(),
              recorded_at: new Date().toISOString(),
              wording_version: 'journey-words-1',
            },
          }),
        });
        if (reply.status !== 201) throw new Error(`the API answered ${String(reply.status)}`);
      },
      approvedAtApi: () => mock.store.listRequests('approved').length,
      realTenantId: TENANT_A,
      ownerDb,
      adminDb: fixture.adminDb,
      mail,
      logs: () => `${describeLogs(processes)}\n--- provisioning-mock\n${mockErrors.join('\n')}`,
      close,
    };
  } catch (error) {
    const logs = describeLogs(processes);
    await close();
    const lines = (error as { lines?: unknown }).lines;
    if (error instanceof Error && Array.isArray(lines)) error.message += `\n${lines.join('\n')}`;
    if (error instanceof Error && logs !== '') error.message += `\n${logs}`;
    throw error;
  }
}
