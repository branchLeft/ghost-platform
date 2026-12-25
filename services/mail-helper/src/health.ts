import { createServer, type Server } from 'node:http';
import type { Counters } from './smtp.js';

/** GET /healthz answers 200 with the counts. Nothing else is served. */
export function createHealthServer(counters: Counters): Server {
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', counts: { ...counters } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}
