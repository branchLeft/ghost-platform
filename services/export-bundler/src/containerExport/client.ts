import { spawn } from 'node:child_process';
import type { Collection, ExportFile, GhostExportClient } from '../ghostExportClient.js';
import { parseSupportGrant, type SupportGrant } from '../supportGrant.js';
import type { ContainerEnvelope } from './program.js';
import type { ApprovalBinding } from './approval.js';

/**
 * The export that runs inside the demo's own container: the same parts the HTTP
 * client gets from Ghost's admin routes, read without a login. It implements
 * GhostExportClient, so the bundle, its checks and the import are unchanged.
 *
 * Nothing is read from the container unless the caller passes an approval gate
 * and the gate verifies. The gate is the host's check that the owner approved
 * this exact demo export: the host reads the approval record and supplies a
 * gate that throws when there is none. This client never accepts a reference
 * string as proof of approval, and a missing gate refuses before the container
 * is touched.
 */

/**
 * What the approval must cover, together: this demo, this promotion, and the one-time public key the
 * bundle is encrypted to (made on the tenant's host for that promotion, read over the controller's
 * pinned connection). A customer's members leave only under an approval that names all three.
 */
export type ExportBinding = ApprovalBinding;

/**
 * The host's check of the owner's approval record for exactly this binding. It throws when there is
 * no such record. The program does not verify it: the approval lives in the portal, not on the demo.
 */
export interface ApprovalGate {
  verify(binding: ExportBinding): Promise<void>;
}

/** No approval, or a grant that does not parse: nothing was read. */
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
export type ContainerRunner = (program: string, gate: object) => Promise<string>;

/**
 * `docker exec -i <container> node ... -`: the program is read from standard input; the gate travels
 * as a base64 argument, checked by the program against the container's own identity.
 */
export function dockerExecRunner(container: string): ContainerRunner {
  return (program, gate) =>
    new Promise((resolve, reject) => {
      const encoded = Buffer.from(JSON.stringify(gate), 'utf8').toString('base64');
      const child = spawn(
        'docker',
        [
          'exec',
          '-i',
          container,
          'node',
          '--input-type=module',
          '-',
          '--container-export',
          '--gate',
          encoded,
        ],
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

/**
 * The members report, checked before any part is written: the counts must add up. Every member read
 * is carried or left out on purpose, and the suppressed ones are a part of those carried.
 *
 * Raises:
 *   ContainerExportIncompleteError: the report is absent, or its counts do not add up.
 */
export function checkMembersReport(report: unknown, read: number): void {
  const r = report as
    Partial<Record<'read' | 'carried' | 'suppressed' | 'leftOut', unknown>> | undefined;
  const numbers =
    r &&
    ['read', 'carried', 'suppressed', 'leftOut'].every(
      (k) => typeof r[k as keyof typeof r] === 'number'
    );
  if (!numbers) throw new ContainerExportIncompleteError('members-report', 0, read);
  const counts = r as { read: number; carried: number; suppressed: number; leftOut: number };
  const { read: reported, carried, suppressed, leftOut } = counts;
  if (reported !== read || carried + leftOut !== reported || suppressed > carried)
    throw new ContainerExportIncompleteError('members-report', carried + leftOut, reported);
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
  checkMembersReport(parsed.membersReport, parsed.membersTotal ?? -1);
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
  readonly approval: ApprovalGate | undefined;
  readonly binding: ExportBinding;
  readonly run: ContainerRunner;
  readonly program: string;
}): GhostExportClient {
  if (options.grant === undefined) {
    throw new ContainerExportConsentError('no support grant is in force');
  }
  try {
    parseSupportGrant(options.grant.lane, options.grant.reference);
  } catch (err) {
    throw new ContainerExportConsentError(
      err instanceof Error ? err.message : 'the grant is malformed'
    );
  }
  if (options.approval === undefined) {
    throw new ContainerExportConsentError(
      'no approval gate is wired; the owner approval is not verified'
    );
  }
  const approval = options.approval;
  let envelope: Promise<ContainerEnvelope> | undefined;
  // Checked before the first read, and once per export: a gate that throws stops the export.
  const read = (): Promise<ContainerEnvelope> => {
    envelope ??= approval
      .verify(options.binding)
      .then(() =>
        options.run(options.program, {
          slug: options.binding.demoSlot,
          demoId: options.binding.demoId,
          promotionId: options.binding.promotionId,
          attemptId: options.binding.attemptId,
          recipient: options.binding.recipientKey,
        })
      )
      .then(parseEnvelope)
      .catch((err: unknown) => {
        // A run that failed keeps nothing: the next call starts again, from nothing read.
        envelope = undefined;
        throw err;
      });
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
