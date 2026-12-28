import { sql } from "drizzle-orm";
import type { DbOrTx } from "../index.js";
import type { JournalTable, RowImage } from "../schema/index.js";

/**
 * The journal of an import (`import_change`; docs/improvements.md, import lane): what the import of
 * a file did to each row, written by a trigger while `journaled` runs, and the reading of it that
 * `undoImport` needs. A change goes back only where the row still is as the import left it; where a
 * later import changed the same thing, that import's journal takes over the older value instead,
 * so imports can be undone in any order and the last undo ends at the value before the first.
 */

/** Run `write` with every change of a journal table recorded for the import. Without an id the journal in progress goes on; with "" nothing is recorded meanwhile. */
export async function journaled<T>(tx: DbOrTx, importLogId: string | null | undefined, write: () => Promise<T>): Promise<T> {
  if (importLogId === null || importLogId === undefined) return write();
  const [was] = await tx.execute<{ id: string | null }>(sql`select current_setting('meridian.import_log_id', true) as id`);
  await tx.execute(sql`select set_config('meridian.import_log_id', ${importLogId}, true)`);
  const result = await write();
  // Not after an error: the transaction is over then, and the setting with it.
  await tx.execute(sql`select set_config('meridian.import_log_id', ${was?.id ?? ""}, true)`);
  return result;
}

/**
 * Keep the bank rows linked to the account's income as they are, although the import may not
 * change them: the worker's income feed gives such a row its category once the import makes its
 * dividend cash income, and an undo takes that back. No-op outside `journaled`.
 */
export async function noteIncomeRows(tx: DbOrTx, accountId: string): Promise<void> {
  await tx.execute(sql`
    insert into import_change (import_log_id, table_name, row_key, before, after)
    select current_setting('meridian.import_log_id')::uuid, 'transaction', t.id::text, import_image(to_jsonb(t)), import_image(to_jsonb(t))
    from investment_txn i join "transaction" t on t.id = i.ledger_transaction_id
    where coalesce(current_setting('meridian.import_log_id', true), '') <> ''
      and i.account_id = ${accountId}::uuid and i.type in ('dividend', 'interest') and t.source <> 'investment' and not t.category_locked
      and t.category_id is distinct from (select investment_income_category_id from household_setting where id = 1)
    on conflict do nothing`);
}

export const chunks = <T>(items: readonly T[], size = 500): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

export interface JournalEntry {
  importLogId: string;
  table: JournalTable;
  key: string;
  seq: number;
  before: RowImage | null;
  after: RowImage | null;
}

/** Where a set of columns stands against what the import left in them. */
export type Standing =
  /** As the import left it. */
  | { at: "same" }
  /** A later import, not undone, changed it: its journal is where the older value goes. */
  | { at: "later"; by: { importLogId: string; seq: number } }
  /** Changed since by the household or the bank feed. */
  | { at: "since" };

const pick = (image: RowImage, columns: readonly string[]): RowImage => Object.fromEntries(columns.filter((c) => c in image).map((c) => [c, image[c]!]));
const same = (a: RowImage, b: RowImage, columns: readonly string[]) => columns.every((c) => (a[c] ?? null) === (b[c] ?? null));

/** The columns of `columns` an entry changed. */
export const changedColumns = (e: JournalEntry, columns: readonly string[]): string[] => (e.before && e.after ? columns.filter((c) => (e.before![c] ?? null) !== (e.after![c] ?? null)) : []);

/** One import's journal, with the entries of later imports for the same rows. */
export class Journal {
  private readonly touched = new Set<JournalEntry>();
  private constructor(
    readonly importLogId: string,
    readonly entries: readonly JournalEntry[],
    private readonly laters: ReadonlyMap<string, JournalEntry[]>,
  ) {}

  /** Rows the import made by the thousand are left out: their own `import_log_id` finds them. */
  static async load(tx: DbOrTx, importLogId: string): Promise<Journal> {
    const read = (rows: ReadonlyArray<{ import_log_id: string; table_name: string; row_key: string; seq: string; before: RowImage | null; after: RowImage | null }>) =>
      rows.map((r): JournalEntry => ({ importLogId: r.import_log_id, table: r.table_name as JournalTable, key: r.row_key, seq: Number(r.seq), before: r.before, after: r.after }));
    const entries = read(
      await tx.execute(sql`
        select import_log_id, table_name, row_key, seq, before, after from import_change
        where import_log_id = ${importLogId}::uuid
          and (before is not null or (after is not null and table_name in ('payee', 'tag', 'security', 'security_alias', 'category', 'category_group', 'account', 'transaction_tag', 'transfer_dismissal')))
        order by seq`),
    );
    const later = read(
      await tx.execute(sql`
        select l.import_log_id, l.table_name, l.row_key, l.seq, l.before, l.after
        from import_change l join import_change e on e.table_name = l.table_name and e.row_key = l.row_key
        where e.import_log_id = ${importLogId}::uuid and l.import_log_id <> e.import_log_id and l.seq > e.seq and e.before is not null and l.before is not null
        order by l.seq`),
    );
    const laters = new Map<string, JournalEntry[]>();
    for (const l of later) {
      const key = `${l.table}:${l.key}`;
      const list = laters.get(key);
      if (list) list.push(l);
      else laters.set(key, [l]);
    }
    return new Journal(importLogId, entries, laters);
  }

  of(table: JournalTable): JournalEntry[] {
    return this.entries.filter((e) => e.table === table);
  }

  private latersOf(e: JournalEntry): JournalEntry[] {
    return this.laters.get(`${e.table}:${e.key}`) ?? [];
  }

  /** Where the entry's columns stand, given the row as it is now (undefined: it is gone). */
  standing(e: JournalEntry, columns: readonly string[], now: RowImage | undefined): Standing {
    const left = e.after!;
    for (const l of this.latersOf(e)) {
      if (!same(l.before!, left, columns)) return { at: "since" };
      if (l.after === null || !same(l.after, left, columns)) return { at: "later", by: { importLogId: l.importLogId, seq: l.seq } };
    }
    return now && same(now, left, columns) ? { at: "same" } : { at: "since" };
  }

  /**
   * Hand the entry's former values of `columns` on: to every later import that found and left them
   * alone, and to the one that changed them (or, when its trade changed and this row follows it,
   * to that import although it did not touch this row). `along` are columns that go with the others
   * although something else may have written them in between.
   */
  async handOn(tx: DbOrTx, e: JournalEntry, columns: readonly string[], standing: Standing, along: readonly string[] = []): Promise<void> {
    if (standing.at === "since") return;
    const own = pick(e.before!, columns);
    const value = { ...own, ...pick(e.before!, along) };
    const left = e.after!;
    for (const l of this.latersOf(e)) {
      if (!same(l.before!, left, columns)) return;
      if (standing.at === "later" && l.seq > standing.by.seq) break;
      const stops = standing.at === "later" && l.importLogId === standing.by.importLogId;
      const unchanged = l.after !== null && same(l.after, left, columns);
      const followed = l.after === null ? [] : along.filter((c) => (l.before![c] ?? null) === (l.after![c] ?? null));
      l.before = { ...l.before, ...value };
      if (unchanged && !stops) l.after = { ...l.after, ...own, ...pick(value, followed) };
      this.touched.add(l);
      if (stops) return;
    }
    if (standing.at === "later") {
      await tx.execute(sql`
        insert into import_change (import_log_id, table_name, row_key, seq, before, after)
        values (${standing.by.importLogId}::uuid, ${e.table}, ${e.key}, ${standing.by.seq}, ${json({ ...left, ...value })}, ${json(left)})
        on conflict (import_log_id, table_name, row_key) do update set before = import_change.before || ${json(value)}`);
    }
  }

  /** Make an entry (a dropped split line, a security still in use) another import's to undo. */
  async give(tx: DbOrTx, e: JournalEntry, to: { importLogId: string; seq: number }): Promise<void> {
    await tx.execute(sql`
      insert into import_change (import_log_id, table_name, row_key, seq, before, after)
      values (${to.importLogId}::uuid, ${e.table}, ${e.key}, ${to.seq}, ${json(e.before)}, ${json(e.after)})
      on conflict (import_log_id, table_name, row_key) do update set before = excluded.before`);
  }

  /** Write what `handOn` changed. */
  async flush(tx: DbOrTx): Promise<void> {
    for (const l of this.touched) {
      await tx.execute(sql`update import_change set before = ${json(l.before)}, after = ${json(l.after)} where import_log_id = ${l.importLogId}::uuid and table_name = ${l.table} and row_key = ${l.key}`);
    }
    this.touched.clear();
  }

  /** The import is undone: nothing of it is left to put back. */
  async drop(tx: DbOrTx): Promise<void> {
    await tx.execute(sql`delete from import_change where import_log_id = ${this.importLogId}::uuid`);
  }
}

/**
 * An undo changed columns of a row that imports still to be undone had found or left as they were:
 * their journals follow, from the newest back to the one that made the values. Without this they
 * would take the change for the household's.
 */
export async function followInJournals(tx: DbOrTx, table: "transaction" | "investment_txn", id: string, columns: readonly string[], was: RowImage, now: RowImage): Promise<void> {
  if (same(was, now, columns)) return;
  const value = sql`${JSON.stringify(Object.fromEntries(columns.map((c) => [c, now[c] ?? null])))}::text::jsonb`;
  const entries = await tx.execute<{ import_log_id: string; before: RowImage | null; after: RowImage | null }>(sql`select import_log_id::text as import_log_id, before, after from import_change where table_name = ${table} and row_key = ${id} order by seq desc`);
  for (const e of entries) {
    if (!e.after || !same(e.after, was, columns)) return;
    const through = e.before !== null && same(e.before, was, columns);
    await tx.execute(sql`update import_change set after = after || ${value} ${through ? sql`, before = before || ${value}` : sql``} where import_log_id = ${e.import_log_id}::uuid and table_name = ${table} and row_key = ${id}`);
    if (!through) return;
  }
}

const json = (image: RowImage | null) => (image === null ? sql`null::jsonb` : sql`${JSON.stringify(image)}::text::jsonb`);

// ---- Rows as images ----

const typesOf = new Map<JournalTable, Map<string, string>>();

/** The columns of a table with their types, from the catalog: read once per process. */
async function columnTypes(tx: DbOrTx, table: JournalTable): Promise<Map<string, string>> {
  const known = typesOf.get(table);
  if (known) return known;
  const rows = await tx.execute<{ name: string; type: string }>(sql`
    select attname as name, format_type(atttypid, atttypmod) as type from pg_attribute
    where attrelid = ${`"${table}"`}::regclass and attnum > 0 and not attisdropped`);
  const types = new Map(rows.map((r) => [r.name, r.type]));
  typesOf.set(table, types);
  return types;
}

/** The rows with these ids as they are now, locked. The caller's transaction runs in UTC, as the journal does. */
export async function currentImages(tx: DbOrTx, table: "transaction" | "investment_txn" | "payee" | "tag" | "security" | "security_alias" | "category" | "category_group" | "account", ids: readonly string[]): Promise<Map<string, RowImage>> {
  const out = new Map<string, RowImage>();
  for (const batch of chunks([...new Set(ids)])) {
    const rows = await tx.execute<{ id: string; image: RowImage }>(sql`select t.id::text as id, import_image(to_jsonb(t)) as image from ${sql.identifier(table)} t where t.id in ${batch} for update`);
    for (const r of rows) out.set(r.id, r.image);
  }
  return out;
}

/** Write columns of a row back from an image. */
export async function writeColumns(tx: DbOrTx, table: "transaction" | "investment_txn", id: string, values: RowImage): Promise<void> {
  const types = await columnTypes(tx, table);
  const sets = Object.entries(values).flatMap(([c, v]) => (types.has(c) ? [sql`${sql.identifier(c)} = ${v}::text::${sql.raw(types.get(c)!)}`] : []));
  if (sets.length > 0) await tx.execute(sql`update ${sql.identifier(table)} set ${sql.join(sets, sql`, `)}, updated_at = now() where id = ${id}::uuid`);
}

/** Put a removed row back under its own id. False when something is in its place. */
export async function insertImage(tx: DbOrTx, table: JournalTable, image: RowImage): Promise<boolean> {
  const types = await columnTypes(tx, table);
  const columns = Object.keys(image).filter((c) => types.has(c));
  const rows = await tx.execute(sql`
    insert into ${sql.identifier(table)} (${sql.join(columns.map((c) => sql.identifier(c)), sql`, `)})
    values (${sql.join(columns.map((c) => sql`${image[c]!}::text::${sql.raw(types.get(c)!)}`), sql`, `)})
    on conflict do nothing returning 1`);
  return rows.length > 0;
}

/** Of these ids, the ones a table still has. */
export async function existingIds(tx: DbOrTx, table: "transaction" | "investment_txn" | "category" | "payee" | "tag" | "security" | "account" | "import_log" | "recurring", ids: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const batch of chunks([...new Set(ids.filter((id): id is string => !!id))])) {
    for (const r of await tx.execute<{ id: string }>(sql`select id::text as id from ${sql.identifier(table)} where id in ${batch}`)) out.add(r.id);
  }
  return out;
}
