/**
 * The places that body-bearing uploads hold while they are received and
 * forwarded. An upload waits when its tenant is at its own cap or the
 * gateway-wide limit is full; the wait is bounded in time and in how many may
 * wait for one tenant. A freed place goes to the waiting tenant holding the
 * fewest, and to the oldest among equals.
 */

/**
 * How long a waiting upload may hold on for a place, and how long a body may
 * wait for spool room (see `SPOOL_WAIT_MS` in body.ts). One minute: long
 * enough that an upload behind eight busy places gets one when a place frees
 * in the normal course, and well inside the listener's whole-request timeout
 * (300 s by default). A wait that runs out is the same retryable 503 SlowDown
 * a tenant got before waiting existed, never a dropped connection.
 */
export const MAX_WAIT_MS = 60_000;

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
  /** True when the request queued for this place before it was granted. */
  readonly waited: boolean;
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
  /** What the wait ends with when it runs out or the client goes: the tenant's cap, or the gateway's. */
  readonly refusedAs: 'tenant-upload-limit' | 'upstream-throttled';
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

  function take(tenant: string, waited: boolean): Place {
    inFlight += 1;
    byTenant.set(tenant, (byTenant.get(tenant) ?? 0) + 1);
    let released = false;
    return {
      granted: true,
      waited,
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

  /**
   * Grants each freed place to the waiter whose tenant holds the fewest places
   * among those that can take one; between equals, the longest waiter. Synchronous.
   */
  function drain(): void {
    while (inFlight < maxConcurrent) {
      let best = -1;
      let bestHeld = Number.POSITIVE_INFINITY;
      waiters.forEach((waiter, i) => {
        const held = byTenant.get(waiter.tenant) ?? 0;
        if (held < maxPerTenant && held < bestHeld) {
          best = i;
          bestHeld = held;
        }
      });
      if (best === -1) return;
      const [waiter] = waiters.splice(best, 1) as [Waiter];
      detach(waiter);
      waiter.settle(take(waiter.tenant, true));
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
      const capped = (byTenant.get(tenant) ?? 0) >= maxPerTenant;
      if (!capped && inFlight < maxConcurrent) return Promise.resolve(take(tenant, false));
      // Either the tenant is at its cap or the gateway is full: both wait, in the same bounds.
      const refusedAs = capped ? 'tenant-upload-limit' : 'upstream-throttled';
      if (waitingFor(tenant) >= maxWaiting) {
        return Promise.resolve({ granted: false, code: refusedAs });
      }
      if (signal?.aborted) return Promise.resolve({ granted: false, code: 'abandoned' });

      return new Promise<Place | Refused>((resolve) => {
        const waiter: Waiter = {
          tenant,
          refusedAs,
          signal,
          onAbort: undefined,
          timer: undefined,
          settle: resolve,
        };
        const finish = (code: Refused['code']): void => {
          removeWaiter(waiter);
          resolve({ granted: false, code });
        };
        waiter.timer = setTimeout(() => finish(waiter.refusedAs), maxWaitMs);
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
