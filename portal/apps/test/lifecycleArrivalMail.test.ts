import { describe, expect, it } from 'vitest';
import { createSendArrival } from 'ghost-platform-broker/demo-arrival';
import { assertOwnerDueDiligenceEmail } from 'ghost-platform-broker/owner-due-diligence';
import { createTrialArrivalSender } from '../src/lifecycle/arrivalMail.js';
import { createOwnerMailer, type OwnerMailerOptions } from '../src/lifecycle/ownerMailer.js';
import { trialReadyEmail } from '../src/lifecycle/trialEmails.js';
import { parseAcceptance } from '../src/shell/acceptance.js';
import { FAKE_SENDER } from './supportHarness.js';
import { harnessOptions, mailerOptions, newCertificate } from './supportSmtpScenarios.js';
import { startSmtpHarness, type SmtpHarness } from './supportSmtpServer.js';

type Arrival = Parameters<ReturnType<typeof createSendArrival>>[0];

const cert = newCertificate();
const OWNER = 'owner@example.org';
const PROSPECT = 'prospect@example.com';
const INVALID = 'journey-test@example.invalid';
const PASSPHRASE = 'plum-river-ladder-47';
const DEMO_ZONE = 'demo.example.org';
const HOSTNAME = 'k7m-vale-bright';
const SITE = `https://${HOSTNAME}.${DEMO_ZONE}`;
const LIST_NAMES = {
  who: 'LIFECYCLE_ARRIVAL_ACCOUNTS',
  listFile: 'LIFECYCLE_ARRIVAL_ACCOUNT_LIST_FILE',
};

const TRIAL_PAGE = 'https://start.example.org/trial';
const ENDS = new Date('2026-12-14T00:00:00.000Z');
/** What the prospect is meant to receive: the merged email, filled with this arrival's values. */
const MEANT = trialReadyEmail({
  siteUrl: SITE,
  passphrase: PASSPHRASE,
  endsAt: ENDS,
  trialPageUrl: TRIAL_PAGE,
});

function arrival(address: string): Arrival {
  return {
    address,
    hostname: HOSTNAME,
    slot: '3' as Arrival['slot'],
    passphrase: PASSPHRASE,
    expiresAt: ENDS,
  };
}

/** The decoded body of the first part of one content type, looking into multipart parts. */
function partOf(raw: string, type: string): string | undefined {
  const text = raw.replace(/\r\n/g, '\n');
  const split = text.indexOf('\n\n');
  const headers = text.slice(0, split).replace(/\n[ \t]+/g, ' ');
  const body = text.slice(split + 2);
  const boundary = /boundary="?([^";\n]+)"?/i.exec(headers)?.[1];
  if (boundary !== undefined) {
    const parts = body.split(`--${boundary}`).slice(1, -1);
    return parts.map((part) => partOf(part.replace(/^\n/, ''), type)).find((found) => found);
  }
  if (!new RegExp(`^Content-Type:\\s*${type}`, 'im').test(headers)) return undefined;
  const encoding = /^Content-Transfer-Encoding:\s*(\S+)/im.exec(headers)?.[1]?.toLowerCase();
  if (encoding === 'base64') {
    return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  if (encoding === 'quoted-printable') {
    const bytes = body
      .replace(/=\n/g, '')
      .replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return body;
}

function optionsFor(port: number): OwnerMailerOptions {
  return { ...mailerOptions(port, cert), sender: FAKE_SENDER };
}

interface Rig {
  readonly logs: string[];
  readonly ownerCopies: { to: string; text: string }[];
  readonly sinkPuts: string[];
  readonly send: (arrival: Arrival) => Promise<void>;
}

/** The production wiring: owner copy to a recorder, the prospect's mail through the SMTP server. */
function rig(port: number, accepts: ((address: string) => boolean) | undefined): Rig {
  const logs: string[] = [];
  const ownerCopies: { to: string; text: string }[] = [];
  const sinkPuts: string[] = [];
  const sink = {
    put(address: string): 'stored' {
      sinkPuts.push(address);
      return 'stored';
    },
    take: (): never[] => [],
  };
  const send = createSendArrival({
    sink,
    ownerCopy: {
      ownerEmail: assertOwnerDueDiligenceEmail(OWNER),
      log: (line) => logs.push(line),
      mailer: {
        send: async (mail) => {
          ownerCopies.push({ to: mail.to, text: mail.text });
        },
      },
    },
    sendToProspect: createTrialArrivalSender({
      mailer: createOwnerMailer(optionsFor(port)),
      demoZone: DEMO_ZONE,
      trialPageUrl: TRIAL_PAGE,
    }),
    ...(accepts === undefined ? {} : { acceptsProspect: accepts }),
    log: (line) => logs.push(line),
  });
  return { logs, ownerCopies, sinkPuts, send };
}

/** Nothing in a log line names the prospect's address or the passphrase. */
function expectNoSecretInLogs(logs: readonly string[]): void {
  for (const line of logs) {
    expect(line).not.toContain(PASSPHRASE);
    expect(line).not.toContain(PROSPECT);
    expect(line).not.toContain('example.com');
  }
}

async function outcomeOf(promise: Promise<void>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error
  );
}

describe('a listed address over the SMTP harness', () => {
  it('gets exactly one mail, to that address alone: the designed email and its plain text', async () => {
    const server: SmtpHarness = await startSmtpHarness(harnessOptions(cert));
    try {
      const accepts = parseAcceptance(
        { [LIST_NAMES.who]: 'listed', [LIST_NAMES.listFile]: '/run/lifecycle/list' },
        () => `${PROSPECT.toUpperCase()}\n`,
        LIST_NAMES
      );
      const { send, logs, ownerCopies, sinkPuts } = rig(server.port, accepts);
      await send(arrival(PROSPECT));
      expect(server.delivered).toHaveLength(1);
      const [message] = server.delivered;
      expect(message?.to).toEqual([PROSPECT]);
      const raw = message?.raw ?? '';
      expect(raw).toContain(`Subject: ${MEANT.subject}`);
      expect(partOf(raw, 'text/plain')?.replace(/\n+$/, '')).toBe(MEANT.text);
      expect(partOf(raw, 'text/html')?.replace(/\n+$/, '')).toBe(MEANT.html);
      expect(raw).toContain(`Content-ID: <${MEANT.attachments[0]?.contentId}>`);
      // The owner's copy is its own mail to the owner, never to the prospect.
      expect(ownerCopies.map((copy) => copy.to)).toEqual([OWNER]);
      expect(sinkPuts).toEqual([]);
      expectNoSecretInLogs(logs);
    } finally {
      await server.close();
    }
  });
});

describe('an unlisted address', () => {
  it('gets no mail and no owner copy', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    try {
      const accepts = parseAcceptance(
        { [LIST_NAMES.who]: 'listed', [LIST_NAMES.listFile]: '/run/lifecycle/list' },
        () => 'someone-else@example.net\n',
        LIST_NAMES
      );
      const { send, logs, ownerCopies } = rig(server.port, accepts);
      const failure = await outcomeOf(send(arrival(PROSPECT)));
      expect((failure as { reason?: string }).reason).toBe('not-accepted');
      expect(server.delivered).toHaveLength(0);
      expect(ownerCopies).toEqual([]);
      expectNoSecretInLogs(logs);
    } finally {
      await server.close();
    }
  });

  it('is refused when nobody is accepted at all, with no owner copy', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    try {
      const { send, ownerCopies } = rig(server.port, undefined);
      const failure = await outcomeOf(send(arrival(PROSPECT)));
      expect((failure as { reason?: string }).reason).toBe('not-accepted');
      expect(server.delivered).toHaveLength(0);
      expect(ownerCopies).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe('a .invalid address under everyone', () => {
  it('goes only to the sink: the SMTP server receives nothing for it', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    try {
      const accepts = parseAcceptance({ [LIST_NAMES.who]: 'everyone' }, () => '', LIST_NAMES);
      const { send, logs, sinkPuts } = rig(server.port, accepts);
      await send(arrival(INVALID));
      expect(server.delivered).toHaveLength(0);
      expect(sinkPuts).toEqual([INVALID, INVALID]);
      expectNoSecretInLogs(logs);
    } finally {
      await server.close();
    }
  });
});

describe('a failed send', () => {
  it('a connection that cannot be made makes the arrival throw, and no address or passphrase reaches a log line', async () => {
    // Stop the server first: the port then refuses the connection.
    const server = await startSmtpHarness(harnessOptions(cert));
    await server.close();
    const accepts = parseAcceptance({ [LIST_NAMES.who]: 'everyone' }, () => '', LIST_NAMES);
    const { send, logs, ownerCopies } = rig(server.port, accepts);
    await expect(send(arrival(PROSPECT))).rejects.toThrow();
    expect(ownerCopies.map((copy) => copy.to)).toEqual([OWNER]);
    expectNoSecretInLogs(logs);
  });

  it('a mail server that refuses the recipient makes the arrival throw, and no address or passphrase reaches a log line', async () => {
    const server = await startSmtpHarness(harnessOptions(cert, { rcptRejectCode: 550 }));
    try {
      const accepts = parseAcceptance({ [LIST_NAMES.who]: 'everyone' }, () => '', LIST_NAMES);
      const { send, logs } = rig(server.port, accepts);
      await expect(send(arrival(PROSPECT))).rejects.toThrow();
      expectNoSecretInLogs(logs);
    } finally {
      await server.close();
    }
  });
});
