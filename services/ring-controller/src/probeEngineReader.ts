import type { PlacementAddress } from './registerRingMembership.js';
import { RingAssignmentError } from './ringMembership.js';
import { SourceUnavailableError, type RunningEngineReader } from './registerRingMembership.js';

/**
 * The `RunningEngineReader` that asks a running site which database client it
 * uses, through the probe reader on the tenant's host. The probe reader serves
 * `GET /v1/sites/<uid>` and answers with a `databaseClient` field. The caller
 * supplies where each host is reached (host name to address), the probe port,
 * the locate function and the fetch: nothing here is a default address.
 *
 * It fails closed. A host not in the address map, a non-2xx reply, a transport
 * error or an answer that is not an object throws, so the tick holds. Only
 * `sqlite3`, `mysql` and `mysql2` are accepted. Errors name the refusal only,
 * never the tenant id, the address or the reply.
 */

/** The one part of a fetch response this reader reads. */
export interface ProbeResponse {
  readonly ok: boolean;
  json(): Promise<unknown>;
}

export type ProbeFetch = (url: string) => Promise<ProbeResponse>;

export interface ProbeEngineReaderOptions {
  readonly locate: (tenantId: string) => Promise<PlacementAddress>;
  /** Host short name to the address the probe reader is reached at. */
  readonly addresses: Readonly<Record<string, string>>;
  /** The probe reader's port on every host. */
  readonly port: number;
  readonly fetch: ProbeFetch;
}

/** The database clients a running site can report; anything else is refused. */
export const PROBE_CLIENTS: readonly string[] = Object.freeze(['sqlite3', 'mysql', 'mysql2']);

export function createProbeEngineReader(options: ProbeEngineReaderOptions): RunningEngineReader {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new RangeError('the probe reader port must be a whole number from 1 to 65535');
  }
  const hosts = new Map(Object.entries(options.addresses));
  return {
    async readDatabaseClient(tenantId: string): Promise<string> {
      const { host, uid } = await options.locate(tenantId);
      const address = hosts.get(host);
      if (address === undefined) {
        throw new SourceUnavailableError('engine-reader');
      }
      let response: ProbeResponse;
      try {
        response = await options.fetch(
          `http://${address}:${options.port}/v1/sites/${encodeURIComponent(String(uid))}`
        );
      } catch {
        throw new SourceUnavailableError('engine-reader');
      }
      if (!response.ok) {
        throw new SourceUnavailableError('engine-reader');
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new RingAssignmentError('the probe reader gave a reply that is not JSON');
      }
      const client =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>).databaseClient
          : undefined;
      if (typeof client !== 'string' || !PROBE_CLIENTS.includes(client)) {
        throw new RingAssignmentError('a running site reports a database client that is not known');
      }
      return client;
    },
  };
}
