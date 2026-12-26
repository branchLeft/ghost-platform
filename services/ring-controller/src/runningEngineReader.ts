import { RingAssignmentError } from './ringMembership.js';
import { SourceUnavailableError, type RunningEngineReader } from './registerRingMembership.js';

/**
 * The running-site engine reader: the `RunningEngineReader` a host builds from
 * a transport that asks one tenant's running site which database client it
 * uses. The transport (the site's own sidecar, reached on the host) is supplied
 * by the caller; this module owns only the checks around it.
 *
 * It fails closed. A transport that throws means the site did not answer, so
 * the reader throws `SourceUnavailableError` and the tick holds; it never
 * guesses a client. A reply that is not a non-empty string is refused. The tenant
 * id is checked to be a plain id before the transport is asked, so a transport
 * that builds a URL from it cannot be steered by a crafted id. Errors name the
 * refusal only: never the tenant id, never the reply.
 */

/** Asks one tenant's running site for its reported database client. Throws when the site does not answer. */
export type SiteClientTransport = (tenantId: string) => Promise<unknown>;

/** A plain id is a non-empty run of safe characters that is not all dots: `.` and `..` are path segments, not ids. */
const isPlainId = (value: string): boolean =>
  value.trim() !== '' &&
  value === value.trim() &&
  /^[A-Za-z0-9._-]+$/.test(value) &&
  !/^\.+$/.test(value);

export function createRunningEngineReader(transport: SiteClientTransport): RunningEngineReader {
  return {
    async readDatabaseClient(tenantId: string): Promise<string> {
      if (!isPlainId(tenantId)) {
        throw new RingAssignmentError('a tenant id is not a plain id, so the site is not asked');
      }
      let reply: unknown;
      try {
        reply = await transport(tenantId);
      } catch {
        throw new SourceUnavailableError('engine-reader');
      }
      if (typeof reply !== 'string' || reply === '') {
        throw new RingAssignmentError('a running site gave a database client that is not a string');
      }
      return reply;
    },
  };
}
