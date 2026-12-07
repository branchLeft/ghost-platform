/**
 * Entry point of the test mail sink's read process: environment, listen and
 * signal handling only. The route is `testMailSinkServer.ts`; the store is
 * `testMailSinkFiles.ts`. Excluded from coverage, as `server.ts` is.
 */
import { createSinkReadServer, parseSinkReaderEnv, readTokenFile } from './testMailSinkServer.js';
import { FileMailSink } from './testMailSinkFiles.js';

const config = parseSinkReaderEnv(process.env);
const log = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const server = createSinkReadServer({
  store: new FileMailSink(config.dir, Date.now),
  readToken: () => readTokenFile(config.tokenFile),
  log,
});

server.listen(config.port, config.host, () => {
  log('sink-read: listening');
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
