import { describe, expect, it } from 'vitest';
import { createFairPlaces } from '../src/pictures/fair-places.js';

// Fair places (review High 3): the rules without any picture. Capacity and per-customer caps are
// weights; a waiter is served in turn; a waiter that leaves gives its turn back at once.

const open = (): AbortSignal => new AbortController().signal;

describe('fair places', () => {
  it('takes a place at once while it fits, and holds the weight', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 6 });
    const place = await places.acquire('a', 4, open());
    expect(place).toBeDefined();
    expect(places.held()).toBe(4);
  });

  it('refuses a weight larger than one customer may hold, or the whole capacity, at once', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 6 });
    expect(await places.acquire('a', 7, open())).toBeUndefined();
    expect(await places.acquire('a', 11, open())).toBeUndefined();
    expect(places.held()).toBe(0);
  });

  it('refuses at once when the signal has already ended', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 6 });
    const controller = new AbortController();
    controller.abort();
    expect(await places.acquire('a', 1, controller.signal)).toBeUndefined();
  });

  it('gives a release back once, whatever the number of calls', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 6 });
    const place = await places.acquire('a', 4, open());
    place?.release();
    place?.release();
    expect(places.held()).toBe(0);
  });

  it('waits behind a customer at its own cap, and is served when that customer releases', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 4 });
    const first = await places.acquire('a', 4, open());
    let served: boolean | undefined;
    const waiting = places.acquire('a', 4, open()).then((place) => {
      served = place !== undefined;
      return place;
    });
    await Promise.resolve();
    expect(served).toBeUndefined();
    first?.release();
    const second = await waiting;
    expect(served).toBe(true);
    second?.release();
    expect(places.held()).toBe(0);
  });

  it('a waiter whose signal ends leaves the line and is answered undefined', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 4 });
    const first = await places.acquire('a', 4, open());
    const controller = new AbortController();
    const waiting = places.acquire('a', 4, controller.signal);
    controller.abort();
    expect(await waiting).toBeUndefined();
    first?.release();
    expect(places.held()).toBe(0);
  });

  it('a waiter that is not the first in its line leaves without taking the next turn', async () => {
    const places = createFairPlaces({ capacity: 10, perCustomer: 4 });
    const first = await places.acquire('a', 4, open());
    const gone = new AbortController();
    const stays = places.acquire('a', 4, open());
    const leaves = places.acquire('a', 4, gone.signal);
    gone.abort();
    expect(await leaves).toBeUndefined();
    first?.release();
    const kept = await stays;
    expect(kept).toBeDefined();
    kept?.release();
    expect(places.held()).toBe(0);
  });

  it('serves customers in turn: one picture each before a customer that waits twice', async () => {
    const places = createFairPlaces({ capacity: 4, perCustomer: 4 });
    const held = await places.acquire('x', 4, open());
    const order: string[] = [];
    const run = (customer: string) =>
      places.acquire(customer, 4, open()).then((place) => {
        order.push(customer);
        place?.release();
      });
    const all = Promise.all([run('a'), run('a'), run('b')]);
    held?.release();
    await all;
    expect(order).toEqual(['a', 'b', 'a']);
  });

  it('a customer whose line empties leaves no line behind', async () => {
    const places = createFairPlaces({ capacity: 4, perCustomer: 4 });
    const held = await places.acquire('a', 4, open());
    const waiting = places.acquire('a', 4, open());
    held?.release();
    (await waiting)?.release();
    expect(places.held()).toBe(0);
    expect(await places.acquire('a', 4, open())).toBeDefined();
  });
});
