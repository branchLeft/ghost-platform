import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';

// Stand-ins for the two programs the gateway asks, each on a real Unix socket
// and speaking the contract. Neither decodes anything: the test decides each answer.

/** What the stand-in reader does for one request. */
export type ReaderStep =
  | { readonly kind: 'answer'; readonly status: number; readonly body: unknown }
  | {
      readonly kind: 'raw';
      readonly status: number;
      readonly text: string;
      readonly declaredLength?: number;
    }
  | { readonly kind: 'hang' }
  | { readonly kind: 'delay'; readonly ms: number; readonly then: ReaderStep };

export interface StandInReader {
  readonly path: string;
  /** How many requests arrived, and the byte length of each body. */
  readonly bodies: number[];
  close(): Promise<void>;
}

export async function startStandInReader(
  path: string,
  script: (request: number, body: Buffer) => ReaderStep
): Promise<StandInReader> {
  const bodies: number[] = [];
  const pending = new Set<() => void>();
  const sockets = new Set<Socket>();
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      bodies.push(body.length);
      const run = (step: ReaderStep): void => {
        if (step.kind === 'answer') {
          res.writeHead(step.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(step.body));
        } else if (step.kind === 'raw') {
          const text = step.text;
          res.writeHead(step.status, {
            'content-type': 'application/json',
            'content-length': step.declaredLength ?? Buffer.byteLength(text),
          });
          res.write(text);
          if (step.declaredLength === undefined) res.end();
          else res.destroy();
        } else if (step.kind === 'hang') {
          pending.add(() => res.destroy());
        } else {
          const timer = setTimeout(() => run(step.then), step.ms);
          pending.add(() => clearTimeout(timer));
        }
      };
      run(script(bodies.length, body));
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return {
    path,
    bodies,
    close: async () => {
      for (const cancel of pending) cancel();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type SafetyVerdict = 'clean' | 'listed' | 'hang' | 'garbage';

export interface StandInSafety {
  readonly path: string;
  /** The frame count of each question, in the order asked. */
  readonly questions: number[];
  close(): Promise<void>;
}

/** The safety service's answer to a question, decided by the test from the question's frames. */
export async function startStandInSafety(
  path: string,
  verdict: (frames: number, question: number) => SafetyVerdict
): Promise<StandInSafety> {
  const questions: number[] = [];
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffered = '';
    socket.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      const question = JSON.parse(buffered.slice(0, newline)) as {
        request: string;
        frames: unknown[];
      };
      const index = questions.length;
      questions.push(question.frames.length);
      const outcome = verdict(question.frames.length, index);
      if (outcome === 'hang') return;
      if (outcome === 'garbage') return void socket.end('not an answer\n');
      const answer =
        outcome === 'clean'
          ? { v: 1, request: question.request, answer: 'clean' }
          : { v: 1, request: question.request, answer: 'listed' };
      socket.end(`${JSON.stringify(answer)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return {
    path,
    questions,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
