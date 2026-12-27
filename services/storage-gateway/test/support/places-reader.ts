import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

// A stand-in picture reader with the reader's places: 2 files read at once, 4 waiting, then 503
// busy. Each file takes `serviceMs`. A file whose client has gone frees its place at once, as the
// reader does: it is no longer read, and a waiting one is no longer queued.

export const CLEAN_PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
export const READER_LANES = 2;
export const READER_WAITING = 4;

interface Job {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  timer?: ReturnType<typeof setTimeout>;
  done: boolean;
}

export interface PlacesReader {
  readonly path: string;
  /** Files answered with a read. */
  served(): number;
  close(): Promise<void>;
}

export function standInPlacesReader(path: string, serviceMs: number): Promise<PlacesReader> {
  let running: Job[] = [];
  const waiting: Job[] = [];
  let served = 0;
  const sockets = new Set<import('node:net').Socket>();

  const startNext = (): void => {
    while (running.length < READER_LANES && waiting.length > 0) {
      const job = waiting.shift();
      if (job !== undefined) begin(job);
    }
  };
  const begin = (job: Job): void => {
    running.push(job);
    job.timer = setTimeout(() => {
      running = running.filter((j) => j !== job);
      job.done = true;
      served += 1;
      job.res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      job.res.end(
        JSON.stringify({ result: 'read', fingerprints: [{ hash: CLEAN_PRINT, quality: 1 }] })
      );
      startNext();
    }, serviceMs);
  };

  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (running.length + waiting.length >= READER_LANES + READER_WAITING) {
        res.writeHead(503, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ result: 'busy' }));
        return;
      }
      const job: Job = { req, res, done: false };
      // The client has gone: its place is given back at once, running or waiting.
      res.on('close', () => {
        if (job.done || res.writableEnded) return;
        job.done = true;
        if (job.timer !== undefined) clearTimeout(job.timer);
        running = running.filter((j) => j !== job);
        const at = waiting.indexOf(job);
        if (at !== -1) waiting.splice(at, 1);
        startNext();
      });
      if (running.length < READER_LANES) begin(job);
      else waiting.push(job);
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(path, () =>
      resolve({
        path,
        served: () => served,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      })
    );
  });
}
