import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServiceConfigError } from './config.js';
import { UNCONFIGURED_GATE, type DocumentsGate } from './documentsGate.js';

const VARIABLE = 'PROVISIONING_DOCUMENTS_GATE_MODULE';

type Environment = Readonly<Record<string, string | undefined>>;

function isGate(value: unknown): value is DocumentsGate {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { pending?: unknown }).pending === 'function'
  );
}

/**
 * The documents gate of a deployment, from the module `PROVISIONING_DOCUMENTS_GATE_MODULE`
 * names by absolute path. The module exports `createDocumentsGate(env)`, which
 * returns the gate (or a promise of it) and reads its own variables from `env`.
 * With the variable unset the service still starts, with a gate that refuses
 * every promotion by name (`documents-gate-not-configured`): a service that
 * cannot read acceptance must not approve a promotion, but it must not stop
 * serving everything else because a deployment has not set the variable yet.
 * A value that is set and wrong is a mistake, and refuses to start. Nothing
 * the module says is put in an error, so a path or a connection string cannot
 * reach a log.
 *
 * @throws ServiceConfigError
 */
export async function loadDocumentsGate(env: Environment): Promise<DocumentsGate> {
  const path = env[VARIABLE];
  if (path === undefined || path === '') return UNCONFIGURED_GATE;
  if (!isAbsolute(path)) throw new ServiceConfigError(`${VARIABLE} must be an absolute path`);
  let loaded: unknown;
  try {
    loaded = await import(pathToFileURL(path).href);
  } catch {
    throw new ServiceConfigError(`${VARIABLE} names a module that cannot be loaded`);
  }
  const create = (loaded as { createDocumentsGate?: unknown }).createDocumentsGate;
  if (typeof create !== 'function') {
    throw new ServiceConfigError(`${VARIABLE} names a module with no createDocumentsGate`);
  }
  let gate: unknown;
  try {
    gate = await (create as (env: Environment) => unknown)(env);
  } catch {
    throw new ServiceConfigError('the documents gate could not be made from its configuration');
  }
  if (!isGate(gate)) {
    throw new ServiceConfigError('createDocumentsGate did not return a documents gate');
  }
  return gate;
}
