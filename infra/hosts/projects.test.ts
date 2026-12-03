import { describe, expect, it } from 'vitest';

import { PROJECT_NAMES, PROJECTS } from './projects';

/**
 * Pins this copy of shared-infra's `hetzner/projects.ts`. Editing the table
 * here without the matching edit in shared-infra (and the reverse) fails this
 * test in the reviewed change.
 */
const PINNED = {
  mail: { marker: 'project-marker-mail', servers: ['mx1'] },
  org: {
    marker: 'project-marker-org',
    servers: ['edge1', 'nextcloud1', 'ops1', 'app1', 'db1'],
  },
  tenants: { marker: 'project-marker-tenants', servers: ['edge-t', 'app-t1', 'db-t1'] },
  demos: { marker: 'project-marker-demos', servers: ['demo1'] },
  dns: { marker: 'project-marker-dns', servers: [] },
  backup: { marker: 'project-marker-backup', servers: [] },
  'demo-dns': { marker: 'project-marker-demo-dns', servers: [] },
};

describe('projects table', () => {
  it('matches the pinned seven-project table', () => {
    expect([...PROJECT_NAMES].sort()).toEqual(Object.keys(PINNED).sort());
    for (const name of PROJECT_NAMES) {
      expect({ marker: PROJECTS[name].marker, servers: [...PROJECTS[name].servers] }).toEqual(
        PINNED[name]
      );
    }
  });
});
