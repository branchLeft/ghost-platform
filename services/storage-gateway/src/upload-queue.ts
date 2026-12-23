/**
 * The places that body-bearing uploads hold while they are received and
 * forwarded. A tenant at its own cap waits, in the order it arrived, for one
 * of its places to free; the wait is bounded in time and in how many may wait
 * for one tenant. The gateway-wide limit refuses at once and never queues.
 */

/**
 * How long a waiting upload may hold on for a place. The client has sent its
 * headers but not its body, so the client's own timeouts run while it waits:
 * this stays well inside the listener's whole-request timeout (300 s by
 * default) and below the usual client-side limits, and a refusal after it is
 * the same answer a tenant got before waiting existed.
 */
export const MAX_WAIT_MS = 10_000;

/**
 * Most uploads of one tenant that may wait at once. Each waiter holds a
 * connection, so this bounds what one tenant can keep open without a place.
 */
export const MAX_WAITING_PER_TENANT = 16;

export interface UploadQueueOptions {
  /** Most uploads in flight across all tenants. */
  readonly maxConcurrent: number;
  /** Most uploads in flight for one tenant. Never more than `maxConcurrent`. */
  readonly maxPerTenant: number;
  readonly maxWaitingPerTenant?: number;
  readonly maxWaitMs?: number;
}

/** A held place. Releasing it is idempotent. */
export interface Place {
  readonly granted: true;
  release(): void;
}

export interface Refused {
  readonly granted: false;
  /**
   * `tenant-upload-limit`: the tenant is at its cap and could not wait (or its
   * wait ran out). `upstream-throttled`: the gateway as a whole is full.
   * `abandoned`: the client went away while waiting.
   */
  readonly code: 'tenant-upload-limit' | 'upstream-throttled' | 'abandoned';
}

export interface QueueSnapshot {
  readonly inFlight: number;
  readonly tenants: ReadonlyMap<string, number>;
  readonly waiting: number;
}

export interface UploadQueue {
  /**
   * Takes a place now if one is free, or waits for one. A place freed while
   * others wait goes to the longest waiter whose tenant has room; the check
   * and the take happen together, with no await between them.
   */
  acquire(tenant: string, signal?: AbortSignal): Promise<Place | Refused>;
  snapshot(): QueueSnapshot;
}

interface Waiter {
  readonly tenant: string;
  readonly signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  settle(result: Place | Refused): void;
}

export function createUploadQueue(options: UploadQueueOptions): UploadQueue {
  const maxConcurrent = options.maxConcurrent;
  const maxPerTenant = Math.min(options.maxPerTenant, maxConcurrent);
  const maxWaiting = options.maxWaitingPerTenant ?? MAX_WAITING_PER_TENANT;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;

  let inFlight = 0;
  const byTenant = new Map<string, number>();
  /** Waiters in arrival order, across every tenant. */
  const waiters: Waiter[] = [];

  function take(tenant: string): Place {
    inFlight += 1;
    byTenant.set(tenant, (byTenant.get(tenant) ?? 0) + 1);
    let released = false;
    return {
      granted: true,
      release() {
        if (released) return;
        released = true;
        inFlight -= 1;
        const left = (byTenant.get(tenant) ?? 1) - 1;
        if (left > 0) byTenant.set(tenant, left);
        else byTenant.delete(tenant);
        drain();
      },
    };
  }

  function hasRoom(tenant: string): boolean {
    return inFlight < maxConcurrent && (byTenant.get(tenant) ?? 0) < maxPerTenant;
  }

  /** Grants freed places to the longest waiters that can take one. Synchronous. */
  function drain(): void {
    for (let i = 0; i < waiters.length;) {
      const waiter = waiters[i] as Waiter;
      if (hasRoom(waiter.tenant)) {
        waiters.splice(i, 1);
        detach(waiter);
        waiter.settle(take(waiter.tenant));
      } else {
        i += 1;
      }
    }
  }

  function detach(waiter: Waiter): void {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  function removeWaiter(waiter: Waiter): void {
    const at = waiters.indexOf(waiter);
    if (at !== -1) waiters.splice(at, 1);
    detach(waiter);
  }

  function waitingFor(tenant: string): number {
    let count = 0;
    for (const w of waiters) if (w.tenant === tenant) count += 1;
    return count;
  }

  return {
    acquire(tenant, signal) {
      // Checked and taken with no await between, or two uploads could both pass.
      if ((byTenant.get(tenant) ?? 0) < maxPerTenant) {
        if (inFlight >= maxConcurrent) {
          return Promise.resolve({ granted: false, code: 'upstream-throttled' });
        }
        return Promise.resolve(take(tenant));
      }
      if (waitingFor(tenant) >= maxWaiting) {
        return Promise.resolve({ granted: false, code: 'tenant-upload-limit' });
      }
      if (signal?.aborted) return Promise.resolve({ granted: false, code: 'abandoned' });

      return new Promise<Place | Refused>((resolve) => {
        const waiter: Waiter = {
          tenant,
          signal,
          onAbort: undefined,
          timer: undefined,
          settle: resolve,
        };
        const finish = (code: Refused['code']): void => {
          removeWaiter(waiter);
          resolve({ granted: false, code });
        };
        waiter.timer = setTimeout(() => finish('tenant-upload-limit'), maxWaitMs);
        if (signal !== undefined) {
          const onAbort = (): void => finish('abandoned');
          waiter.onAbort = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
        }
        waiters.push(waiter);
      });
    },
    snapshot() {
      return { inFlight, tenants: new Map(byTenant), waiting: waiters.length };
    },
  };
}
