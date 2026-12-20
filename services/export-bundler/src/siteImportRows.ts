/**
 * Deleting rows from Ghost's own database for the reset. Ghost's foreign keys do not all cascade (a post
 * is held by `posts_authors`, a member by several tables), so the rows that refuse a delete are found
 * from the database's own key list and removed first, children before parents. Keys that cascade or
 * set null are left to the database. Only the query builder is used: no SQL text.
 */
export interface Query extends PromiseLike<Record<string, unknown>[]> {
  where(columns: Record<string, unknown>): Query;
  whereIn(column: string, values: readonly string[]): Query;
  join(table: string, left: string, right: string): Query;
  count(spec: string): Query;
  first(...columns: string[]): Promise<Record<string, unknown> | undefined>;
  insert(rows: readonly Record<string, unknown>[]): Promise<unknown>;
  whereNotIn(column: string, values: readonly string[]): Query;
  select(...columns: string[]): Query;
  max(spec: string): Query;
  orderBy(column: string): Query;
  limit(rows: number): Query;
  offset(rows: number): Query;
  del(): Promise<unknown>;
}

export type Builder = (table: string) => Query;

interface Child {
  readonly table: string;
  readonly column: string;
}

const CHUNK = 500;

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

/** The tables whose rows hold a key to this table that the database would refuse to leave dangling. */
async function blockingChildren(
  db: Builder,
  schema: string,
  parent: string,
  cache: Map<string, Child[]>
): Promise<Child[]> {
  const known = cache.get(parent);
  if (known !== undefined) return known;
  const rules = await db('information_schema.REFERENTIAL_CONSTRAINTS')
    .where({ CONSTRAINT_SCHEMA: schema, REFERENCED_TABLE_NAME: parent })
    .whereIn('DELETE_RULE', ['RESTRICT', 'NO ACTION'])
    .select('CONSTRAINT_NAME', 'TABLE_NAME');
  const names = new Set(rules.map((r) => `${String(r.TABLE_NAME)}/${String(r.CONSTRAINT_NAME)}`));
  const columns = await db('information_schema.KEY_COLUMN_USAGE')
    .where({ TABLE_SCHEMA: schema, REFERENCED_TABLE_NAME: parent })
    .select('CONSTRAINT_NAME', 'TABLE_NAME', 'COLUMN_NAME');
  const children = columns
    .filter((c) => names.has(`${String(c.TABLE_NAME)}/${String(c.CONSTRAINT_NAME)}`))
    .map((c) => ({ table: String(c.TABLE_NAME), column: String(c.COLUMN_NAME) }));
  cache.set(parent, children);
  return children;
}

/** Deletes these rows of `table` (by id), after the rows that block it. */
export async function deleteRowsById(
  db: Builder,
  schema: string,
  table: string,
  ids: readonly string[],
  cache: Map<string, Child[]> = new Map()
): Promise<void> {
  if (ids.length === 0) return;
  for (const child of await blockingChildren(db, schema, table, cache)) {
    for (const part of chunks(ids)) {
      const rows = await db(child.table).whereIn(child.column, part).select('id');
      await deleteRowsById(
        db,
        schema,
        child.table,
        rows.map((r) => String(r.id)),
        cache
      );
    }
  }
  for (const part of chunks(ids)) await db(table).whereIn('id', part).del();
}

/** Deletes every row of `table` whose id the keep list does not name. */
export async function deleteRowsNotIn(
  db: Builder,
  schema: string,
  table: string,
  keep: readonly string[]
): Promise<void> {
  const all = (await db(table).select('id')).map((r) => String(r.id));
  const kept = new Set(keep);
  await deleteRowsById(
    db,
    schema,
    table,
    all.filter((id) => !kept.has(id))
  );
}
