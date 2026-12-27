/**
 * The one mail spool a host runs (LLD-6 §03): a Compose stack of its own,
 * beside every Ghost stack on that host, rendered from the uids of the
 * tenants or demo slots it serves. Ghost reaches it by name on a per-tenant
 * internal network; ops1's collector reaches its drain endpoint only through
 * a port published on the host's loopback. See spool.md.
 */

import {
  FieldValidationError,
  validateDigestPinnedRef,
  validatePort,
  validateTenantUid,
  type DigestPinnedRef,
  type Port,
  type TenantUid,
} from './brand.js';
import type { MailSpec } from './descriptor.js';
import { mailRouteOf } from './mail.js';
import type { YamlValue } from './yaml.js';
import { toYaml } from './yaml.js';

/** The spool's Compose project name, its directory under /opt/branchleft and
 * its `branchleft-compose@` instance. Reserved against tenant slugs. */
export const MAIL_SPOOL_STACK = 'mail-spool';

/** The customers' host's stack name, in place of `MAIL_SPOOL_STACK` on that
 * host: the demo role already owns the `mail-spool` paths, and a path may be
 * written by one role only. It is longer than a tenant slug may be
 * (MAX_TENANT_SLUG_LENGTH), so no site can take it and it needs no reservation.
 * The name is kept hyphenated: the health gate reads unit names as lowercase
 * letters, digits and hyphens only. */
export const TENANT_MAIL_SPOOL_STACK = 'mail-spool-for-all-tenant-sites';

/** The stack name a host's form deploys as. */
function stackNameOf(form: MailSpoolHostForm): string {
  return form === 'customer' ? TENANT_MAIL_SPOOL_STACK : MAIL_SPOOL_STACK;
}

/** The service name, which Compose also makes its DNS name on every network
 * it joins: the one name every Ghost on the host is pointed at. */
export const MAIL_SPOOL_SERVICE = 'mail-spool';

/** The spool's HTTP listener inside its container: the Mailgun-shaped API
 * Ghost's bulk sender calls. The tenant networks reach this listener, so it
 * serves no drain route. */
export const MAIL_SPOOL_HTTP_PORT = 8080;

/** The spool's drain listener inside its container, the only one that serves
 * `/drain`. Published on host loopback and never the same port as the one
 * above. See spool.md#the-drain-port. */
export const MAIL_SPOOL_DRAIN_CONTAINER_PORT = 8081;

/** The spool's SMTP front door inside its container, for Ghost's
 * transactional sender. Never published. */
export const MAIL_SPOOL_SMTP_PORT = 2525;

/** Where Ghost's Mailgun client is pointed. Derived from the two constants
 * above, so Ghost's environment and the spool's own listener cannot name
 * different places. */
export const MAIL_SPOOL_BASE_URL = `http://${MAIL_SPOOL_SERVICE}:${MAIL_SPOOL_HTTP_PORT}`;

/** The `ports` entry that publishes the drain listener, and the only one. */
function drainPublish(drainPort: number): string {
  return `${MAIL_SPOOL_DRAIN_BIND_ADDRESS}:${drainPort}:${MAIL_SPOOL_DRAIN_CONTAINER_PORT}`;
}

/** The only address the drain port is ever published on. See
 * spool.md#the-drain-port. */
export const MAIL_SPOOL_DRAIN_BIND_ADDRESS = '127.0.0.1';

/** Outside the reserved tenant range on purpose, so the spool can never run
 * as, or own the files of, any tenant or slot. */
export const MAIL_SPOOL_UID = 31000;

/** Host-provisioned before the stack starts, owned by `MAIL_SPOOL_UID`, and
 * named for no slot, so no slot's reset or wipe can reach it. */
export const MAIL_SPOOL_DATA_VOLUME = 'branchleft-mail-spool-data';

const DATA_MOUNT_PATH = '/data';
const DB_PATH = `${DATA_MOUNT_PATH}/spool.sqlite`;

/** The one network that carries the published drain port. See
 * spool.md#the-drain-network. */
export const MAIL_SPOOL_DRAIN_NETWORK = 'branchleft-mail-spool-drain';

/** The drain network's bridge interface name on the host: inside demo1's
 * `br-+` egress policy, and a fixed name an app host's policy can match. */
export const MAIL_SPOOL_DRAIN_BRIDGE = 'br-mailspool';

/**
 * The drain network's fixed addressing, so the drain listener has a stable
 * address to bind (`SHIM_DRAIN_HOST`). Outside Docker's default pools
 * (172.16/12, 192.168/16) and the estate's own 10.20.1.0/24; the mail gate
 * (scripts/mail-gate) uses its own subnet on purpose. See
 * spool.md#the-drain-network.
 */
export const MAIL_SPOOL_DRAIN_SUBNET = '10.231.200.0/29';
export const MAIL_SPOOL_DRAIN_GATEWAY = '10.231.200.1';

/** The spool's own address on the drain network, and the one address its
 * drain listener binds. The only value `SHIM_DRAIN_HOST` is ever rendered
 * with, and the `ipv4_address` of the service on the drain network. */
export const MAIL_SPOOL_DRAIN_ADDRESS = '10.231.200.2';

/** Where the spool's one secret is read from; root-owned, 0600, written by
 * an operator alone. */
export const MAIL_SPOOL_SECRETS_PATH = `/etc/branchleft/${MAIL_SPOOL_STACK}.env`;

/** The env file a form reads its secret from: the demo's, or the customers'
 * own, so the two hosts' paths never meet. */
function secretsPathOf(form: MailSpoolHostForm): string {
  return `/etc/branchleft/${stackNameOf(form)}.env`;
}

/** The one secret the spool's Compose file references, never carries. */
export const MAIL_SPOOL_DRAIN_TOKEN_KEY = 'SHIM_DRAIN_TOKEN';

/** The customers' host's drain token, held as its SHA-256 hash instead. The
 * demo host never carries it. See spool.md#the-two-host-forms. */
export const MAIL_SPOOL_DRAIN_TOKEN_SHA256_KEY = 'SHIM_DRAIN_TOKEN_SHA256';

/** Which of the two spool files a host gets. `demo` is the demo host's file,
 * byte for byte as before this field existed; `customer` is the customers'
 * host. See spool.md#the-two-host-forms. */
export type MailSpoolHostForm = 'demo' | 'customer';

/** The customers' slot numbers: 64 of them, each with one network. A number
 * is never used twice, so this is the most sites the host will ever hold. */
export const MAIL_SPOOL_CUSTOMER_FIRST_UID = 30000;
export const MAIL_SPOOL_CUSTOMER_LAST_UID = 30063;

/** The block every customer slot's network takes its fixed /29 from. The 64
 * /29s fill it exactly. Docker's own pools end at about 30 networks, so the
 * fixed range is what lets all 64 exist. See spool.md#the-two-host-forms. */
export const MAIL_SPOOL_CUSTOMER_RANGE = '10.231.204.0/23';
const CUSTOMER_BASE_ADDRESS = '10.231.204.0';

function ipv4ToInt(address: string): number {
  const [a, b, c, d] = address.split('.').map(Number);
  return ((a * 256 + b) * 256 + c) * 256 + d;
}

function intToIpv4(value: number): string {
  return [
    Math.floor(value / 16777216) % 256,
    Math.floor(value / 65536) % 256,
    Math.floor(value / 256) % 256,
    value % 256,
  ].join('.');
}

/**
 * The fixed /29 of one customer slot's network. A function of the slot number
 * alone, so a network never moves when the list changes: 30000 gets
 * 10.231.204.0/29, 30001 gets 10.231.204.8/29, and so on.
 */
export function mailSpoolCustomerSubnet(uid: number): string {
  if (
    !Number.isInteger(uid) ||
    uid < MAIL_SPOOL_CUSTOMER_FIRST_UID ||
    uid > MAIL_SPOOL_CUSTOMER_LAST_UID
  ) {
    throw new FieldValidationError(
      'uid',
      `must be a slot number from ${MAIL_SPOOL_CUSTOMER_FIRST_UID} to ` +
        `${MAIL_SPOOL_CUSTOMER_LAST_UID} on the customers' host, got ${uid}`
    );
  }
  const offset = uid - MAIL_SPOOL_CUSTOMER_FIRST_UID;
  return `${intToIpv4(ipv4ToInt(CUSTOMER_BASE_ADDRESS) + 8 * offset)}/29`;
}

/** The variable that makes the shim serve `POST /drain/outcomes`. See
 * spool.md#the-outcomes-route. */
export const MAIL_SPOOL_DRAIN_OUTCOMES_KEY = 'SHIM_DRAIN_OUTCOMES';

/** The one value the shim honours: it compares the variable to this exact
 * string, so a boolean, `True`, `1` or `yes` leaves the route off. Rendered as
 * a quoted string, never a YAML boolean. */
export const MAIL_SPOOL_DRAIN_OUTCOMES_VALUE = 'true';

/**
 * Whether a host's spool must serve the outcomes route: exactly when one of
 * the mail specs it serves routes through Sweego (`mailRouteOf`). The spool is
 * per host, so a caller passes the mail spec of every descriptor on the host.
 * An empty list, or only `mx1` and route-less specs, is false.
 */
export function mailSpoolNeedsDrainOutcomes(mails: readonly Pick<MailSpec, 'route'>[]): boolean {
  return mails.some((mail) => mailRouteOf(mail) === 'sweego');
}

/**
 * The internal network one tenant (or one demo slot) shares with the spool
 * and with nothing else. Keyed on the uid, the stable per-slot identity,
 * never on a demo's throwaway slug. See spool.md#one-network-per-tenant.
 */
export function mailSpoolNetworkName(uid: TenantUid): string {
  return `branchleft-mail-${uid}`;
}

export interface MailSpoolStackArgs {
  /** The spool image, pinned by digest in the rendered file itself. */
  readonly image: DigestPinnedRef;
  /** The uid of every tenant or demo slot on this host with mail enabled. */
  readonly uids: readonly TenantUid[];
  /** The host-loopback port ops1's tunnel lands on. */
  readonly drainPort: Port;
  /**
   * Render `SHIM_DRAIN_OUTCOMES: 'true'`. Absent or false renders nothing, so
   * every spool file written before this field existed is byte-identical. Use
   * `mailSpoolNeedsDrainOutcomes`. See spool.md#the-outcomes-route.
   */
  readonly drainOutcomes?: boolean;
  /**
   * Which host's form to render. Absent is `demo`, so every call that exists
   * today renders the same bytes. `customer` lists every number from
   * MAIL_SPOOL_CUSTOMER_FIRST_UID to MAIL_SPOOL_CUSTOMER_LAST_UID, each network
   * with its fixed range, and the drain token as a hash. See
   * spool.md#the-two-host-forms.
   */
  readonly form?: MailSpoolHostForm;
}

const SPOOL_LIMITS = {
  pidsLimit: 128,
  memory: '256m',
  cpus: '0.5',
  tmpfs: '16m',
} as const;

function healthcheck(): Record<string, YamlValue> {
  return {
    test: [
      'CMD',
      'node',
      '-e',
      `fetch('http://127.0.0.1:${MAIL_SPOOL_HTTP_PORT}/healthz')` +
        '.then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))',
    ],
    interval: '30s',
    timeout: '5s',
    retries: 3,
    start_period: '20s',
  };
}

/** The spool stack as a document, before the posture check and the header. */
export function mailSpoolDocument(args: MailSpoolStackArgs): Record<string, YamlValue> {
  const form = args.form ?? 'demo';
  const tokenKey = tokenKeyOf(form);
  const uids = [...new Set(args.uids)].sort((a, b) => a - b);

  const networks: Record<string, YamlValue> = {
    [MAIL_SPOOL_DRAIN_NETWORK]: {
      name: MAIL_SPOOL_DRAIN_NETWORK,
      driver: 'bridge',
      driver_opts: {
        'com.docker.network.bridge.name': MAIL_SPOOL_DRAIN_BRIDGE,
        'com.docker.network.bridge.enable_ip_masquerade': 'false',
      },
      ipam: {
        config: [{ subnet: MAIL_SPOOL_DRAIN_SUBNET, gateway: MAIL_SPOOL_DRAIN_GATEWAY }],
      },
    },
  };
  // The service's networks are a map, not a list: the drain network carries
  // the spool's fixed address, and `toYaml` cannot emit an empty mapping, so
  // each tenant entry carries the service name as an alias (the name Ghost
  // already resolves; Compose adds it anyway).
  const serviceNetworks: Record<string, YamlValue> = {
    [MAIL_SPOOL_DRAIN_NETWORK]: { ipv4_address: MAIL_SPOOL_DRAIN_ADDRESS },
  };
  for (const uid of uids) {
    const name = mailSpoolNetworkName(uid as TenantUid);
    networks[name] = { name, internal: true };
    if (form === 'customer') {
      networks[name] = {
        name,
        internal: true,
        ipam: { config: [{ subnet: mailSpoolCustomerSubnet(uid) }] },
      };
    }
    serviceNetworks[name] = { aliases: [MAIL_SPOOL_SERVICE] };
  }

  return {
    name: stackNameOf(form),
    services: {
      [MAIL_SPOOL_SERVICE]: {
        image: args.image,
        restart: 'unless-stopped',
        user: `${MAIL_SPOOL_UID}:${MAIL_SPOOL_UID}`,
        init: true,
        read_only: true,
        tmpfs: [`/tmp:rw,noexec,nosuid,nodev,size=${SPOOL_LIMITS.tmpfs}`],
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'],
        pids_limit: SPOOL_LIMITS.pidsLimit,
        mem_limit: SPOOL_LIMITS.memory,
        memswap_limit: SPOOL_LIMITS.memory,
        cpus: SPOOL_LIMITS.cpus,
        logging: {
          driver: 'json-file',
          options: { 'max-size': '10m', 'max-file': '3' },
        },
        environment: {
          PORT: MAIL_SPOOL_HTTP_PORT,
          SHIM_DRAIN_PORT: MAIL_SPOOL_DRAIN_CONTAINER_PORT,
          SHIM_DRAIN_HOST: MAIL_SPOOL_DRAIN_ADDRESS,
          ...(args.drainOutcomes === true
            ? { [MAIL_SPOOL_DRAIN_OUTCOMES_KEY]: MAIL_SPOOL_DRAIN_OUTCOMES_VALUE }
            : {}),
          SMTP_LISTEN_PORT: MAIL_SPOOL_SMTP_PORT,
          SHIM_DB_PATH: DB_PATH,
          [tokenKey]: `\${${tokenKey}:?set ${tokenKey} in ${secretsPathOf(form)}}`,
        },
        ports: [drainPublish(args.drainPort)],
        networks: serviceNetworks,
        volumes: [`${MAIL_SPOOL_DATA_VOLUME}:${DATA_MOUNT_PATH}`],
        healthcheck: healthcheck(),
      },
    },
    networks,
    volumes: {
      [MAIL_SPOOL_DATA_VOLUME]: { external: true },
    },
  };
}

/** The one drain-token variable a host's form takes, and the other one it
 * must not carry. */
function tokenKeyOf(form: MailSpoolHostForm): string {
  return form === 'customer' ? MAIL_SPOOL_DRAIN_TOKEN_SHA256_KEY : MAIL_SPOOL_DRAIN_TOKEN_KEY;
}

function header(form: MailSpoolHostForm): string {
  const tokenKey = tokenKeyOf(form);
  const stack = stackNameOf(form);
  const secretsPath = secretsPathOf(form);
  const secretLines =
    form === 'customer'
      ? [
          `# \`\${${tokenKey}}\` is the SHA-256 of the drain token, written into`,
          `# ${secretsPath} by this host's delivery. The token itself`,
          '# is never on this host.',
        ]
      : [
          `# \`\${${tokenKey}}\` comes from ${secretsPath},`,
          '# root-owned 0600 and written by an operator alone.',
        ];
  return [
    `# The host's one mail spool, deployed as \`${stack}\` under`,
    `# /opt/branchleft/${stack}.`,
    '#',
    '# Rendered by @branchleft/ghost-platform-render-core. Do not hand-edit on',
    '# the host: the networks and the one published port below are what keep',
    '# queued mail on this host, and a file that drops one still starts.',
    '#',
    ...secretLines,
  ].join('\n');
}

/**
 * Renders the spool's Compose file, then re-reads it against the spool's
 * posture before returning it, so no rendered spool reaches a caller
 * without having passed `assertSpoolPosture`.
 */
export function renderMailSpoolStack(args: MailSpoolStackArgs): string {
  validateDigestPinnedRef(args.image);
  validatePort(args.drainPort, 'drainPort');
  if (args.uids.length === 0) {
    throw new FieldValidationError(
      'uids',
      'a mail spool with no tenant to serve has nothing to queue; render none instead.'
    );
  }
  for (const uid of args.uids) {
    validateTenantUid(uid);
  }
  if (args.drainOutcomes !== undefined && typeof args.drainOutcomes !== 'boolean') {
    throw new FieldValidationError('drainOutcomes', 'must be a boolean when given.');
  }
  const form = args.form ?? 'demo';
  if (form !== 'demo' && form !== 'customer') {
    throw new FieldValidationError('form', 'must be "demo" or "customer" when given.');
  }
  if (form === 'customer') {
    validateCustomerUids(args.uids);
  }
  const document = mailSpoolDocument(args);
  assertSpoolPosture(document, args.drainPort, args.drainOutcomes === true, form);
  return `${header(form)}\n${toYaml(document)}`;
}

/** The customers' host lists each of its 64 numbers exactly once: no number
 * outside the range, none twice, and none left out. */
function validateCustomerUids(uids: readonly number[]): void {
  const distinct = new Set(uids);
  if (distinct.size !== uids.length) {
    throw new FieldValidationError('uids', 'a slot number must not be listed twice.');
  }
  for (const uid of uids) {
    mailSpoolCustomerSubnet(uid);
  }
  const expected = MAIL_SPOOL_CUSTOMER_LAST_UID - MAIL_SPOOL_CUSTOMER_FIRST_UID + 1;
  if (distinct.size !== expected) {
    throw new FieldValidationError(
      'uids',
      `the customers' host lists every slot number from ${MAIL_SPOOL_CUSTOMER_FIRST_UID} to ` +
        `${MAIL_SPOOL_CUSTOMER_LAST_UID}, ${expected} in all; got ${distinct.size}.`
    );
  }
}

const FORBIDDEN_SPOOL_KEYS = [
  'privileged',
  'cap_add',
  'devices',
  'network_mode',
  'pid',
  'ipc',
  'userns_mode',
  'cgroup_parent',
  'external_links',
  'extra_hosts',
  'dns',
] as const;

const SECRET_REFERENCE = /^\$\{[A-Z0-9_]+:\?[^}]*\}$/;

function asRecord(value: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, YamlValue>)
    : undefined;
}

function serviceNetworkNames(service: Record<string, YamlValue>): string[] | null {
  const networks = service.networks;
  if (Array.isArray(networks)) {
    return networks.filter((n): n is string => typeof n === 'string');
  }
  const record = asRecord(networks);
  return record ? Object.keys(record) : null;
}

function checkNetworks(
  service: Record<string, YamlValue>,
  topLevel: Record<string, YamlValue>,
  at: (message: string) => void
): void {
  const names = serviceNetworkNames(service);
  if (names === null || names.length === 0) {
    at(
      'must list its networks explicitly; with none it joins the default network, which has egress'
    );
    return;
  }
  for (const name of names) {
    const network = asRecord(topLevel[name]);
    if (!network) {
      at(`joins network "${name}", which the file does not declare`);
      continue;
    }
    // Every network the spool joins is IPv4 only. The routing reasoning (an
    // internal tenant network, a drain bridge with masquerade off) and the host
    // egress rule on the drain bridge are written for IPv4; an IPv6 network is a
    // route neither covers. Anything but absent or a literal `false` is refused,
    // so `true`, `'true'` and any other spelling fail closed.
    if (network.enable_ipv6 !== undefined && network.enable_ipv6 !== false) {
      at(
        `network "${name}" must not set \`enable_ipv6\` (got ${JSON.stringify(network.enable_ipv6)}): ` +
          'every network the spool joins is IPv4 only, and an IPv6 network gives it a route the ' +
          'IPv4 reasoning does not cover'
      );
    }
    if (name === MAIL_SPOOL_DRAIN_NETWORK) {
      const opts = asRecord(network.driver_opts) ?? {};
      if (opts['com.docker.network.bridge.name'] !== MAIL_SPOOL_DRAIN_BRIDGE) {
        at(
          `network "${name}" must use the bridge name "${MAIL_SPOOL_DRAIN_BRIDGE}", the name ` +
            `the host's egress policy matches`
        );
      }
      if (opts['com.docker.network.bridge.enable_ip_masquerade'] !== 'false') {
        at(
          `network "${name}" must disable IP masquerade, or the spool's packets can leave the host`
        );
      }
      if (network.internal === true || network.external === true) {
        at(`network "${name}" must be a plain bridge this file owns`);
      }
      const ipam = asRecord(network.ipam);
      const config = Array.isArray(ipam?.config) ? ipam.config : [];
      const pool = config.length === 1 ? asRecord(config[0]) : undefined;
      const poolKeysExact =
        pool !== undefined && Object.keys(pool).sort().join(',') === 'gateway,subnet';
      if (
        !poolKeysExact ||
        pool?.subnet !== MAIL_SPOOL_DRAIN_SUBNET ||
        pool?.gateway !== MAIL_SPOOL_DRAIN_GATEWAY
      ) {
        at(
          `network "${name}" must declare exactly the ipam pool subnet ${MAIL_SPOOL_DRAIN_SUBNET} ` +
            `and gateway ${MAIL_SPOOL_DRAIN_GATEWAY}, the fixed addresses the drain listener binds within`
        );
      }
      continue;
    }
    if (network.external === true) {
      at(
        `network "${name}" must be owned by this file, or \`internal\` is not what Docker applies`
      );
    }
    if (network.internal !== true) {
      at(
        `joins network "${name}", which is not \`internal: true\` -- only the drain network may ` +
          `have a gateway, and every other network must give the spool no route off the host`
      );
    }
  }
}

function checkPorts(
  service: Record<string, YamlValue>,
  drainPort: number,
  at: (message: string) => void
): void {
  const ports = Array.isArray(service.ports) ? service.ports : [];
  const expected = drainPublish(drainPort);
  if (ports.length !== 1 || ports[0] !== expected) {
    at(
      `publishes ${JSON.stringify(ports)} -- the spool publishes exactly one port, ` +
        `"${expected}": the drain port, on host loopback only`
    );
  }
  if (service.expose !== undefined) {
    at('must not set `expose`');
  }
}

/** An all-zero spelling of an unspecified address: 0.0.0.0, ::, [::], 0, ::0. It
 * only gives the refusal its own message; the exact match below is the gate. */
const UNSPECIFIED_ADDRESS = /^\[?[0.:]+\]?$/;

function checkDrainHost(
  service: Record<string, YamlValue>,
  environment: Record<string, YamlValue>,
  at: (message: string) => void
): void {
  const host = environment.SHIM_DRAIN_HOST;
  if (host === undefined || host === '') {
    at(
      'must set SHIM_DRAIN_HOST: with a drain port and no drain host the drain listener has no ' +
        'address to bind, and the shim refuses to start (never fall back to every interface)'
    );
  } else if (typeof host === 'string' && UNSPECIFIED_ADDRESS.test(host)) {
    at(
      `SHIM_DRAIN_HOST must not be a wildcard address (${host}): that binds every interface, ` +
        'and a tenant network could reach /drain'
    );
  } else if (host !== MAIL_SPOOL_DRAIN_ADDRESS) {
    at(
      `SHIM_DRAIN_HOST must be the spool's fixed drain address ${MAIL_SPOOL_DRAIN_ADDRESS}, ` +
        `got ${JSON.stringify(host)}`
    );
  }
  const drainEntry = asRecord(asRecord(service.networks)?.[MAIL_SPOOL_DRAIN_NETWORK]);
  if (drainEntry?.ipv4_address !== host || host === undefined) {
    at(
      `its entry on network "${MAIL_SPOOL_DRAIN_NETWORK}" must set ipv4_address to SHIM_DRAIN_HOST ` +
        `(${JSON.stringify(host)}), got ${JSON.stringify(drainEntry?.ipv4_address)}: the listener ` +
        'binds an address the container does not have, or one a tenant network can reach'
    );
  }
}

function checkDrainOutcomes(
  environment: Record<string, YamlValue>,
  expected: boolean | undefined,
  at: (message: string) => void
): void {
  const value = environment[MAIL_SPOOL_DRAIN_OUTCOMES_KEY];
  if (value !== undefined && value !== MAIL_SPOOL_DRAIN_OUTCOMES_VALUE) {
    at(
      `${MAIL_SPOOL_DRAIN_OUTCOMES_KEY} must be the string ${JSON.stringify(MAIL_SPOOL_DRAIN_OUTCOMES_VALUE)} ` +
        `exactly, got ${JSON.stringify(value)}: the shim compares it to that string, so any other ` +
        'spelling leaves /drain/outcomes off while the file looks as if it were on'
    );
  } else if (expected === true && value === undefined) {
    at(
      `must set ${MAIL_SPOOL_DRAIN_OUTCOMES_KEY}: this host needs /drain/outcomes, and without it ` +
        "the collector's dropped-recipient reports get a 404"
    );
  } else if (expected === false && value !== undefined) {
    at(`must not set ${MAIL_SPOOL_DRAIN_OUTCOMES_KEY}: this host did not ask for /drain/outcomes`);
  }
}

function checkDrainToken(
  environment: Record<string, YamlValue>,
  form: MailSpoolHostForm,
  at: (message: string) => void
): void {
  const key = tokenKeyOf(form);
  const otherKey = tokenKeyOf(form === 'customer' ? 'demo' : 'customer');
  const token = environment[key];
  if (
    typeof token !== 'string' ||
    !token.startsWith(`\${${key}:?`) ||
    !SECRET_REFERENCE.test(token)
  ) {
    at(`must carry ${key} as a \`\${${key}:?...}\` reference, never a value`);
  }
  if (environment[otherKey] !== undefined) {
    at(
      `must not carry ${otherKey}: this host's form takes ${key} alone, so a file with both ` +
        'or the other one is refused'
    );
  }
}

function checkEnvironment(
  service: Record<string, YamlValue>,
  expectOutcomes: boolean | undefined,
  at: (message: string) => void,
  form: MailSpoolHostForm
): void {
  const environment = asRecord(service.environment);
  if (!environment) {
    at('must declare an `environment` map');
    return;
  }
  checkDrainToken(environment, form, at);
  if (
    environment.PORT !== MAIL_SPOOL_HTTP_PORT ||
    environment.SHIM_DRAIN_PORT !== MAIL_SPOOL_DRAIN_CONTAINER_PORT
  ) {
    at(
      `must serve /drain on the drain listener alone: PORT ${MAIL_SPOOL_HTTP_PORT} and ` +
        `SHIM_DRAIN_PORT ${MAIL_SPOOL_DRAIN_CONTAINER_PORT}, never /drain on the tenant-facing listener`
    );
  }
  checkDrainHost(service, environment, at);
  checkDrainOutcomes(environment, expectOutcomes, at);
  if (environment.SHIM_ALLOW_EPHEMERAL_DB !== undefined) {
    at('must not allow an ephemeral queue: a restart would drop every queued message');
  }
  if (environment.SMTP_LISTEN_HOST !== undefined) {
    at('must not override the SMTP listen address; reach is decided by the networks, not the bind');
  }
}

/** The first and last address of a CIDR block, or undefined when it is not one. */
function cidrBounds(cidr: string): { start: number; end: number } | undefined {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr);
  if (!match) return undefined;
  const octets = match[1].split('.').map(Number);
  const prefix = Number(match[2]);
  if (octets.some((octet) => octet > 255) || prefix > 32) return undefined;
  const start = ipv4ToInt(match[1]);
  return { start, end: start + 2 ** (32 - prefix) - 1 };
}

/** The slot number a network name stands for, when it is one of the
 * customers' slot networks and spelled exactly as `mailSpoolNetworkName` does. */
function customerUidOf(name: string): number | undefined {
  const match = /^branchleft-mail-(\d+)$/.exec(name);
  if (!match) return undefined;
  const uid = Number(match[1]);
  if (
    uid < MAIL_SPOOL_CUSTOMER_FIRST_UID ||
    uid > MAIL_SPOOL_CUSTOMER_LAST_UID ||
    mailSpoolNetworkName(uid as TenantUid) !== name
  ) {
    return undefined;
  }
  return uid;
}

/**
 * The customers' form's networks: every slot number has one network, each with
 * exactly its fixed range, the range the number gives, inside the customers'
 * /23 and overlapping no other. A missing range, a range that is not the
 * number's, and two ranges that share an address are each refused. Internal
 * is checked per service by checkNetworks, for every network the spool joins.
 */
function checkCustomerNetworks(topLevel: Record<string, YamlValue>, problems: string[]): void {
  const block = cidrBounds(MAIL_SPOOL_CUSTOMER_RANGE);
  const declared = new Set<number>();
  const placed: { name: string; subnet: string; start: number; end: number }[] = [];

  for (const [name, raw] of Object.entries(topLevel)) {
    if (name === MAIL_SPOOL_DRAIN_NETWORK) continue;
    const at = (message: string) => problems.push(`network "${name}": ${message}`);
    const uid = customerUidOf(name);
    if (uid === undefined) {
      at(
        `is not a slot network of the customers' host (branchleft-mail-` +
          `${MAIL_SPOOL_CUSTOMER_FIRST_UID} to branchleft-mail-${MAIL_SPOOL_CUSTOMER_LAST_UID})`
      );
      continue;
    }
    declared.add(uid);
    const expected = mailSpoolCustomerSubnet(uid);
    const ipam = asRecord(asRecord(raw)?.ipam);
    const config = Array.isArray(ipam?.config) ? ipam.config : [];
    const pool = config.length === 1 ? asRecord(config[0]) : undefined;
    if (pool === undefined || typeof pool.subnet !== 'string') {
      at(`has no fixed range; it must declare the subnet ${expected}`);
      continue;
    }
    if (Object.keys(pool).join(',') !== 'subnet') {
      at(`must declare only the subnet ${expected} in its ipam pool`);
    }
    const subnet = pool.subnet;
    if (subnet !== expected) {
      at(`has range ${subnet}, but its slot number gives ${expected}`);
    }
    const bounds = cidrBounds(subnet);
    if (bounds === undefined) {
      at(`range ${subnet} is not a CIDR block`);
      continue;
    }
    if (block && (bounds.start < block.start || bounds.end > block.end)) {
      at(`range ${subnet} lies outside ${MAIL_SPOOL_CUSTOMER_RANGE}`);
    }
    placed.push({ name, subnet, ...bounds });
  }

  for (let uid = MAIL_SPOOL_CUSTOMER_FIRST_UID; uid <= MAIL_SPOOL_CUSTOMER_LAST_UID; uid++) {
    if (!declared.has(uid)) {
      problems.push(`no network is declared for slot number ${uid}`);
    }
  }
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i];
      const b = placed[j];
      if (a.start <= b.end && b.start <= a.end) {
        problems.push(
          `network "${a.name}" range ${a.subnet} overlaps network "${b.name}" range ${b.subnet}`
        );
      }
    }
  }
}

/**
 * Re-reads a rendered spool document and refuses anything that would give
 * the spool a route off the host, publish anything but the loopback drain
 * port, serve /drain on the listener the tenant networks reach, bind the
 * drain listener to anything but the drain network's fixed address, carry a
 * secret, or drop the runtime hardening. `SHIM_DRAIN_OUTCOMES` may be absent
 * but never anything but the string `true`; when `expectOutcomes` is given the
 * file must also agree with it. See spool.md#the-posture-check.
 */
export function assertSpoolPosture(
  document: Record<string, YamlValue>,
  drainPort: number,
  expectOutcomes?: boolean,
  form: MailSpoolHostForm = 'demo'
): void {
  const services = asRecord(document.services) ?? {};
  const topLevelNetworks = asRecord(document.networks) ?? {};
  const problems: string[] = [];

  const names = Object.keys(services);
  if (names.length !== 1 || names[0] !== MAIL_SPOOL_SERVICE) {
    problems.push(`the stack must declare exactly one service, "${MAIL_SPOOL_SERVICE}"`);
  }
  if (form === 'customer') {
    checkCustomerNetworks(topLevelNetworks, problems);
  }

  for (const [name, raw] of Object.entries(services)) {
    const service = asRecord(raw) ?? {};
    const at = (message: string) => problems.push(`service "${name}": ${message}`);

    for (const key of FORBIDDEN_SPOOL_KEYS) {
      if (key in service) at(`must not set \`${key}\``);
    }
    if (typeof service.image !== 'string') {
      at('must name its image');
    } else {
      try {
        validateDigestPinnedRef(service.image);
      } catch {
        at(`image "${service.image}" must be pinned by digest`);
      }
    }
    if (service.read_only !== true) at('must set `read_only: true`');
    if (service.init !== true) at('must set `init: true`');
    if (service.user !== `${MAIL_SPOOL_UID}:${MAIL_SPOOL_UID}`) {
      at(`must run as \`${MAIL_SPOOL_UID}:${MAIL_SPOOL_UID}\``);
    }
    if (!Array.isArray(service.cap_drop) || !service.cap_drop.includes('ALL')) {
      at('must set `cap_drop: [ALL]`');
    }
    const securityOpt = Array.isArray(service.security_opt) ? service.security_opt : [];
    if (!securityOpt.includes('no-new-privileges:true')) {
      at('must set `security_opt: [no-new-privileges:true]`');
    }
    if (typeof service.pids_limit !== 'number') at('must set `pids_limit`');
    if (typeof service.mem_limit !== 'string' || service.memswap_limit !== service.mem_limit) {
      at('must set `mem_limit` and an equal `memswap_limit`');
    }

    const volumes = Array.isArray(service.volumes) ? service.volumes : [];
    if (volumes.length !== 1 || volumes[0] !== `${MAIL_SPOOL_DATA_VOLUME}:${DATA_MOUNT_PATH}`) {
      at(
        `mounts ${JSON.stringify(volumes)} -- the spool mounts only its own data volume, ` +
          `"${MAIL_SPOOL_DATA_VOLUME}", never a host path or a tenant's volume`
      );
    }

    checkNetworks(service, topLevelNetworks, at);
    checkPorts(service, drainPort, at);
    checkEnvironment(service, expectOutcomes, at, form);
  }

  if (problems.length > 0) {
    throw new Error(
      `renderMailSpoolStack(): rendered spool violates its posture:\n- ${problems.join('\n- ')}`
    );
  }
}
