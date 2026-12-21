import type { OpenedPool } from '../dbConfig.js';
import { ServiceConfigError, readServiceConfig } from './config.js';
import { loadDocumentsGate } from './documentsGateLoader.js';
import { approvalSigningFrom } from './approvalWiring.js';
import { createService } from './service.js';
import { StateFileError } from './stateFile.js';
import { openDatabaseTenantSource } from './tenantSource.js';

/** Serves the provisioning API until the process is stopped. */
async function main(): Promise<void> {
  const write = (text: string): void => {
    process.stderr.write(`provisioning service: ${text}\n`);
  };
  let service;
  let config;
  let pool: OpenedPool | undefined;
  try {
    config = readServiceConfig(process.env);
    const documents = await loadDocumentsGate(process.env);
    // The database source is opened only when it is asked for, and a failure to open it stops the
    // service: it never starts on the register of demos instead.
    const opened =
      config.registerDatabase === undefined
        ? undefined
        : await openDatabaseTenantSource(config.registerDatabase);
    pool = opened?.pool;
    // Approval signing is off unless the switch is on; on, it needs the register (see approvalWiring.ts).
    // No demo id source exists yet (see approvalWiring.ts): signing on refuses to start.
    const approvalSigning = approvalSigningFrom(process.env, opened?.reader, undefined);
    service = createService({
      config,
      documents,
      ...(opened === undefined ? {} : { tenants: opened.source }),
      ...(approvalSigning === undefined ? {} : { approvalSigning }),
      onProblem: (code) => write(code),
      onError: (error) => write(error instanceof Error ? error.name : 'error'),
    });
  } catch (error) {
    if (error instanceof ServiceConfigError || error instanceof StateFileError) {
      write(error.message);
      process.exit(2);
    }
    throw error;
  }
  const { server } = service;
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;
    process.stdout.write(`provisioning service listening on ${config.host}:${String(port)}\n`);
  });
  const stop = (): void => {
    server.close(() => {
      void (pool?.close() ?? Promise.resolve()).finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
