/**
 * A stand-in receiving server, written on node:net because it must control
 * its own EHLO answer: one behaviour advertises DSN (RFC 3461), the others
 * do not. It records what it was sent and does not send notices itself.
 *
 * Behaviours:
 *   plain   accepts every recipient, no DSN in EHLO
 *   dsn     accepts every recipient, advertises DSN in EHLO
 *   refuse  answers every RCPT with 550 5.1.1
 */
import { createServer, type Server, type Socket } from 'node:net';

export type Behaviour = 'plain' | 'dsn' | 'refuse';

export interface Session {
  mailFrom: string | null;
  rcpt: string[];
  /** The message as it was received, headers first. Read by the proof; never printed whole. */
  data: string;
  dataBytes: number;
}

export interface StandIn {
  readonly sessions: Session[];
  close(): void;
}

export function startStandIn(behaviour: Behaviour, port: number): Promise<StandIn> {
  const sessions: Session[] = [];
  const server: Server = createServer((socket) => serve(socket, behaviour, sessions));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      resolve({
        sessions,
        close: () => {
          server.close();
        },
      });
    });
  });
}

function serve(socket: Socket, behaviour: Behaviour, sessions: Session[]): void {
  const session: Session = { mailFrom: null, rcpt: [], data: '', dataBytes: 0 };
  sessions.push(session);
  let pending = '';
  let inData = false;
  let accepted = 0;
  let open = true;

  const reply = (line: string): void => {
    socket.write(`${line}\r\n`);
  };

  const ehlo = (): void => {
    const lines = ['standin.proof.test', '8BITMIME', 'PIPELINING', 'SIZE 10485760'];
    if (behaviour === 'dsn') {
      lines.push('DSN');
    }
    lines.forEach((text, index) => {
      reply(`250${index === lines.length - 1 ? ' ' : '-'}${text}`);
    });
  };

  const command = (line: string): void => {
    const verb = line.slice(0, 4).toUpperCase();
    if (verb === 'EHLO') {
      ehlo();
    } else if (verb === 'HELO') {
      reply('250 standin.proof.test');
    } else if (verb === 'MAIL') {
      session.mailFrom = line;
      reply('250 2.1.0 sender ok');
    } else if (verb === 'RCPT') {
      session.rcpt.push(line);
      if (behaviour === 'refuse') {
        const address = /<[^>]*>/.exec(line)?.[0] ?? '<>';
        reply(`550 5.1.1 ${address}: Recipient address rejected: user unknown`);
      } else {
        accepted += 1;
        reply('250 2.1.5 recipient ok');
      }
    } else if (verb === 'DATA') {
      if (accepted === 0) {
        reply('503 5.5.1 need a valid recipient first');
      } else {
        inData = true;
        reply('354 end data with a dot on its own line');
      }
    } else if (verb === 'RSET') {
      accepted = 0;
      reply('250 2.0.0 reset');
    } else if (verb === 'NOOP') {
      reply('250 2.0.0 ok');
    } else if (verb === 'QUIT') {
      reply('221 2.0.0 bye');
      open = false;
      socket.end();
    } else {
      reply('502 5.5.2 command not implemented');
    }
  };

  socket.setEncoding('utf8');
  socket.on('error', () => undefined);
  reply('220 standin.proof.test ESMTP ready');
  socket.on('data', (chunk: string) => {
    pending += chunk;
    while (open) {
      if (inData) {
        // The leading CRLF lets a lone "." on the first line match the terminator.
        const probe = `\r\n${pending}`;
        const at = probe.indexOf('\r\n.\r\n');
        if (at === -1) {
          return;
        }
        // Drops the artificial CRLF that the probe added in front.
        session.data = probe.slice(2, at);
        session.dataBytes = Buffer.byteLength(session.data);
        pending = probe.slice(at + 5);
        inData = false;
        accepted = 0;
        reply('250 2.0.0 queued');
        continue;
      }
      const end = pending.indexOf('\r\n');
      if (end === -1) {
        return;
      }
      const line = pending.slice(0, end);
      pending = pending.slice(end + 2);
      command(line);
    }
  });
}
