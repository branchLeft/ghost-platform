import { describe, expect, it } from 'vitest';

import { MARKER_PREFIX, PROJECT_NAMES, PROJECTS, type ProjectName } from './projects';

/**
 * Holds this stack's copy of the Hetzner project table equal to shared-infra's
 * `hetzner/projects.ts` at main. Both repos are public, so the other copy is
 * read over HTTPS at test time: a copy that drifts from it fails this test in
 * the PR that changes either side, and a failed read fails it too (no skip).
 *
 * Compares the data a guard uses (name, marker, servers), not the comments or
 * shared-infra's `consoleName`, which this stack does not need.
 */

const SHARED_INFRA_TABLE_URL =
  'https://raw.githubusercontent.com/branchLeft/shared-infra/main/hetzner/projects.ts';

interface Row {
  readonly marker: string;
  readonly servers: readonly string[];
}

/**
 * Reads the `name: project(...)` rows of a table source. Fails closed: a
 * source with the wrong number of rows, or a row whose key and first argument
 * disagree, throws instead of parsing to a partial table.
 */
export function parseTable(source: string): Record<string, Row> {
  const prefix = /const MARKER_PREFIX = '([^']*)'/.exec(source)?.[1];
  if (prefix === undefined) {
    throw new Error('MARKER_PREFIX not found in the table source');
  }
  const rowPattern =
    /^\s*(?:([\w-]+)|'([\w-]+)'):\s*project\(\s*'([\w-]+)'\s*,(?:\s*'[^']*'\s*,)?\s*\[([^\]]*)\]\s*\)/gm;
  const rows: Record<string, Row> = {};
  let count = 0;
  for (const match of source.matchAll(rowPattern)) {
    count += 1;
    const key = match[1] ?? match[2] ?? '';
    const name = match[3] ?? '';
    if (key !== name) {
      throw new Error(`table row ${key} is built as project ${name}`);
    }
    const servers = [...(match[4] ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1] ?? '');
    rows[key] = { marker: `${prefix}${name}`, servers };
  }
  if (count === 0 || count !== Object.keys(rows).length) {
    throw new Error(`expected project rows in the table source, found ${count}`);
  }
  return rows;
}

describe('projects table drift against shared-infra', () => {
  it('parses this copy with the same reader it applies to shared-infra', () => {
    const rows = PROJECT_NAMES.map((name: ProjectName) => {
      const servers = PROJECTS[name].servers.map((server) => `'${server}'`).join(', ');
      return `  ${name}: project('${name}', [${servers}]),`;
    });
    const source = `const MARKER_PREFIX = '${MARKER_PREFIX}';\n${rows.join('\n')}`;
    const parsed = parseTable(source);
    for (const name of PROJECT_NAMES) {
      expect(parsed[name]).toEqual({
        marker: PROJECTS[name].marker,
        servers: [...PROJECTS[name].servers],
      });
    }
  });

  it('matches shared-infra main for every project', async () => {
    const response = await fetch(SHARED_INFRA_TABLE_URL);
    if (!response.ok) {
      throw new Error(`could not read shared-infra's table: HTTP ${response.status}`);
    }
    const upstream = parseTable(await response.text());
    expect(Object.keys(upstream).sort()).toEqual([...PROJECT_NAMES].sort());
    for (const name of PROJECT_NAMES) {
      expect({ marker: PROJECTS[name].marker, servers: [...PROJECTS[name].servers] }).toEqual(
        upstream[name]
      );
    }
  }, 30_000);
});
