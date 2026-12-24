import { describe, expect, it } from 'vitest';
import type { TenantDescriptor } from '../src/descriptor.js';
import { MAIL_ROUTES, MAX_SWEEGO_ALLOWANCE } from '../src/mail.js';
import { validate } from '../src/validate.js';
import { TEST_ZONES, demoDescriptor, tenantDescriptor } from './fixtures.js';

// Other services read a descriptor without importing this package. The files
// under test/contract are this package's statement of what a descriptor looks
// like: one per mail route, one with no route, and one demo. Those services
// test their readers against the files. Each file is held here to a typed
// descriptor, so a field renamed in the type changes the file, and the change
// then shows in every reader's own tests.
//
// After a deliberate change to the shape, write the files again with
// `pnpm exec vitest run -u test/contractDescriptors.test.ts` and commit them.

type MailRouteSpec = NonNullable<TenantDescriptor['mail']['route']>;

function tenantWithRoute(route: MailRouteSpec): TenantDescriptor {
  const base = tenantDescriptor();
  return { ...base, mail: { ...base.mail, route } };
}

const CONTRACT: readonly (readonly [string, () => TenantDescriptor])[] = [
  ['tenant-default-route', () => tenantDescriptor()],
  ['tenant-mx1', () => tenantWithRoute({ primary: 'mx1' })],
  // At the ceiling, so a reader with a lower ceiling of its own fails its test.
  [
    'tenant-sweego',
    () => tenantWithRoute({ primary: 'sweego', sweegoAllowance: MAX_SWEEGO_ALLOWANCE }),
  ],
  ['demo', () => demoDescriptor()],
];

describe('contract descriptors', () => {
  it.each(CONTRACT)('%s is a descriptor validate() accepts', (_name, build) => {
    expect(() => validate(build(), TEST_ZONES)).not.toThrow();
  });

  it.each(CONTRACT)('%s matches its committed file', async (name, build) => {
    await expect(`${JSON.stringify(build(), null, 2)}\n`).toMatchFileSnapshot(
      `./contract/${name}.descriptor.json`
    );
  });

  it('has a descriptor for every mail route', () => {
    const routes = CONTRACT.map(([, build]) => build().mail.route?.primary).filter(
      (primary) => primary !== undefined
    );
    expect([...new Set(routes)].sort()).toEqual([...MAIL_ROUTES].sort());
  });
});
