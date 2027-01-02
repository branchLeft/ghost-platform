/**
 * The in-network proof. Runs inside the runner container, on the internal
 * network beside Stalwart. Three phases, run in this order by run.ts with a
 * Stalwart restart between them:
 *
 *   bootstrap  finish Stalwart's setup wizard
 *   provision  create the sending domain, accounts, relay routes and policy
 *   run        send through the collector's real delivery client, read the
 *              notices back over IMAP, and check isolation and the control
 */
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import nodemailer from 'nodemailer';
import {
  createDeliveryClient,
  type DeliveryClient,
  type DeliveryClientOptions,
} from '../../src/deliveryClient.js';
import { parseDsn, toOutcome } from '../../src/dsn.js';
import type { WireMessage } from '../../src/drainClient.js';
import { decodeOutcomeMessageId } from '../../src/outcomeId.js';
import {
  COLLECTOR_ADDRESS,
  HOSTNAME,
  POLL_MS,
  RECEIVERS,
  RETURN_ADDRESS,
  RUNNER_IP,
  SENDER_DOMAIN,
  STALWART_IP,
  STANDIN_PORTS,
  WINDOW_MS,
} from './constants.js';
import { hasDefaultRoute } from './network.js';
import { ImapSession, type ImapTarget } from './imap.js';
import { pinnedIdentityCheck } from './pin.js';
import { startStandIn, type StandIn } from './standin.js';
import {
  collectorMustMatchExpression,
  collectorSenderExpression,
  completeBootstrap,
  jmap,
  outboundRouteExpression,
  relayRoute,
  DSN_ON_SUBMISSION,
  STDOUT_TRACER,
  SUBMISSION_LISTENER,
  waitForApi,
  type Login,
} from './stalwart.js';

const STATE_DIR = '/state';
const API = `http://${STALWART_IP}:8080`;
const IMAP_PORT = 993;
const SUBMISSION_PORT = 587;

interface State {
  outcomesPassword: string;
  collectorPassword: string;
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function readJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(`${STATE_DIR}/${name}`, 'utf8')) as T;
}

async function writeJson(name: string, value: unknown): Promise<void> {
  await writeFile(`${STATE_DIR}/${name}`, JSON.stringify(value), { mode: 0o600 });
}

// --- bootstrap -----------------------------------------------------------

async function bootstrap(): Promise<void> {
  const bootstrapPassword = (await readFile(`${STATE_DIR}/bootstrap`, 'utf8')).trim();
  const admin: Login = { user: 'admin', secret: bootstrapPassword };
  await waitForApi(API, admin, 'x:Bootstrap/get', { ids: ['singleton'] });
  const login = await completeBootstrap(API, bootstrapPassword);
  await writeJson('admin.json', login);
  log(
    'bootstrap: the setup wizard is finished; the administrator is recorded in the state directory'
  );
}

// --- provision -----------------------------------------------------------

async function provision(): Promise<void> {
  const admin = await readJson<Login>('admin.json');
  await waitForApi(API, admin, 'x:Domain/get', {});

  const outcomesPassword = hex(24);

  const [domainResult] = await jmap(API, admin, [
    [
      'x:Domain/set',
      { create: { d: { name: SENDER_DOMAIN, dkimManagement: { '@type': 'Manual' } } } },
      '0',
    ],
  ]);
  const domainId = String(domainResult?.created?.d?.id);

  const [accounts] = await jmap(API, admin, [
    [
      'x:Account/set',
      {
        create: {
          o: {
            '@type': 'User',
            name: 'outcomes',
            domainId,
            credentials: { '0': { '@type': 'Password', secret: outcomesPassword } },
          },
          c: {
            '@type': 'User',
            name: 'collector',
            domainId,
            description: 'Mail collector submission account (no mailbox access)',
          },
        },
      },
      '0',
    ],
  ]);
  const collectorAccountId = String(accounts?.created?.c?.id);

  const [appPassword] = await jmap(API, admin, [
    [
      'x:AppPassword/set',
      {
        accountId: collectorAccountId,
        create: {
          s: {
            description: 'mail-collector-submission',
            permissions: {
              '@type': 'Replace',
              permissions: { authenticate: true, emailSend: true },
            },
          },
        },
      },
      '0',
    ],
  ]);
  const collectorPassword = String(appPassword?.created?.s?.secret);

  await jmap(API, admin, [
    [
      'x:MtaStageMail/set',
      {
        update: {
          singleton: {
            isSenderAllowed: collectorSenderExpression(COLLECTOR_ADDRESS, SENDER_DOMAIN),
          },
        },
      },
      '0',
    ],
    [
      'x:MtaStageAuth/set',
      {
        update: { singleton: { mustMatchSender: collectorMustMatchExpression(COLLECTOR_ADDRESS) } },
      },
      '1',
    ],
  ]);

  // A fresh Stalwart opens no STARTTLS submission port; the collector submits there.
  await jmap(API, admin, [
    ['x:NetworkListener/set', { create: { submission: SUBMISSION_LISTENER } }, '0'],
  ]);
  await jmap(API, admin, [
    ['x:MtaExtensions/set', { update: { singleton: { dsn: DSN_ON_SUBMISSION } } }, '0'],
  ]);

  const [tracers] = await jmap(API, admin, [['x:Tracer/get', {}, '0']]);
  const tracerId = String(tracers?.list?.[0]?.id);
  await jmap(API, admin, [['x:Tracer/set', { update: { [tracerId]: STDOUT_TRACER } }, '0']]);

  // The relay routes name the stand-ins by the runner's fixed address and their own port.
  await jmap(API, admin, [
    [
      'x:MtaRoute/set',
      {
        create: {
          plain: relayRoute('relay-plain', RUNNER_IP, STANDIN_PORTS.plain),
          dsn: relayRoute('relay-dsn', RUNNER_IP, STANDIN_PORTS.dsn),
          refuse: relayRoute('relay-refuse', RUNNER_IP, STANDIN_PORTS.refuse),
        },
      },
      '0',
    ],
  ]);
  await jmap(API, admin, [
    [
      'x:MtaOutboundStrategy/set',
      {
        update: {
          singleton: {
            route: outboundRouteExpression(
              [
                [RECEIVERS.dsn, 'relay-dsn'],
                [RECEIVERS.refuse, 'relay-refuse'],
              ],
              'relay-plain'
            ),
          },
        },
      },
      '0',
    ],
  ]);

  await writeJson('state.json', { outcomesPassword, collectorPassword } satisfies State);
  log('provision: the domain, accounts, routes and policy are in place');
}

// --- run -----------------------------------------------------------------

interface Verdict {
  failures: string[];
}

function tcpReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(5000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

class Mailbox {
  private readonly seen = new Set<number>();
  constructor(private readonly target: ImapTarget) {}

  /** Messages that have arrived since the last call, each returned once. */
  async fresh(): Promise<string[]> {
    const session = await ImapSession.open(this.target);
    try {
      await session.login(this.target.user, this.target.pass);
      await session.selectInbox();
      const uids = await session.uids();
      const arrived: string[] = [];
      for (const uid of uids) {
        if (this.seen.has(uid)) {
          continue;
        }
        this.seen.add(uid);
        arrived.push((await session.fetchMessage(uid)).toString('utf8'));
      }
      return arrived;
    } finally {
      await session.close();
    }
  }
}

function headerValue(raw: string, name: string): string {
  const match = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(raw);
  return match?.[1]?.trim() ?? '-';
}

/** The message as the notice, or the outcome that a DSN with the same action gives. */
function describeNotice(
  caseId: string,
  sent: string,
  raw: string,
  elapsedMs: number | null
): string {
  const parsed = parseDsn(raw);
  if (parsed === null) {
    return `notice: case=${caseId} sent=${sent} other_message from=${headerValue(raw, 'From')} subject=${headerValue(raw, 'Subject')}`;
  }
  const outcome = JSON.stringify(toOutcome(parsed));
  return [
    `notice: case=${caseId}`,
    `sent=${sent}`,
    `action=${parsed.action}`,
    `status=${parsed.status}`,
    `reporting_mta=${headerValue(raw, 'Reporting-MTA').replace(/\s+/g, '_')}`,
    `from=${headerValue(raw, 'From')}`,
    `elapsed_ms=${elapsedMs ?? '-'}`,
    `toOutcome=${outcome}`,
  ].join(' ');
}

/** The report's own structure, so a parser can be compared with the real thing. Every value in it is made up. */
function rawLines(caseId: string, raw: string): void {
  for (const line of raw.split(/\r?\n/).slice(0, 90)) {
    log(`raw: case=${caseId} | ${line.slice(0, 200)}`);
  }
}

function ourNotice(raw: string, messageId: string): boolean {
  const parsed = parseDsn(raw);
  return parsed !== null && decodeOutcomeMessageId(parsed.originalMessageId)?.id === messageId;
}

/** The report's Action value, read from the text itself so that it does not rest on the collector's reader. */
function reportAction(raw: string, messageId: string): string | null {
  // A quoted-printable part may break the Message-ID over two lines.
  const joined = raw.replace(/=\r?\n/g, '');
  return joined.includes(messageId) ? headerValue(joined, 'Action') : null;
}

function standinLines(caseId: string, standIn: StandIn): void {
  for (const session of standIn.sessions) {
    log(
      `notice: case=${caseId} standin mail_from=${session.mailFrom ?? '-'} ` +
        `rcpt=${session.rcpt.join(' | ') || '-'} data_bytes=${session.dataBytes}`
    );
  }
  if (standIn.sessions.length === 0) {
    log(`notice: case=${caseId} standin no connection`);
  }
}

async function sendOne(
  client: DeliveryClient,
  message: WireMessage,
  targetId?: string
): Promise<string> {
  try {
    await client.deliver(message, targetId, { checkedDomain: SENDER_DOMAIN });
    return 'ok';
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return `rejected(${text.replace(/\s+/g, ' ').slice(0, 200)})`;
  }
}

function messageFor(id: string, to: string): WireMessage {
  return {
    id,
    domain: to.split('@')[1] ?? '',
    emailId: null,
    from: `noreply@${SENDER_DOMAIN}`,
    to,
    subject: `delivery notice proof ${id}`,
    html: '<p>delivery notice proof</p>',
    text: 'delivery notice proof',
    headers: {},
    drainCount: 1,
  };
}

async function run(): Promise<number> {
  const state = await readJson<State>('state.json');
  // Written by the host runner after Stalwart's last restart: it makes a new certificate at each start.
  const pinnedPem = await readFile(`${STATE_DIR}/pinned.pem`, 'utf8');
  const imap: ImapTarget = {
    host: HOSTNAME,
    port: IMAP_PORT,
    user: RETURN_ADDRESS,
    pass: state.outcomesPassword,
    pinnedPem,
  };
  const mailbox = new Mailbox(imap);
  const verdict: Verdict = { failures: [] };

  // The collector's real client. Its transporter trusts only the pinned certificate.
  const transporterFactory: DeliveryClientOptions['transporterFactory'] = (options) =>
    nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: false,
      requireTLS: true,
      auth: { user: options.user, pass: options.pass },
      tls: { ca: [pinnedPem], checkServerIdentity: pinnedIdentityCheck(pinnedPem) },
    });
  const base = {
    host: HOSTNAME,
    port: SUBMISSION_PORT,
    secure: false,
    user: COLLECTOR_ADDRESS,
    pass: state.collectorPassword,
    transporterFactory,
  };
  const withNotices = createDeliveryClient({
    ...base,
    outcomes: { returnPaths: new Map([[SENDER_DOMAIN, RETURN_ADDRESS]]), messageIdKey: hex(32) },
  });
  const withoutNotices = createDeliveryClient(base);

  // Controls first: Stalwart and a stand-in must answer, so a later "unreachable" means something.
  const stalwartUp = await tcpReachable(STALWART_IP, SUBMISSION_PORT);
  const plain = await startStandIn('plain', STANDIN_PORTS.plain);
  const dsn = await startStandIn('dsn', STANDIN_PORTS.dsn);
  const refuse = await startStandIn('refuse', STANDIN_PORTS.refuse);
  const standinUp = await tcpReachable(RUNNER_IP, STANDIN_PORTS.plain);
  const defaultRoute = hasDefaultRoute();
  log(
    `isolation: stalwart_submission_reachable=${stalwartUp} standin_reachable=${standinUp} default_route=${defaultRoute ? 'yes' : 'no'}`
  );

  const cases: Array<{
    id: string;
    standIn: StandIn;
    receiver: string;
    standInKey: 'plain' | 'dsn' | 'refuse';
  }> = [
    { id: 'a', standIn: plain, receiver: RECEIVERS.plain, standInKey: 'plain' },
    { id: 'b', standIn: dsn, receiver: RECEIVERS.dsn, standInKey: 'dsn' },
    { id: 'c', standIn: refuse, receiver: RECEIVERS.refuse, standInKey: 'refuse' },
  ];

  const actions = new Map<string, string[]>();
  for (const testCase of cases) {
    const id = `case-${testCase.id}-${hex(6)}`;
    const message = messageFor(id, `probe@${testCase.receiver}`);
    const started = Date.now();
    const sent = await sendOne(withNotices, message, 'proof-spool');
    let matched: string | null = null;
    const unmatched: string[] = [];
    while (matched === null && Date.now() - started < WINDOW_MS) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      for (const raw of await mailbox.fresh()) {
        const action = reportAction(raw, id);
        if (action !== null) {
          actions.set(testCase.id, [...(actions.get(testCase.id) ?? []), action]);
        }
        if (ourNotice(raw, id)) {
          matched = raw;
        } else {
          unmatched.push(raw);
        }
      }
    }
    if (matched === null) {
      log(`notice: case=${testCase.id} sent=${sent} notice=none within ${WINDOW_MS / 1000}s`);
    } else {
      log(describeNotice(testCase.id, sent, matched, Date.now() - started));
    }
    if (matched !== null) {
      rawLines(testCase.id, matched);
    }
    for (const raw of unmatched) {
      log(describeNotice(`${testCase.id}-extra`, sent, raw, null));
      rawLines(`${testCase.id}-extra`, raw);
    }
    standinLines(testCase.id, testCase.standIn);
    log(
      `notice: case=${testCase.id} report_actions=${actions.get(testCase.id)?.join(',') ?? 'none'}`
    );
  }

  // Control: the same submission as case a, with no notice asked for. Any message in the window is a failure.
  const controlId = `control-${hex(6)}`;
  const sessionsBefore = plain.sessions.length;
  const controlSent = await sendOne(
    withoutNotices,
    messageFor(controlId, `probe@${RECEIVERS.plain}`)
  );
  await new Promise((resolve) => setTimeout(resolve, WINDOW_MS));
  const controlArrivals = await mailbox.fresh();
  for (const raw of controlArrivals) {
    log(describeNotice('d-control', controlSent, raw, null));
  }
  log(`notice: case=d control sent=${controlSent} arrivals_in_window=${controlArrivals.length}`);
  for (const session of plain.sessions.slice(sessionsBefore)) {
    log(
      `notice: case=d standin mail_from=${session.mailFrom ?? '-'} ` +
        `rcpt=${session.rcpt.join(' | ') || '-'} data_bytes=${session.dataBytes}`
    );
  }

  withNotices.close();
  withoutNotices.close();
  plain.close();
  dsn.close();
  refuse.close();

  // Assertions come only after every line above is printed.
  if (!stalwartUp) verdict.failures.push('control: the Stalwart submission port did not answer');
  if (!standinUp) verdict.failures.push('control: the stand-in did not answer');
  if (defaultRoute) verdict.failures.push('isolation: the runner has a default route');
  // "No notice" means something only when the message was handed over, or refused, at the stand-in.
  for (const [name, standIn] of [
    ['plain', plain],
    ['dsn', dsn],
  ] as const) {
    if (!standIn.sessions.some((session) => session.dataBytes > 0)) {
      verdict.failures.push(`delivery: the ${name} stand-in received no message`);
    }
  }
  if (!refuse.sessions.some((session) => session.rcpt.length > 0)) {
    verdict.failures.push('delivery: the refusing stand-in was never offered a recipient');
  }
  // Accepted at a next hop without DSN: the success report is this server's own to write.
  if (!(actions.get('a') ?? []).some((action) => action === 'delivered' || action === 'relayed')) {
    verdict.failures.push(
      'report: a message handed over to a receiver without DSN gave no success report'
    );
  }
  if (
    !dsn.sessions.some((session) => session.rcpt.some((line) => /NOTIFY=\S*SUCCESS/.test(line)))
  ) {
    verdict.failures.push(
      'report: the request for a success report did not reach the receiver that offers DSN'
    );
  }
  if (!(actions.get('c') ?? []).includes('failed')) {
    verdict.failures.push('report: a refused message gave no failure report');
  }
  if (controlSent !== 'ok')
    verdict.failures.push(`control: the control send was not accepted (${controlSent})`);
  if (controlArrivals.length !== 0) {
    verdict.failures.push(
      `control: ${controlArrivals.length} message(s) arrived with no notice requested`
    );
  }

  if (verdict.failures.length === 0) {
    log('proof: PASS (isolation, control and the three reports)');
    return 0;
  }
  for (const failure of verdict.failures) {
    log(`proof: FAIL ${failure}`);
  }
  return 1;
}

async function main(): Promise<number> {
  const phase = process.argv[2];
  if (phase === 'bootstrap') {
    await bootstrap();
    return 0;
  }
  if (phase === 'provision') {
    await provision();
    return 0;
  }
  if (phase === 'run') {
    return run();
  }
  log(`unknown phase: ${String(phase)}`);
  return 2;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // The stand-in servers may still be listening and would keep the process alive.
    process.stdout.write(
      `proof: error ${error instanceof Error ? error.message : String(error)}\n`,
      () => process.exit(1)
    );
  }
);
