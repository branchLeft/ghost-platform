import * as pulumi from '@pulumi/pulumi';
import { beforeAll, describe, expect, it } from 'vitest';

import { verifyEstateProject } from './projectGuard';

/**
 * Pins that `verifyEstateProject` reads firewalls, not only servers. The
 * program-level test answers every read with an empty inventory, so removing
 * the firewall read left it green. Here the token's only visible sign of a
 * foreign project is a firewall marker: with the read in place the guard
 * refuses, and with it removed the guard passes.
 */

const invoked: string[] = [];

beforeAll(() => {
  pulumi.runtime.setMocks(
    {
      newResource(args: pulumi.runtime.MockResourceArgs) {
        return { id: `${args.name}-id`, state: { ...args.inputs } };
      },
      call(args: pulumi.runtime.MockCallArgs) {
        invoked.push(args.token);
        if (args.token === 'hcloud:index/getFirewalls:getFirewalls') {
          return { firewalls: [{ name: 'project-marker-tenants' }] };
        }
        return { servers: [], firewalls: [] };
      },
    },
    'branchleft-ghost-platform-hosts-guard',
    'production',
    false
  );
});

describe('verifyEstateProject', () => {
  it('reads the firewall data source and refuses a foreign firewall marker', async () => {
    // Pulumi's runtime output also carries promise(), isKnown and isSecret,
    // none of which its public type declares. isKnown and isSecret reject
    // with the same error; mark them handled so only the asserted promise counts.
    const guard = verifyEstateProject() as unknown as {
      promise(): Promise<boolean>;
      isKnown: Promise<unknown>;
      isSecret: Promise<unknown>;
    };
    for (const sibling of [guard.isKnown, guard.isSecret]) {
      sibling.catch(() => undefined);
    }
    await expect(guard.promise()).rejects.toThrow(/tenants project/);
    expect(invoked).toContain('hcloud:index/getFirewalls:getFirewalls');
  });
});
