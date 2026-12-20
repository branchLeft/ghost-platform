import { spawn } from 'node:child_process';
import type { Collection, ExportFile, GhostExportClient } from '../ghostExportClient.js';
import { parseSupportGrant, type SupportGrant } from '../supportGrant.js';
import type { ContainerEnvelope } from './program.js';

/**
 * The export that runs inside the demo's own container: the same parts the HTTP
 * client gets from Ghost's admin routes, read without a login. It implements
 * GhostExportClient, so the bundle, its checks and the import are unchanged.
 *
 * Nothing runs without a support grant in force: the grant is parsed again here,
 * and a missing or malformed one refuses before the container is touched.
 */

/** No grant, or one that does not parse: nothing was read. */
export class ContainerExportConsentError extends Error {
  constructor(reason: string) {
    super(`refused: ${reason}; nothing was read from the container`);
    this.name = 'ContainerExportConsentError';
  }
}

/** The envelope's rows do not match the count the database holds: a part is incomplete. */
export class ContainerExportIncompleteError extends Error {
  constructor(
    readonly part: string,
    readonly read: number,
    readonly expected: number
  ) {
    super(`${part}: read ${read} rows of ${expected} the database holds; the export is incomplete`);
    this.name = 'ContainerExportIncompleteError';
  }
}

/** Runs the program in the container and returns its standard output. */
export type ContainerRunner = (program: string) => Promise<string>;

/** `docker exec -i <container> node ... -`: the program is read from standard input. */
export function dockerExecRunner(container: string): ContainerRunner {
  return (program) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        'docker',
        ['exec', '-i', container, 'node', '--input-type=module', '-', '--container-export'],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`container export exited ${code}: ${stderr.trim().slice(0, 300)}`));
      });
      child.stdin.end(program);
    });
}

function parseEnvelope(text: string): ContainerEnvelope {
  const parsed = JSON.parse(text) as Partial<ContainerEnvelope>;
  for (const key of [
    'contentJson',
    'membersCsv',
    'membersJson',
    'commentsJson',
    'commentReportsJson',
    'postAnalyticsCsv',
  ] as const) {
    if (typeof parsed[key] !== 'string') throw new Error(`container envelope has no ${key}`);
  }
  for (const key of ['membersTotal', 'commentsTotal', 'commentReportsTotal'] as const) {
    if (typeof parsed[key] !== 'number') throw new Error(`container envelope has no ${key}`);
  }
  return parsed as ContainerEnvelope;
}

function fileOf(filename: string, contentType: string, body: string): ExportFile {
  return { filename, contentType, body: Buffer.from(body, 'utf8') };
}

function collectionOf(part: string, items: unknown, total: number): Collection {
  if (!Array.isArray(items)) throw new Error(`container envelope: ${part} is not a list`);
  if (items.length !== total) throw new ContainerExportIncompleteError(part, items.length, total);
  return { items: items as Record<string, unknown>[], total };
}

/**
 * The GhostExportClient the demo's export uses. The envelope is read once; each
 * fetch answers from it, and a part whose rows fall short of the database's own
 * count is refused, never handed on as complete.
 */
export function createContainerExportClient(options: {
  readonly grant: SupportGrant | undefined;
  readonly run: ContainerRunner;
  readonly program: string;
}): GhostExportClient {
  if (options.grant === undefined) {
    throw new ContainerExportConsentError('no support grant is in force');
  }
  try {
    parseSupportGrant(options.grant.lane, options.grant.reference);
  } catch (err) {
    throw new ContainerExportConsentError(err instanceof Error ? err.message : 'the grant is malformed');
  }
  let envelope: Promise<ContainerEnvelope> | undefined;
  const read = (): Promise<ContainerEnvelope> => {
    envelope ??= options.run(options.program).then(parseEnvelope);
    return envelope;
  };
  return {
    fetchContentAndSettings: async () =>
      fileOf('ghost.json', 'application/json', (await read()).contentJson),
    fetchPostAnalytics: async () =>
      fileOf('ghost.analytics.csv', 'text/csv', (await read()).postAnalyticsCsv),
    fetchMembersCsv: async () => fileOf('members.csv', 'text/csv', (await read()).membersCsv),
    fetchMembers: async () => {
      const e = await read();
      const members = (JSON.parse(e.membersJson) as { members?: unknown }).members;
      return collectionOf('members', members, e.membersTotal);
    },
    fetchComments: async () => {
      const e = await read();
      const comments = (JSON.parse(e.commentsJson) as { comments?: unknown }).comments;
      return collectionOf('comments', comments, e.commentsTotal);
    },
    fetchCommentReports: async (_baseUrl, commentId) => {
      const e = await read();
      const reports = (JSON.parse(e.commentReportsJson) as { reports?: Record<string, unknown>[] })
        .reports;
      const mine = (reports ?? []).filter((r) => String(r.comment_id) === commentId);
      return { items: mine, total: mine.length };
    },
  };
}
