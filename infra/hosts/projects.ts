/**
 * The estate's Hetzner projects, as data. A copy of shared-infra's
 * `hetzner/projects.ts` (branchLeft/shared-infra), kept equal by
 * `projects.test.ts`, which pins the table. A change to either copy must
 * change the pinned table in the same review.
 *
 * `marker` is a firewall with no rules, created by hand once per project. It
 * is the only way to tell two empty projects apart. `servers` are the hosts
 * that live in each project: sentinels for the other projects, not members of
 * this one.
 */

export type ProjectName = 'mail' | 'org' | 'tenants' | 'demos' | 'dns' | 'backup' | 'demo-dns';

export interface HetznerProject {
  readonly name: ProjectName;
  readonly marker: string;
  readonly servers: readonly string[];
}

export const MARKER_PREFIX = 'project-marker-';

function project(name: ProjectName, servers: readonly string[]): HetznerProject {
  return { name, marker: `${MARKER_PREFIX}${name}`, servers };
}

export const PROJECTS: Readonly<Record<ProjectName, HetznerProject>> = {
  mail: project('mail', ['mx1']),
  // `nextcloud1` and `ops1` are both listed across the rename, so the guard
  // holds on either side of it.
  org: project('org', ['edge1', 'nextcloud1', 'ops1', 'app1', 'db1']),
  tenants: project('tenants', ['edge-t', 'app-t1', 'db-t1']),
  demos: project('demos', ['demo1']),
  dns: project('dns', []),
  backup: project('backup', []),
  'demo-dns': project('demo-dns', []),
};

export const PROJECT_NAMES = Object.keys(PROJECTS) as ProjectName[];
