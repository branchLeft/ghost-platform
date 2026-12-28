import { PermanentStepError, StepPendingError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';
import type { EntryReply } from './tenantEntryHost.js';

/**
 * The adapters for the two departure programs that remove a tenant's things from the hosts that
 * onboarding set them up on. Each serves one plan step and passes every other step to the entry
 * point the deployment configured for it:
 *
 * - `remove-app-host-slot` on `app-host`: `depart SLUG`, the app host's departure program (the
 *   `tenant_depart_entry` role in branchLeft/shared-infra). It undoes the slot in one order and
 *   reads each part back; a slot already gone says `result=nothing-to-remove`.
 * - `drop-database` on `db-host`: `drop-tenant-db NAME`, the database host's departure program
 *   (the `db_t1_tenant_depart_entry` role). It drops `ghost_NAME` and its one account, and reads
 *   both back; a tenant already gone says `result=absent`.
 *
 * Both programs are idempotent by looking first, so a step asked again after it took effect
 * changes nothing. The approval is not checked here: the planner checks the departure's approval
 * before any step, and the executor checks the departure scope before each one, so these adapters
 * are only asked inside a departure that was approved.
 *
 * The answer is read, not assumed: a reply is done only when the program's own result line is
 * there. A refusal the program names, and a usage error, stop the step; a busy host, a host's
 * failure, a status this adapter does not know, or an answer it cannot read, is tried again and
 * is never done.
 */

/** The verb the app host's departure program accepts. */
export const APP_DEPART_VERBS = ['depart'] as const;
/** The verb the database host's departure program accepts. */
export const DB_DEPART_VERBS = ['drop-tenant-db'] as const;

/** One request to a departure program. In production, the controller's key and forced command. */
export interface DepartTransport<V extends string> {
  send(verb: V, slug: string): Promise<EntryReply>;
}

/** The app host's `depart` exit codes: done, refused (`refused: WORD`), usage, busy, failed. */
export const APP_DEPART_EXIT = { done: 0, refused: 1, usage: 2, busy: 3, failed: 4 } as const;
/** The database host's `drop-tenant-db` exit codes: served, refused, foreign, busy, failed. */
export const DB_DEPART_EXIT = { served: 0, refused: 2, foreign: 3, busy: 4, failed: 5 } as const;

/** The app host's slot rule, which its program applies to the slug (`SLUG_PATTERN`). */
const APP_SLUG = /^[a-z]([a-z0-9-]{0,24}[a-z0-9])?$/;
/** The tenant-name rule of the database host (`TENANT_NAME_PATTERN`), and its length limit. */
const TENANT_NAME = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
const MAX_TENANT_NAME_LENGTH = 26;
const WORD = /^[a-z][a-z-]{0,40}$/;
const DETAIL_LIMIT = 150;

/** A line of the program's output with no control characters, cut short. */
const cleanLine = (text: string): string =>
  text
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, DETAIL_LIMIT);

const linesOf = (text: string): string[] => text.split('\n').filter((l) => l !== '');

/** The database name the database host makes for a tenant name: `ghost_` and underscores. */
export const departDatabaseNameOf = (name: string): string => `ghost_${name.replace(/-/g, '_')}`;

export interface AppHostDepartEntryOptions {
  readonly transport: DepartTransport<'depart'>;
  /** Serves every step but `remove-app-host-slot`. */
  readonly fallback: HostEntryPoint;
}

export class AppHostDepartEntry implements HostEntryPoint {
  constructor(private readonly options: AppHostDepartEntryOptions) {}

  async run(request: StepRequest): Promise<void> {
    if (request.id !== 'remove-app-host-slot') return this.options.fallback.run(request);
    const slot = request.inputs['slot'];
    if (typeof slot !== 'string' || !APP_SLUG.test(slot)) {
      // A wrong slug is refused before anything is sent: the program would refuse it too.
      throw new PermanentStepError(`step ${request.id} has no slot the app host would accept`);
    }
    settleAppHost(await this.options.transport.send('depart', slot));
  }
}

/** Reads the app host's answer. Returns only when the slot is confirmed gone. */
function settleAppHost(reply: EntryReply): void {
  if (reply.code === APP_DEPART_EXIT.done) {
    const results = linesOf(reply.stdout).filter((l) => l.startsWith('result='));
    if (results.length === 1 && /^result=(removed|nothing-to-remove)$/.test(results[0] ?? '')) {
      return;
    }
    // Exit 0 without one readable result is not taken as done: the next try asks again.
    throw new Error('the app host answered depart with no readable result; not confirmed gone');
  }
  const [first = ''] = linesOf(reply.stderr);
  if (reply.code === APP_DEPART_EXIT.refused && first.startsWith('refused: ')) {
    const word = first.slice('refused: '.length);
    const named = WORD.test(word) ? word : 'unreadable';
    throw new PermanentStepError(`the app host refused depart with ${named}`);
  }
  if (reply.code === APP_DEPART_EXIT.usage) {
    throw new PermanentStepError('the app host did not understand depart');
  }
  const detail = cleanLine(first.replace(/^failed: /, ''));
  if (reply.code === APP_DEPART_EXIT.busy) {
    // Another request holds the register's lock: asked again on a later pass, never a failure.
    throw new StepPendingError(`the app host depart is busy (${detail || 'no reason'})`);
  }
  throw new Error(`the app host depart failed (${detail})`);
}

export interface DbHostDepartEntryOptions {
  readonly transport: DepartTransport<'drop-tenant-db'>;
  /** Serves every step but `drop-database`. */
  readonly fallback: HostEntryPoint;
}

export class DbHostDepartEntry implements HostEntryPoint {
  constructor(private readonly options: DbHostDepartEntryOptions) {}

  async run(request: StepRequest): Promise<void> {
    if (request.id !== 'drop-database') return this.options.fallback.run(request);
    const name = request.inputs['slot'];
    if (
      typeof name !== 'string' ||
      !TENANT_NAME.test(name) ||
      name.length > MAX_TENANT_NAME_LENGTH
    ) {
      throw new PermanentStepError(`step ${request.id} has no slot the db host would accept`);
    }
    settleDbHost(name, await this.options.transport.send('drop-tenant-db', name));
  }
}

/** The database host's refusal line: `branchleft-tenant-db-depart-entry: refused reason=WORD`. */
const DB_REFUSAL = /^branchleft-tenant-db-depart-entry: refused reason=([a-z][a-z-]{0,40})$/;

/** Reads the database host's answer. Returns only when the database and account are gone. */
function settleDbHost(name: string, reply: EntryReply): void {
  const database = departDatabaseNameOf(name);
  if (reply.code === DB_DEPART_EXIT.served) {
    const [first = '', ...rest] = linesOf(reply.stdout);
    const results = rest.filter((l) => l.startsWith('result='));
    if (
      first === `database=${database}` &&
      results.length === 1 &&
      /^result=(dropped|absent)$/.test(results[0] ?? '')
    ) {
      return;
    }
    throw new Error(
      'the db host answered drop-tenant-db with no readable result; not confirmed gone'
    );
  }
  const reason = DB_REFUSAL.exec(linesOf(reply.stderr)[0] ?? '')?.[1];
  if (reply.code === DB_DEPART_EXIT.foreign) {
    // An account or database of this name the onboarding did not make: only a person can clear it.
    throw new PermanentStepError(
      `the db host refused drop-tenant-db with ${reason ?? 'unreadable'}: not made by onboarding`
    );
  }
  if (reply.code === DB_DEPART_EXIT.refused && reason !== undefined) {
    throw new PermanentStepError(`the db host refused drop-tenant-db with ${reason}`);
  }
  const detail = reason ?? 'unreadable';
  if (reply.code === DB_DEPART_EXIT.busy) {
    // Held by an open session or a lock: not a failure. The executor records the reason and asks
    // again on a later pass; the site is stopped before the drop, so its sessions close.
    throw new StepPendingError(`the db host drop-tenant-db is busy (reason=${detail})`);
  }
  throw new Error(`the db host drop-tenant-db failed (${detail})`);
}
