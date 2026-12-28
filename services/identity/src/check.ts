import type { ZitadelClient } from './client.js';
import type { DesiredState } from './desired.js';
import { ConfigError } from './errors.js';
import { ZitadelApiError, ZitadelShapeError, ZitadelTimeoutError } from './management.js';
import { ProgramUserConflict } from './accountMaker.js';
import { readOnlyKeyFiles } from './keyFile.js';
import { reconcile } from './reconcile.js';
import type { Action, ReconcileOptions, ReconcileSecrets } from './reconcile.js';

/** A check-only run of the reconciler: what a run would do, said per object,
 * with nothing changed in Zitadel, no identifiers file and no password file.
 *
 * It runs the reconciler itself against a client that reads the real instance
 * and stops every write: a write is answered with a made-up id (`dry:` and a
 * number) and counted, and anything later asked about a made-up id is answered
 * "nothing there" without asking the instance. So what it says is what the
 * reconciler would decide, and a new kind of write added to the client is
 * stopped by default: only the methods named in `READS` are passed through.
 *
 * Exit codes: 0 every object is as wanted; 3 something would be created or
 * differs; 4 the instance could not be read; 2 the configuration is unusable. */
export type CheckCode = 0 | 2 | 3 | 4;

export interface CheckReport {
  readonly code: CheckCode;
  /** One line per object, then a summary. Empty when nothing could be read. */
  readonly text: string;
  /** Why nothing could be read: a fixed sentence, never a path, token or address. */
  readonly problem?: string;
}

export const READS: ReadonlySet<string> = new Set([
  'findOrg',
  'findProject',
  'listRoleKeys',
  'findApplication',
  'findGrant',
  'listSmtp',
  'getInviteText',
  'findUser',
  'getLoginPolicy',
  'getRestrictions',
  'findMember',
  'listPats',
  'getInviteCodeGenerator',
]);

const DRY = 'dry:';
const isDry = (args: readonly unknown[]): boolean =>
  args.some((arg) => typeof arg === 'string' && arg.startsWith(DRY));
const emptyAnswer = (name: string): unknown => (name.startsWith('list') ? [] : null);

/** A client that reads through `real` and does nothing else. `onWrite` is told
 * the name of every write that was asked for and stopped. */
export function readOnlyClient(
  real: ZitadelClient,
  onWrite: (method: string) => void
): ZitadelClient {
  let made = 0;
  return new Proxy(real, {
    get(target, property, receiver) {
      // Never a thenable: the proxy itself may be awaited.
      if (typeof property !== 'string' || property === 'then') {
        return Reflect.get(target, property, receiver) as unknown;
      }
      const name = property;
      if (READS.has(name)) {
        const read = Reflect.get(target, name, receiver) as (...args: unknown[]) => unknown;
        return async (...args: unknown[]) => {
          if (isDry(args)) return emptyAnswer(name);
          return read.apply(target, args);
        };
      }
      return async () => {
        made += 1;
        onWrite(name);
        // Every id-like answer a write can give, so the reconciler reads what it expects.
        const id = `${DRY}${made}`;
        return { id, clientId: id, userId: id, tokenId: id, token: id };
      };
    },
  });
}

const WORDS: Readonly<Record<string, string>> = {
  unchanged: 'as-wanted',
  created: 'would-create',
  updated: 'differs',
  drift: 'differs',
};

/** The mail provider is named by its sender address; the report says `provider`. */
const nameOf = (action: Action): string => (action.kind === 'smtp' ? 'provider' : action.name);

/** A configuration or a file the command was given that cannot be used: exit 2,
 * with the configuration's own message, or a fixed sentence for anything else
 * (an error from a file call names a path). */
export function unusable(error: unknown): { code: 2; problem: string } {
  return {
    code: 2,
    problem:
      error instanceof ConfigError
        ? error.message
        : 'the configuration, or a file it names, could not be read or is not valid',
  };
}

function problemOf(error: unknown): { code: CheckCode; problem: string } {
  if (error instanceof ConfigError) return unusable(error);
  // A person holds the program's name: that differs from what is wanted, it is not
  // an unreadable instance.
  if (error instanceof ProgramUserConflict) return { code: 3, problem: error.message };
  const why =
    error instanceof ZitadelApiError
      ? `HTTP ${error.status}`
      : error instanceof ZitadelTimeoutError
        ? 'no answer in time'
        : error instanceof ZitadelShapeError
          ? 'an answer it did not expect'
          : 'an unexpected failure';
  return { code: 4, problem: `could not read the identity service (${why})` };
}

export async function checkReconcile(
  client: ZitadelClient,
  desired: DesiredState,
  secrets: ReconcileSecrets,
  options: ReconcileOptions = {}
): Promise<CheckReport> {
  const guarded = readOnlyClient(client, () => undefined);
  // The key's files: only their size and the id file are read, and nothing is written.
  const accountKey = options.accountKey
    ? {
        ...options.accountKey,
        files: readOnlyKeyFiles(options.accountKey.files, () => undefined),
      }
    : undefined;
  try {
    const result = await reconcile(guarded, desired, secrets, { accountKey });
    const lines = result.actions.map(
      (action) => `${WORDS[action.status] ?? 'differs'} ${action.kind} ${nameOf(action)}`
    );
    const count = (word: string): number => lines.filter((l) => l.startsWith(`${word} `)).length;
    const clean = lines.every((l) => l.startsWith('as-wanted '));
    lines.push(
      `summary ${count('as-wanted')} as-wanted, ${count('would-create')} would-create, ${count('differs')} differs`
    );
    return { code: clean ? 0 : 3, text: `${lines.join('\n')}\n` };
  } catch (error) {
    return { ...problemOf(error), text: '' };
  }
}
