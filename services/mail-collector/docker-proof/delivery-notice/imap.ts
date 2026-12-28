/**
 * A minimal IMAP reader over implicit TLS: log in, select INBOX, list UIDs,
 * fetch one whole message. Hand-written so the proof adds no dependency.
 */
import { connect, type TLSSocket } from 'node:tls';
import { pinnedIdentityCheck } from './pin.js';

export interface ImapTarget {
  host: string;
  port: number;
  user: string;
  pass: string;
  /** The pinned certificate, PEM. */
  pinnedPem: string;
}

interface ImapResponse {
  untagged: string[];
  literal: Buffer | null;
}

export class ImapSession {
  private buffer: Buffer = Buffer.alloc(0);
  private wakers: Array<() => void> = [];
  private ended = false;
  private tagNumber = 0;

  private constructor(private readonly socket: TLSSocket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake();
    });
    const finish = (): void => {
      this.ended = true;
      this.wake();
    };
    socket.on('close', finish);
    socket.on('error', finish);
  }

  static open(target: ImapTarget): Promise<ImapSession> {
    return new Promise((resolve, reject) => {
      const socket = connect({
        host: target.host,
        port: target.port,
        ca: [target.pinnedPem],
        checkServerIdentity: pinnedIdentityCheck(target.pinnedPem),
      });
      socket.once('secureConnect', () => {
        const session = new ImapSession(socket);
        session
          .readLine()
          .then(() => resolve(session))
          .catch(reject);
      });
      socket.once('error', reject);
    });
  }

  async login(user: string, pass: string): Promise<void> {
    // The password is sent on the wire only; a failed login reports the server's status line, never this text.
    await this.command(`LOGIN "${user}" "${pass}"`, 'LOGIN');
  }

  /** Opens INBOX read-only: the proof only lists and peeks, and never changes the mailbox. */
  async selectInbox(): Promise<void> {
    await this.command('EXAMINE INBOX', 'EXAMINE');
  }

  async uids(): Promise<number[]> {
    const response = await this.command('UID SEARCH ALL', 'SEARCH');
    const line = response.untagged.find((text) => text.startsWith('* SEARCH'));
    if (line === undefined) {
      return [];
    }
    return line
      .slice('* SEARCH'.length)
      .trim()
      .split(/\s+/)
      .filter((value) => value !== '')
      .map(Number);
  }

  async fetchMessage(uid: number): Promise<Buffer> {
    const response = await this.command(`UID FETCH ${uid} BODY.PEEK[]`, 'FETCH');
    if (response.literal === null) {
      throw new Error(`UID ${uid} came back with no body`);
    }
    return response.literal;
  }

  async close(): Promise<void> {
    try {
      await this.command('LOGOUT', 'LOGOUT');
    } finally {
      this.socket.end();
    }
  }

  private async command(text: string, label: string): Promise<ImapResponse> {
    this.tagNumber += 1;
    const tag = `P${this.tagNumber}`;
    this.socket.write(`${tag} ${text}\r\n`);
    const untagged: string[] = [];
    let literal: Buffer | null = null;
    for (;;) {
      const line = await this.readLine();
      const literalSize = /\{(\d+)\}$/.exec(line);
      if (literalSize !== null) {
        literal = await this.readBytes(Number(literalSize[1]));
        continue;
      }
      if (line.startsWith(`${tag} `)) {
        const status = line.slice(tag.length + 1).split(' ')[0];
        if (status !== 'OK') {
          throw new Error(`IMAP ${label} did not succeed: ${line}`);
        }
        return { untagged, literal };
      }
      untagged.push(line);
    }
  }

  private async readLine(): Promise<string> {
    await this.waitFor(() => this.buffer.includes('\r\n'));
    const end = this.buffer.indexOf('\r\n');
    const line = this.buffer.subarray(0, end).toString('utf8');
    this.buffer = this.buffer.subarray(end + 2);
    return line;
  }

  private async readBytes(size: number): Promise<Buffer> {
    await this.waitFor(() => this.buffer.length >= size);
    const bytes = Buffer.from(this.buffer.subarray(0, size));
    this.buffer = this.buffer.subarray(size);
    return bytes;
  }

  private async waitFor(ready: () => boolean): Promise<void> {
    while (!ready()) {
      if (this.ended) {
        throw new Error('the IMAP connection closed');
      }
      await new Promise<void>((resolve) => this.wakers.push(resolve));
    }
  }

  private wake(): void {
    const wakers = this.wakers;
    this.wakers = [];
    for (const wake of wakers) {
      wake();
    }
  }
}
