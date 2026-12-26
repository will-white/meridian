import { eq, sql } from "drizzle-orm";
import type { DbOrTx } from "../index.js";
import { security, type RowImage } from "../schema/index.js";
import { writeAudit, type AuditContext } from "./audit.js";
import { currentImages, type Journal, type JournalEntry } from "./importJournal.js";
import { loadAliases, requireSecurity, securityAuditJson } from "./securities.js";

/** Something the import created that the undo leaves in place, and why. */
export interface KeptMaster {
  kind: "security" | "payee" | "tag";
  name: string;
  reason: "in_use" | "edited";
}
export interface MastersResult {
  securities: string[];
  payees: string[];
  tags: string[];
  /** Other names and numbers it had learned for securities. */
  identifiers: number;
  kept: KeptMaster[];
}

/** Written by the price job and the row's own upkeep, not by the household. */
const UPKEEP = /^(updated_at|price_fetch|price_next_attempt|price_backfilled)/;
const edited = (now: RowImage, left: RowImage) => Object.keys(left).some((c) => !UPKEEP.test(c) && (now[c] ?? null) !== left[c]);

/**
 * Remove the payees, tags, securities and learned identifiers the import created that nothing
 * uses any more, once its rows are gone and the changed rows are back. One that is in use, or
 * that the household edited, stays; when a later import uses it, it becomes that import's to
 * remove, so undoing them all leaves none behind.
 */
export async function removeCreatedMasters(tx: DbOrTx, journal: Journal, audit: AuditContext): Promise<MastersResult> {
  const out: MastersResult = { securities: [], payees: [], tags: [], identifiers: 0, kept: [] };
  const created = (table: "payee" | "tag" | "security" | "security_alias") => journal.of(table).filter((e) => e.before === null && e.after !== null);

  const aliases = created("security_alias");
  const aliasNow = await currentImages(tx, "security_alias", aliases.map((e) => e.key));
  for (const e of aliases) {
    const now = aliasNow.get(e.key);
    // Moved to another security since (a merge): the household's.
    if (!now || edited(now, e.after!)) continue;
    await tx.execute(sql`delete from security_alias where id = ${e.key}::uuid`);
    out.identifiers++;
  }

  for (const table of ["payee", "tag", "security"] as const) {
    const entries = created(table);
    const now = await currentImages(tx, table, entries.map((e) => e.key));
    for (const e of entries) {
      const row = now.get(e.key);
      if (!row) continue;
      const name = table === "security" ? (row["ticker"] ?? row["name"]!) : row["name"]!;
      const used = await inUse(tx, journal.importLogId, table, e.key);
      if (used) await handToLaterImport(tx, journal, e);
      if (used || edited(row, e.after!)) {
        out.kept.push({ kind: table, name, reason: used ? "in_use" : "edited" });
        continue;
      }
      if (table === "security") {
        const before = await requireSecurity(tx, e.key);
        const known = (await loadAliases(tx, [e.key])).get(e.key) ?? [];
        await tx.delete(security).where(eq(security.id, e.key));
        await writeAudit(tx, { ...audit, entity: "security", entityId: e.key, action: "delete", before: securityAuditJson(before, known), after: null });
        out.securities.push(name);
      } else {
        await tx.execute(sql`delete from ${sql.identifier(table)} where id = ${e.key}::uuid`);
        (table === "payee" ? out.payees : out.tags).push(name);
      }
    }
  }
  return out;
}

/** Whether something other than derived rows (lots, implied and fetched prices, alerts, suggestions nobody answered) names it. */
async function inUse(tx: DbOrTx, importLogId: string, table: "payee" | "tag" | "security", id: string): Promise<boolean> {
  const query =
    table === "payee"
      ? sql`select 1 where exists (select 1 from "transaction" where payee_id = ${id}::uuid)
          or exists (select 1 from recurring where payee_id = ${id}::uuid and (status <> 'suggested' or source <> 'detected'))`
      : table === "tag"
        ? sql`select 1 where exists (select 1 from transaction_tag where tag_id = ${id}::uuid)`
        : sql`select 1 where exists (select 1 from investment_txn where security_id = ${id}::uuid)
            or exists (select 1 from holding_snapshot where security_id = ${id}::uuid)
            or exists (select 1 from price where security_id = ${id}::uuid and source = 'manual')
            or exists (select 1 from security_alias where security_id = ${id}::uuid)
            or exists (select 1 from security_allocation where security_id = ${id}::uuid)
            or exists (select 1 from household_setting where benchmark_security_id = ${id}::uuid)
            or exists (select 1 from account_reconciliation where rows::text like ${`%${id}%`})`;
  if ((await tx.execute(query)).length > 0) return true;
  // What undoing a later import would put back names it: a row that import removed, or changed and that is still there.
  const row = (name: "transaction" | "investment_txn" | "security_alias") => sql`(c.table_name = ${name} and exists (select 1 from ${sql.identifier(name)} r where r.id = c.row_key::uuid))`;
  const [pending] = await tx.execute<{ any: boolean }>(sql`
    select exists (select 1 from import_change c where c.import_log_id <> ${importLogId}::uuid and ${table === "tag" ? sql`c.table_name = 'transaction_tag' and c.before ->> 'tag_id' = ${id}` : sql`c.table_name in ('transaction', 'investment_txn', 'security_alias') and c.before ->> ${`${table}_id`} = ${id} and (c.after is null or ${row("transaction")} or ${row("investment_txn")} or ${row("security_alias")})`})
        or (${table === "security"} and exists (select 1 from import_log l where l.id <> ${importLogId}::uuid and ${heldByDay(id)})) as any`);
  return pending!.any;
}

/** An import whose day's record, to be put back, lists the security. */
const heldByDay = (id: string) => sql`not coalesce(l.stats, '{}'::jsonb) ? 'undoneAt' and (l.raw_payload #> '{before,day,was}')::text like ${`%${id}%`}`;

/** The newest import, not undone, whose rows name it: it removes it when it is undone. */
async function handToLaterImport(tx: DbOrTx, journal: Journal, e: JournalEntry): Promise<void> {
  const rows =
    e.table === "payee"
      ? sql`select import_log_id from "transaction" where payee_id = ${e.key}::uuid`
      : e.table === "tag"
        ? sql`select t.import_log_id from transaction_tag g join "transaction" t on t.id = g.transaction_id where g.tag_id = ${e.key}::uuid`
        : sql`select import_log_id from investment_txn where security_id = ${e.key}::uuid union all select import_log_id from holding_snapshot where security_id = ${e.key}::uuid`;
  const named = e.table === "tag" ? sql`c.table_name = 'transaction_tag' and c.row_key like ${`%:${e.key}`}` : sql`c.after ->> ${`${e.table}_id`} = ${e.key} or c.before ->> ${`${e.table}_id`} = ${e.key}`;
  const [heir] = await tx.execute<{ id: string }>(sql`
    select l.id::text as id from import_log l
    where l.id <> ${journal.importLogId}::uuid and not coalesce(l.stats, '{}'::jsonb) ? 'undoneAt'
      and (l.id in (${rows}) or exists (select 1 from import_change c where c.import_log_id = l.id and (${named})) or (${e.table === "security"} and ${heldByDay(e.key)}))
    order by l.started_at desc, l.id desc limit 1`);
  if (heir) await journal.give(tx, e, { importLogId: heir.id, seq: e.seq });
}
