import * as hcloud from '@pulumi/hcloud';
import * as pulumi from '@pulumi/pulumi';

import { PROJECT_NAMES, PROJECTS, type ProjectName } from './projects';

/**
 * Fails a preview whose token addresses a project other than the estate
 * project (`org`), using the table in `projects.ts`.
 *
 * hcloud has no fine-grained IAM and no endpoint that says which project a
 * token holds. So this reads what the token can see (servers and firewalls)
 * and refuses on any other project's server or marker. It cannot rule the
 * estate project *in*: an empty project passes, which is the state of this
 * stack before its first apply. One-directional, deliberately; see
 * projectGuard.md.
 */

export interface ProjectView {
  readonly servers: readonly string[];
  /** `undefined` when firewalls were not read. */
  readonly firewalls?: readonly string[];
}

export interface Sighting {
  readonly project: ProjectName;
  readonly name: string;
}

/**
 * Everything in `view` that belongs to a project other than `expected`.
 * Exact, case-sensitive matches only: `mx10` is not a sentinel for `mx1`.
 */
export function foreignSightings(expected: ProjectName, view: ProjectView): Sighting[] {
  const servers = new Set(view.servers);
  const firewalls = new Set(view.firewalls ?? []);
  const found: Sighting[] = [];
  for (const name of PROJECT_NAMES) {
    if (name === expected) {
      continue;
    }
    const other = PROJECTS[name];
    for (const server of other.servers) {
      if (servers.has(server)) {
        found.push({ project: name, name: server });
      }
    }
    if (firewalls.has(other.marker)) {
      found.push({ project: name, name: other.marker });
    }
  }
  return found;
}

/** The mail-project servers visible to whichever token is in use. */
export function mailProjectServersIn(serverNames: readonly string[]): string[] {
  return foreignSightings('org', { servers: serverNames })
    .filter((sighting) => sighting.project === 'mail')
    .map((sighting) => sighting.name);
}

/**
 * Throws unless `view` is consistent with the token addressing the estate
 * project. The message names only what it matched, never the rest of what it
 * was shown: that is another project's inventory, and a failed preview gets
 * pasted into issues.
 */
export function assertEstateView(view: ProjectView): void {
  const foreign = foreignSightings('org', view);
  if (foreign.length === 0) {
    return;
  }
  const owners = [...new Set(foreign.map((sighting) => sighting.project))].join(', ');
  throw new Error(
    `hcloud:token addresses the ${owners} project, not the estate project — ` +
      `it can see ${foreign.map((sighting) => sighting.name).join(', ')}. ` +
      'Applying with it would create these hosts inside the wrong project. ' +
      "Set the estate project's token with `pulumi config set --secret hcloud:token` and re-run."
  );
}

/** The assertion over servers only. Kept for callers that read no firewalls. */
export function assertEstateProject(serverNames: readonly string[]): void {
  assertEstateView({ servers: serverNames });
}

/**
 * The assertion as the data sources hand it over. Split out so the
 * shape-reading (which field holds the list, which field holds the name) is
 * covered by a test: getting it wrong reads as a guard that passes everything.
 */
export function checkEstateResults(
  servers: { servers: { name: string }[] },
  firewalls: { firewalls: { name: string }[] }
): boolean {
  assertEstateView({
    servers: servers.servers.map((server) => server.name),
    firewalls: firewalls.firewalls.map((firewall) => firewall.name),
  });
  return true;
}

/**
 * Reads the token's servers and firewalls and asserts the token is not a
 * foreign project's. Exported as a stack output by the caller so the check is
 * awaited by construction. A constant `true`, so it never adds a diff.
 */
export function verifyEstateProject(): pulumi.Output<boolean> {
  return pulumi
    .all([pulumi.output(hcloud.getServers()), pulumi.output(hcloud.getFirewalls())])
    .apply(([servers, firewalls]) => checkEstateResults(servers, firewalls));
}
