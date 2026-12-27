import express from 'express';
import type { Server } from 'node:http';

export interface QueuedMessage {
  id: string;
  domain: string;
  emailId: string | null;
  from: string;
  to: string;
  toName?: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers: Record<string, string>;
}

interface HeldRow extends QueuedMessage {
  drainCount: number;
  state: 'queued' | 'held';
  /** When a held row may be offered again, in ms since the epoch. */
  heldUntil: number;
}

export interface FakeShimOptions {
  /**
   * How long a claimed row stays held before it is offered again, like the real
   * spool's lease. Unset, only `simulateLostAck()` offers it again. Set it in a
   * test that queues mail around a stop: a poll the stop has aborted can still
   * claim a row. See ../../README.md#fakeshimserver-fakeshimserver.
   */
  leaseMs?: number;
}

/**
 * A real local HTTP server implementing the same wire contract as
 * `services/mailgun-shim/src/routes/drain.ts`, exercised over a real
 * socket rather than imported from the shim itself.
 * See ../../README.md#fakeshimserver-fakeshimserver.
 */
export class FakeShimServer {
  private rows = new Map<string, HeldRow>();
  private server: Server | undefined;
  readonly drainRequests: number[] = [];
  readonly ackRequests: Array<{ id: string; drainCount: number }[]> = [];
  /** Every claim the spool hands out, in order: the message id and its drain count. */
  readonly offers: Array<{ id: string; drainCount: number }> = [];
  /** Every POST /drain/outcomes body's list, in order. */
  readonly outcomeRequests: Array<Array<Record<string, unknown>>> = [];
  /** Off by default, like the real shim: POST /drain/outcomes then answers 404. */
  outcomesEnabled = false;
  /** Outcome ids answered as `unknown`, as the real spool does for a report that beat the ack. */
  readonly unknownOutcomeIds = new Set<string>();

  constructor(
    private readonly drainToken: string,
    private readonly options: FakeShimOptions = {}
  ) {}

  enqueue(message: QueuedMessage): void {
    this.rows.set(message.id, { ...message, drainCount: 0, state: 'queued', heldUntil: 0 });
  }

  /** Forces every currently-held row back to queued, so its next claim carries a higher drainCount, as if its lease had lapsed with no ack received. */
  simulateLostAck(): void {
    for (const row of this.rows.values()) {
      if (row.state === 'held') {
        row.state = 'queued';
      }
    }
  }

  /** `port` defaults to 0 (an OS-assigned free port); pass a fixed one only when a test needs to name it ahead of time, e.g. to match a descriptor's configured shim port. */
  async listen(port = 0): Promise<string> {
    const app = express();
    app.disable('x-powered-by');

    const requireAuth = (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ): void => {
      const header = req.headers.authorization;
      if (header !== `Bearer ${this.drainToken}`) {
        res.status(401).json({ message: 'Unauthorized' });
        return;
      }
      next();
    };

    app.get('/drain', requireAuth, (_req, res) => {
      this.drainRequests.push(Date.now());
      const messages = [];
      const now = Date.now();
      for (const row of this.rows.values()) {
        if (row.state === 'queued' || row.heldUntil <= now) {
          row.state = 'held';
          row.heldUntil = now + (this.options.leaseMs ?? Infinity);
          // Per row, like the real spool: the first claim is 1, a re-offer is higher.
          row.drainCount += 1;
          const { state, heldUntil, ...wire } = row;
          void state;
          void heldUntil;
          this.offers.push({ id: row.id, drainCount: row.drainCount });
          messages.push(wire);
        }
      }
      res.status(200).json({ messages });
    });

    app.post('/drain/ack', requireAuth, express.json(), (req, res) => {
      const acks = (req.body as { acks: Array<{ id: string; drainCount: number }> }).acks;
      this.ackRequests.push(acks);
      const acked: string[] = [];
      const alreadyHandled: string[] = [];
      const unknown: string[] = [];
      for (const ack of acks) {
        const row = this.rows.get(ack.id);
        if (!row) {
          unknown.push(ack.id);
        } else if (row.state === 'held' && row.drainCount === ack.drainCount) {
          this.rows.delete(ack.id);
          acked.push(ack.id);
        } else if (!this.rows.has(ack.id)) {
          alreadyHandled.push(ack.id);
        } else {
          unknown.push(ack.id);
        }
      }
      res.status(200).json({ acked, alreadyHandled, unknown });
    });

    app.post('/drain/outcomes', requireAuth, express.json(), (req, res) => {
      if (!this.outcomesEnabled) {
        res.status(404).json({ message: 'Not found' });
        return;
      }
      const outcomes = (req.body as { outcomes: Array<Record<string, unknown>> }).outcomes;
      this.outcomeRequests.push(outcomes);
      const ids = outcomes.map((o) => o.id as string);
      res.status(200).json({
        recorded: ids.filter((id) => !this.unknownOutcomeIds.has(id)),
        alreadyHandled: [],
        unknown: ids.filter((id) => this.unknownOutcomeIds.has(id)),
      });
    });

    return new Promise((resolve, reject) => {
      const server = app.listen(port, '127.0.0.1', () => {
        this.server = server;
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('failed to bind fake shim server'));
          return;
        }
        resolve(`http://127.0.0.1:${address.port}`);
      });
      server.on('error', reject);
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
  }
}
