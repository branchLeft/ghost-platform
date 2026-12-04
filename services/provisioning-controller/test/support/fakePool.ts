import type { SqlPool, SqlResult, SqlSession } from '../../src/index.js';

/** What a statement that reads answers with: rows, or an error to throw. */
export type Answer = (
  text: string,
  values: readonly unknown[] | undefined
) => Record<string, unknown>[] | Error;

/** A pool that records every statement and every release, and answers reads from a function. */
export class FakePool implements SqlPool {
  readonly log: string[] = [];
  readonly values: (readonly unknown[] | undefined)[] = [];
  readonly released: (Error | undefined)[] = [];
  failConnect: Error | undefined;
  failRollback = false;
  closed = false;

  constructor(private readonly answer: Answer) {}

  async connect(): Promise<SqlSession> {
    if (this.failConnect !== undefined) throw this.failConnect;
    return {
      query: async (text: string, values?: readonly unknown[]): Promise<SqlResult> => {
        this.log.push(text);
        if (text === 'ROLLBACK' && this.failRollback) throw new Error('rollback refused');
        if (['BEGIN READ ONLY', 'COMMIT', 'ROLLBACK'].includes(text) || text.startsWith('SET ')) {
          return { rows: [] };
        }
        this.values.push(values);
        const reply = this.answer(text, values);
        if (reply instanceof Error) throw reply;
        return { rows: reply };
      },
      release: (error?: Error) => {
        this.released.push(error);
      },
    };
  }
}

/** A database error as the driver reports it: a message that names things, and a SQLSTATE. */
export function databaseError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
