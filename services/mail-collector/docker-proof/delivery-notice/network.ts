/**
 * The one definition of "has a default route", shared by the in-network proof
 * (which must find none) and the positive control (which runs on Docker's
 * default bridge and must find one, so that a reader can tell the two answers apart).
 */
import { readFileSync } from 'node:fs';

export const ROUTE_TABLE = '/proc/net/route';

/** True when a row of a Linux route table has destination 00000000, the default route. */
export function routeTableHasDefault(table: string): boolean {
  return table
    .split('\n')
    .slice(1)
    .some((row) => row.trim().split(/\s+/)[1] === '00000000');
}

/** Reads this container's own route table. */
export function hasDefaultRoute(): boolean {
  return routeTableHasDefault(readFileSync(ROUTE_TABLE, 'utf8'));
}
