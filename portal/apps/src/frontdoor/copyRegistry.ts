import * as accountPage from './accountPage.js';
import * as accountRoute from './accountRoute.js';
import * as demoLogoCopy from './demoLogoCopy.js';
import * as demoRequestPage from './demoRequestPage.js';
import * as demoRequestRoute from './demoRequestRoute.js';
import * as endRoute from './endRoute.js';
import * as provisionPage from './provisionPage.js';
import * as provisionRoute from './provisionRoute.js';
import * as refusalPage from './refusalPage.js';
import * as signupRoute from './signupRoute.js';
import { unfilledSlots } from './placeholderGuard.js';

/**
 * The form paths the front door serves. `app.ts` routes by this list, and `ROUTE_COPY` must hold
 * one entry per path: the type makes a missing entry a compile error, and a test fails at run time.
 */
export const FORM_PATHS = ['/', '/request', '/provision', '/end', '/signup', '/account'] as const;
export type FormPath = (typeof FORM_PATHS)[number];

/**
 * Each route names the copy modules it can render from: its form, result, refusal and error
 * pages. Whole modules, not single strings, so a new string in one of them is covered. A route
 * is closed when any string exported from its modules holds an unfilled slot.
 */
export const ROUTE_COPY: Readonly<Record<FormPath, readonly object[]>> = {
  '/': [demoRequestPage, demoRequestRoute],
  '/request': [demoRequestPage, demoRequestRoute],
  // /provision answers its 405 through the refusal page, which holds the owner's home-link slot.
  '/provision': [provisionPage, provisionRoute, refusalPage],
  '/end': [endRoute],
  '/signup': [signupRoute],
  '/account': [accountPage, accountRoute],
};

/** Copy the trial request form shows only when logos are on. */
export const LOGO_COPY: readonly object[] = [demoLogoCopy];
/** The routes that render the request form, and so can show the logo words. */
export const LOGO_ROUTES: readonly FormPath[] = ['/', '/request'];

/** Unfilled slot names across the copy of the given modules, sorted and unique. Names only. */
export function unfilledInCopy(modules: readonly object[]): string[] {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const slot of unfilledSlots(value)) found.add(slot);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) walk(item);
    }
  };
  for (const mod of modules) walk(mod);
  return [...found].sort();
}
