import { createServer as createNetServer } from 'node:net';
import { SMTPServer, type SMTPServerSession } from 'smtp-server';
import nodemailer from 'nodemailer';
import { createMailServer, createSpoolSender, newCounters, type Counters } from '../src/smtp.js';
import { SETTINGS_SQL, STAFF_SQL, type Db } from '../src/store.js';
import type { VerdictLine } from '../src/log.js';
import { SENDER, SITE } from './fixtures.js';

type RequestInit = NonNullable<Parameters<typeof fetch>[1]>;

const MAIL_KEYS = ['mailgun_api_key', 'mailgun_domain', 'mailgun_base_url'];

/** A stand-in for the two tables the helper reads; `down` makes every read fail, as a lost connection would. */
export class FakeDb implements Db {
  settings: Record<string, string>;
  users: string[];
  down: boolean;
  seen: string[] = [];

  constructor(o: { settings?: Record<string, string>; users?: string[]; down?: boolean }) {
    this.settings = o.settings ?? {};
    this.users = o.users ?? [];
    this.down = o.down ?? false;
  }

  async close(): Promise<void> {}

  abort(): void {}

  async query(
    sql: string,
    params: readonly unknown[]
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    this.seen.push(sql);
    if (this.down) throw new Error('connect ECONNREFUSED 10.0.0.1:3306');
    if (sql === SETTINGS_SQL) {
      return Object.entries(this.settings)
        .filter(([key]) => MAIL_KEYS.includes(key))
        .map(([key, value]) => ({ key, value }));
    }
    if (sql === STAFF_SQL) {
      const want = String(params[0]);
      return this.users.filter((u) => u.toLowerCase() === want).map((email) => ({ email }));
    }
    throw new Error('unexpected SQL in test');
  }
}

export type MailgunMode = 'ok' | 'unauthorized' | 'down' | 'silence' | 'redirect';

/** Stands in for api.mailgun.net; records every request it is given. */
export class FakeMailgun {
  mode: MailgunMode = 'ok';
  calls: Array<{ url: string; auth: string | null; form: Record<string, string> }> = [];

  fetch = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const form: Record<string, string> = {};
    const body = init?.body;
    if (body instanceof FormData) {
      for (const [k, v] of body.entries()) form[k] = String(v);
    }
    this.calls.push({
      url: String(url),
      auth: new Headers(init?.headers).get('authorization'),
      form,
    });
    switch (this.mode) {
      case 'ok':
        return new Response('{"id":"<x@mg.example.test>"}', { status: 200 });
      case 'unauthorized':
        return new Response('SECRETBODY invalid key', { status: 401 });
      case 'down':
        return new Response('SECRETBODY busy', { status: 503 });
      case 'redirect':
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.test/' },
        });
      case 'silence':
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        });
    }
  }) as typeof fetch;
}

export type SpoolMode = 'ok' | 'reject' | 'defer' | 'hang';

/** A fake spool: a real SMTP server that records what it is given and answers as told. */
export class FakeSpool {
  mode: SpoolMode = 'ok';
  records: Array<{ from: string | false; to: string[]; raw: string }> = [];
  server: SMTPServer;
  port = 0;

  constructor() {
    this.server = new SMTPServer({
      authOptional: true,
      disabledCommands: ['AUTH'],
      logger: false,
      onData: (stream, session: SMTPServerSession, callback) => {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => {
          this.records.push({
            from: session.envelope.mailFrom ? session.envelope.mailFrom.address : false,
            to: session.envelope.rcptTo.map((r) => r.address),
            raw: Buffer.concat(chunks).toString('utf8'),
          });
          if (this.mode === 'hang') return;
          if (this.mode === 'reject') return callback(withCode(new Error('spool refuses'), 550));
          if (this.mode === 'defer') return callback(withCode(new Error('spool busy'), 451));
          callback(null, 'queued');
        });
      },
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.port = (this.server.server.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

function withCode(err: Error, code: number): Error {
  return Object.assign(err, { responseCode: code });
}

/** A port with nothing listening on it: a spool that is down. */
export async function closedPort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

export interface SendResult {
  accepted: boolean;
  code?: number;
  response: string;
}

export interface HelperOptions {
  db?: FakeDb;
  spool?: SpoolMode | 'down';
  mailgun?: MailgunMode;
  budgetMs?: number;
  maxMessageBytes?: number;
  maxSessions?: number;
  siteUrl?: string;
  senderAddress?: string;
}

export interface Helper {
  db: FakeDb;
  spool: FakeSpool;
  mailgun: FakeMailgun;
  counters: Counters;
  logs: string[];
  send(from: string, rcpts: string[], raw: string): Promise<SendResult>;
  close(): Promise<void>;
}

export async function startHelper(o: HelperOptions = {}): Promise<Helper> {
  const db = o.db ?? new FakeDb({});
  const spool = new FakeSpool();
  await spool.start();
  spool.mode = o.spool === 'down' ? 'ok' : (o.spool ?? 'ok');
  const spoolPort = o.spool === 'down' ? await closedPort() : spool.port;
  const mailgun = new FakeMailgun();
  if (o.mailgun) mailgun.mode = o.mailgun;
  const counters = newCounters();
  const logs: string[] = [];
  const log = (line: VerdictLine) => logs.push(JSON.stringify(line));

  const server = createMailServer({
    siteUrl: o.siteUrl ?? SITE,
    senderAddress: o.senderAddress ?? SENDER,
    budgetMs: o.budgetMs ?? 4000,
    maxMessageBytes: o.maxMessageBytes ?? 262144,
    maxSessions: o.maxSessions ?? 16,
    openDb: () => db,
    spool: createSpoolSender({ host: '127.0.0.1', port: spoolPort }),
    fetch: mailgun.fetch,
    log,
    counters,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.server.address() as { port: number }).port;
  const client = nodemailer.createTransport({
    host: '127.0.0.1',
    port,
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  return {
    db,
    spool,
    mailgun,
    counters,
    logs,
    async send(from, rcpts, raw) {
      try {
        await client.sendMail({ envelope: { from, to: rcpts }, raw });
        return { accepted: true, response: '' };
      } catch (err) {
        const e = err as { responseCode?: number; response?: string; message?: string };
        return { accepted: false, code: e.responseCode, response: e.response ?? e.message ?? '' };
      }
    },
    async close() {
      client.close();
      await new Promise<void>((r) => server.close(() => r()));
      await spool.stop();
    },
  };
}
