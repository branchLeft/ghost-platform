import type pg from 'pg';

// Real sabotage of a database function: the text the server runs is changed, and afterwards that
// same text is put back. It is read from the server and never from a migration file, because a
// later migration can replace the function: a test that puts back an older text leaves every test
// after it running on a function without the newer rules, and still green.

/** One change of a function's text: `from` becomes `to`, and must occur exactly `times` times. */
export type Edit = readonly [from: string, to: string, times: number];

/** The definition the server holds now for `signature`, for example `portal.signups_waiting()`. */
export async function functionText(admin: pg.Pool, signature: string): Promise<string> {
  const found = await admin.query(
    'SELECT pg_get_functiondef(to_regprocedure($1)::oid) AS definition',
    [signature]
  );
  const text = (found.rows[0] as { definition: string | null }).definition;
  if (text === null) throw new Error(`the database holds no function ${signature}`);
  return text;
}

/** Runs `work` with `signature` changed as `edits` say, then puts back the text it had. */
export async function withFunctionChanged<T>(
  admin: pg.Pool,
  signature: string,
  edits: readonly Edit[],
  work: () => Promise<T>
): Promise<T> {
  const committed = await functionText(admin, signature);
  let changed = committed;
  for (const [from, to, times] of edits) {
    if (changed.split(from).length !== times + 1) {
      throw new Error(
        `the target must occur exactly ${times} time(s) in ${signature}: ${from.slice(0, 60)}`
      );
    }
    changed = changed.split(from).join(to);
  }
  await admin.query(changed);
  try {
    return await work();
  } finally {
    await admin.query(committed);
  }
}
