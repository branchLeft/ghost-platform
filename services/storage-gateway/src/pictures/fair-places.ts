/**
 * Places shared fairly between customers. A place is held while a picture is read by the gateway
 * (its bytes, counted by size) or while the reader reads it (one place each). No customer holds more
 * than `perCustomer` of the capacity at once; a customer with no place waits, and when a place is
 * free the waiting customers are taken in turn, one picture each. A waiting upload whose sender has
 * gone leaves the line at once; a place held by it is given back when its caller releases it.
 */

export interface Place {
  release(): void;
}

export interface FairPlaces {
  /** Takes a place of `weight` for `customer`, waiting for one. Undefined when the signal ends first. */
  acquire(customer: string, weight: number, signal: AbortSignal): Promise<Place | undefined>;
  /** What is held now, in weight, for tests and the counters. */
  held(): number;
}

export interface FairPlacesOptions {
  /** Most weight held at once by all customers. */
  readonly capacity: number;
  /** Most weight one customer holds at once. */
  readonly perCustomer: number;
}

interface Waiter {
  readonly weight: number;
  readonly resolve: (place: Place | undefined) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

export function createFairPlaces(options: FairPlacesOptions): FairPlaces {
  let total = 0;
  const heldBy = new Map<string, number>();
  // Each customer's line, in the order of its turns: a customer served moves to the back.
  const lines = new Map<string, Waiter[]>();

  const fits = (customer: string, weight: number): boolean =>
    total + weight <= options.capacity &&
    (heldBy.get(customer) ?? 0) + weight <= options.perCustomer;

  const take = (customer: string, weight: number): Place => {
    total += weight;
    heldBy.set(customer, (heldBy.get(customer) ?? 0) + weight);
    let given = false;
    return {
      release(): void {
        if (given) return;
        given = true;
        total -= weight;
        heldBy.set(customer, (heldBy.get(customer) ?? 0) - weight);
        dispatch();
      },
    };
  };

  function dispatch(): void {
    let served = true;
    while (served) {
      served = false;
      // One turn for each customer in line, in turn order, then again while anyone fits.
      for (const customer of [...lines.keys()]) {
        const line = lines.get(customer);
        const next = line?.[0];
        if (line === undefined || next === undefined) {
          lines.delete(customer);
          continue;
        }
        if (!fits(customer, next.weight)) continue;
        line.shift();
        lines.delete(customer);
        if (line.length > 0) lines.set(customer, line);
        next.signal.removeEventListener('abort', next.onAbort);
        next.resolve(take(customer, next.weight));
        served = true;
      }
    }
  }

  return {
    acquire(customer, weight, signal): Promise<Place | undefined> {
      if (signal.aborted || weight > options.perCustomer || weight > options.capacity) {
        return Promise.resolve(undefined);
      }
      const line = lines.get(customer);
      if ((line === undefined || line.length === 0) && fits(customer, weight)) {
        return Promise.resolve(take(customer, weight));
      }
      return new Promise((resolve) => {
        const waiter: Waiter = {
          weight,
          resolve,
          signal,
          onAbort: (): void => {
            const current = lines.get(customer);
            const at = current?.indexOf(waiter) ?? -1;
            if (current !== undefined && at !== -1) current.splice(at, 1);
            if (current !== undefined && current.length === 0) lines.delete(customer);
            resolve(undefined);
            dispatch();
          },
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
        const current = lines.get(customer) ?? [];
        current.push(waiter);
        lines.set(customer, current);
        dispatch();
      });
    },
    held(): number {
      return total;
    },
  };
}
