import { sql } from "drizzle-orm";
import type { IsoDate } from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import type { JournalTable, RowImage } from "../schema/index.js";
import { changedColumns, chunks, currentImages, existingIds, followInJournals, insertImage, writeColumns, type Journal, type JournalEntry, type Standing } from "./importJournal.js";
import { dropSplitsAfterAmountChange } from "./transactions.js";

/**
 * Putting back the rows an import changed or dropped, from its journal (`undoImport`; the rules
 * are in docs/improvements.md, import lane). Columns that belong together go back together, and
 * only where they still are as the import left them.
 */

/** The bank's own columns of a ledger row. */
const BANK = ["date", "amount_cents", "raw_description", "memo", "posted_at", "pending", "pending_seen_through"];
/** What the row counts as; split lines belong to it. */
export const CATEGORY = ["category_id", "category_locked", "is_transfer", "transfer_pair_id", "not_transfer", "transfer_locked"];
const LEDGER_OTHER = [["payee_id", "payee_locked"], ["notes"], ["bucket_override"], ["recurring_id"], ["source", "external_id", "import_log_id"]];
/** The trade itself, as a file states it. */
const TRADE = ["date", "sequence", "type", "security_id", "quantity", "price", "amount_cents", "fee_cents", "split_num", "split_den", "transfer_direction", "raw_description", "cost_basis_cents", "acquired_date"];
export const GROUP = ["transfer_group_id", "counterparty_account_id"];
const LINK = ["ledger_transaction_id"];

const SAME: Standing = { at: "same" };
const SINCE: Standing = { at: "since" };

export interface RestoreCounts {
  /** Rows whose own values (day, amount, text, security) went back. */
  rowsRestored: number;
  /** Rows the import changed that were changed again since, by hand or by the feed: left alone. */
  rowsChangedSince: number;
  /** Rows a later import changed again: its undo puts the older values back. */
  rowsLeftToLater: number;
  /** Rows that get their category, transfer mark or pair back. */
  categoriesRestored: number;
  /** Rows that get their split lines back, and rows changed since that end up without any. */
  splitsRestored: number;
  splitsLost: number;
  /** Sales that get their hand-picked lots back, or do not. */
  picksRestored: number;
  picksLost: number;
}

interface Group {
  entry: JournalEntry;
  columns: readonly string[];
  standing: Standing;
  /** Columns that go back with these, whatever wrote them since. */
  along?: readonly string[];
}

const get = (image: RowImage | null | undefined, column: string): string | null => image?.[column] ?? null;

export class RowRestore {
  readonly counts: RestoreCounts = { rowsRestored: 0, rowsChangedSince: 0, rowsLeftToLater: 0, categoriesRestored: 0, splitsRestored: 0, splitsLost: 0, picksRestored: 0, picksLost: 0 };
  /** Accounts whose lots depend on what changed. */
  readonly accounts = new Set<string>();
  /** Days of the ledger rows that changed. */
  readonly dates: IsoDate[] = [];
  /** Pair ids and transfer groups that may name one row now. */
  readonly pairs = new Set<string>();
  readonly groups = new Set<string>();
  /** Rows whose amount went back while their pair stays: the pair may no longer fit. */
  readonly unfit: string[] = [];

  private readonly tradeGroups: Group[] = [];
  private readonly ledgerGroups: Group[] = [];
  /** By investment row, and by the ledger rows it is or was linked to. */
  private readonly tradeFate = new Map<string, Standing>();
  private readonly linkedFate = new Map<string, Standing>();
  private tradesNow = new Set<string>();
  private ledgerNow = new Map<string, RowImage>();
  private readonly gone: Record<JournalTable, JournalEntry[]>;
  private readonly unpaired: Array<{ entry: JournalEntry; by: { importLogId: string; seq: number } }> = [];
  private pickIds: string[] = [];
  private pickSells = new Map<string, string>();

  private constructor(readonly journal: Journal) {
    const gone = (table: JournalTable) => journal.of(table).filter((e) => e.before !== null && e.after === null);
    this.gone = Object.fromEntries((["transaction", "split", "transaction_tag", "transaction_alias", "transfer_dismissal", "lot", "lot_pick", "payee", "tag", "security", "security_alias", "investment_txn"] as const).map((t) => [t, gone(t)])) as Record<JournalTable, JournalEntry[]>;
  }

  /** Decide what goes back, from the rows as they are before the undo changes anything. */
  static async plan(tx: DbOrTx, journal: Journal, options: { feedCategoryId: string | null }): Promise<RowRestore> {
    const plan = new RowRestore(journal);
    await plan.planTrades(tx);
    await plan.planLedger(tx, options);
    await plan.keepTogether(tx, plan.tradeGroups.filter((g) => g.columns === GROUP), "investment_txn", "transfer_group_id");
    await plan.keepTogether(tx, plan.ledgerGroups.filter((g) => g.columns === CATEGORY), "transaction", "transfer_pair_id");
    return plan;
  }

  private async planTrades(tx: DbOrTx): Promise<void> {
    const entries = this.journal.of("investment_txn").filter((e) => e.before && e.after);
    const now = await currentImages(tx, "investment_txn", entries.map((e) => e.key));
    this.tradesNow = new Set(now.keys());
    const securities = await existingIds(tx, "security", entries.map((e) => get(e.before, "security_id")));
    for (const entry of entries) {
      const row = now.get(entry.key);
      if (row) this.accounts.add(row["account_id"]!);
      let fate: Standing = SAME;
      const shaped = changedColumns(entry, TRADE).length > 0;
      if (shaped) {
        const former = get(entry.before, "security_id");
        const lost = get(row, "user_edited") === "true" || (former !== null && !securities.has(former));
        fate = lost ? SINCE : this.journal.standing(entry, TRADE, row);
        // Its register row goes back with it: the income feed may have linked the changed trade to another since. A link made by hand marks the trade as edited.
        this.tradeGroups.push({ entry, columns: TRADE, standing: fate, along: LINK });
      }
      for (const columns of shaped ? [GROUP] : [GROUP, LINK]) {
        if (changedColumns(entry, columns).length === 0) continue;
        // The pair belongs to the trade: it goes back only with it.
        const standing = shaped && fate.at !== "same" ? fate : this.journal.standing(entry, columns, row);
        this.tradeGroups.push({ entry, columns, standing });
        if (!shaped && fate.at === "same") fate = standing;
      }
      this.tradeFate.set(entry.key, fate);
      for (const image of [entry.before, entry.after]) {
        const linked = get(image, "ledger_transaction_id");
        if (linked) this.linkedFate.set(linked, fate);
      }
      for (const image of [entry.before, entry.after, row]) {
        const group = get(image, "transfer_group_id");
        if (group) this.groups.add(group);
      }
    }
  }

  private async planLedger(tx: DbOrTx, options: { feedCategoryId: string | null }): Promise<void> {
    const entries = this.journal.of("transaction").filter((e) => e.before && e.after);
    this.ledgerNow = await currentImages(tx, "transaction", entries.map((e) => e.key));
    const splitRows = new Set(this.gone.split.map((e) => get(e.before, "transaction_id")!));
    for (const entry of entries) {
      const now = this.ledgerNow.get(entry.key);
      for (const image of [entry.before, entry.after, now]) {
        const pair = get(image, "transfer_pair_id");
        if (pair) this.pairs.add(pair);
      }
      const tied = this.linkedFate.get(entry.key);
      const standingOf = (columns: readonly string[]): Standing => {
        const own = this.journal.standing(entry, columns, now);
        return own.at === "since" || !tied || tied.at === "same" ? own : tied;
      };
      const bank = changedColumns(entry, BANK);
      // Taken over by the bank feed since: its values are the bank's.
      const bankStanding = bank.length === 0 ? SAME : now && get(now, "source") !== get(entry.after, "source") ? SINCE : standingOf(BANK);
      if (bank.length > 0) this.ledgerGroups.push({ entry, columns: BANK, standing: bankStanding });
      if (changedColumns(entry, CATEGORY).length > 0 || splitRows.has(entry.key)) {
        const own = standingOf(CATEGORY);
        // Split lines and a pair fit one amount: they follow it.
        const standing = own.at !== "since" && bank.includes("amount_cents") && bankStanding.at !== "same" ? bankStanding : own;
        this.ledgerGroups.push({ entry, columns: CATEGORY, standing });
      } else if (options.feedCategoryId !== null && now && get(now, "category_id") === options.feedCategoryId && get(now, "category_locked") === "false" && get(entry.before, "category_id") !== options.feedCategoryId) {
        // The income feed gave the row its category since, because of what the import did (`noteIncomeRows`); its next pass does so again where it still applies.
        this.ledgerGroups.push({ entry, columns: ["category_id"], standing: SAME });
      }
      for (const columns of LEDGER_OTHER) if (changedColumns(entry, columns).length > 0) this.ledgerGroups.push({ entry, columns, standing: standingOf(columns) });
    }
  }

  /**
   * The two halves of a former pair go back in one undo: when one of them waits for a later import
   * to be undone, the other waits for the same one.
   */
  private async keepTogether(tx: DbOrTx, groups: readonly Group[], table: "transaction" | "investment_txn", column: "transfer_pair_id" | "transfer_group_id"): Promise<void> {
    const former = new Map<string, Group[]>();
    for (const g of groups) {
      const id = get(g.entry.before, column);
      if (id !== null && id !== get(g.entry.after, column)) former.set(id, [...(former.get(id) ?? []), g]);
    }
    if (former.size === 0) return;
    const waiting = new Map<string, { importLogId: string; seq: number }>();
    for (const ids of chunks([...former.keys()])) {
      const held = await tx.execute<{ pair: string; import_log_id: string; seq: string }>(sql`
        select before ->> ${column} as pair, import_log_id::text as import_log_id, seq from import_change
        where table_name = ${table} and import_log_id <> ${this.journal.importLogId}::uuid and before ->> ${column} in ${ids} and after ->> ${column} is distinct from before ->> ${column}`);
      for (const h of held) waiting.set(h.pair, { importLogId: h.import_log_id, seq: Number(h.seq) });
    }
    for (const [id, legs] of former) {
      const later = legs.map((g) => g.standing).find((s) => s.at === "later");
      const by = later?.at === "later" ? later.by : legs.length < 2 ? waiting.get(id) : undefined;
      if (by) for (const g of legs) if (g.standing.at === "same") g.standing = { at: "later", by };
    }
  }

  /** Put the rows back. The rows the import made are gone already; the caller rebuilds the lots afterwards. */
  async apply(tx: DbOrTx): Promise<void> {
    await this.returnLedgerRows(tx);
    await this.writeTrades(tx);
    await this.writeLedger(tx);
    await this.returnLinks(tx);
    await this.returnPicks(tx);
  }

  /** Ledger rows the import removed: they were written for an investment row it changed. */
  private async returnLedgerRows(tx: DbOrTx): Promise<void> {
    for (const e of this.gone.transaction) {
      const fate = this.linkedFate.get(e.key) ?? SAME;
      if (fate.at === "later") await this.journal.give(tx, e, fate.by);
      if (fate.at !== "same") continue;
      const [image] = await this.withLiveReferences(tx, [e.before!]);
      await insertImage(tx, "transaction", image!);
      this.dates.push(e.before!["date"]!);
      const pair = get(e.before, "transfer_pair_id");
      if (!pair) continue;
      this.pairs.add(pair);
      const other = this.ledgerGroups.find((g) => g.columns === CATEGORY && get(g.entry.before, "transfer_pair_id") === pair)?.standing;
      if (other?.at === "later") this.unpaired.push({ entry: e, by: other.by });
    }
  }

  /** Ledger rows that returned without their other half, which waits for a later import: undoing that one joins the two again. */
  async waitForPartners(tx: DbOrTx): Promise<void> {
    const now = await currentImages(tx, "transaction", this.unpaired.map((u) => u.entry.key));
    for (const { entry, by } of this.unpaired) {
      const row = now.get(entry.key);
      if (row && get(row, "transfer_pair_id") === null) await this.journal.give(tx, { ...entry, after: row }, by);
    }
  }

  private async writeTrades(tx: DbOrTx): Promise<void> {
    const values = await this.settle(tx, this.tradeGroups, (g, at) => {
      if (g.columns === TRADE) this.count(at, this.tradesNow.has(g.entry.key));
    });
    const images = [...values.values()];
    const accounts = await existingIds(tx, "account", images.map((v) => get(v, "counterparty_account_id")));
    const ledger = await existingIds(tx, "transaction", images.map((v) => get(v, "ledger_transaction_id")));
    // A bank row can move from one trade to another: every link lets go before any takes hold.
    for (const ids of chunks([...values].filter(([, v]) => "ledger_transaction_id" in v).map(([id]) => id))) await tx.execute(sql`update investment_txn set ledger_transaction_id = null where id in ${ids}`);
    const taken = new Set<string>();
    for (const ids of chunks([...ledger])) for (const r of await tx.execute<{ id: string }>(sql`select ledger_transaction_id::text as id from investment_txn where ledger_transaction_id in ${ids}`)) taken.add(r.id);
    for (const [id, v] of values) {
      const counterparty = get(v, "counterparty_account_id");
      if (counterparty && !accounts.has(counterparty)) v["counterparty_account_id"] = null;
      const link = get(v, "ledger_transaction_id");
      if (link && (!ledger.has(link) || taken.has(link))) v["ledger_transaction_id"] = null;
      await writeColumns(tx, "investment_txn", id, v);
    }
  }

  private async writeLedger(tx: DbOrTx): Promise<void> {
    // A mark stays while another investment row is linked to the row (linked since by hand).
    const marked = this.ledgerGroups.filter((g) => g.columns === CATEGORY && g.standing.at === "same" && get(g.entry.before, "is_transfer") === "false" && get(g.entry.after, "is_transfer") === "true" && get(g.entry.after, "transfer_pair_id") === null).map((g) => g.entry.key);
    for (const ids of chunks(marked)) {
      const linked = new Set((await tx.execute<{ id: string }>(sql`select ledger_transaction_id::text as id from investment_txn where type = 'transfer' and ledger_transaction_id in ${ids}`)).map((r) => r.id));
      for (const g of this.ledgerGroups) if (g.columns === CATEGORY && linked.has(g.entry.key)) g.standing = SINCE;
    }
    const splitsOf = new Map<string, JournalEntry[]>();
    for (const e of this.gone.split) {
      const id = get(e.before, "transaction_id")!;
      splitsOf.set(id, [...(splitsOf.get(id) ?? []), e]);
    }
    const splitNow = await this.rowsWithSplits(tx, [...splitsOf.keys()]);
    const amountBack = new Set<string>();
    const categoryBack = new Set<string>();
    const values = await this.settle(tx, this.ledgerGroups, (g, at) => {
      if (g.columns === BANK) {
        if (!this.linkedFate.has(g.entry.key)) this.count(at, this.ledgerNow.has(g.entry.key));
        if (at === "same" && changedColumns(g.entry, ["amount_cents"]).length > 0) amountBack.add(g.entry.key);
      } else if (at === "same" && g.columns === CATEGORY) {
        categoryBack.add(g.entry.key);
        if (this.ledgerNow.has(g.entry.key) && changedColumns(g.entry, CATEGORY).length > 0) this.counts.categoriesRestored++;
      }
    });
    const live = await this.withLiveReferences(tx, [...values.values()]);
    for (const [i, id] of [...values.keys()].entries()) {
      await writeColumns(tx, "transaction", id, live[i]!);
      for (const image of [this.ledgerNow.get(id), live[i]]) if (get(image, "date")) this.dates.push(image!["date"]!);
    }

    // Split lines. Lines entered since stand for the household's later word, unless the amount they add up to is gone.
    const fateOf = new Map(this.ledgerGroups.filter((g) => g.columns === CATEGORY).map((g) => [g.entry.key, g.standing]));
    const lost = new Set<string>();
    for (const id of amountBack) {
      if (categoryBack.has(id) && !splitNow.has(id)) continue;
      if (await dropSplitsAfterAmountChange(tx, id)) lost.add(id);
      if (!categoryBack.has(id)) this.unfit.push(id);
    }
    const rows = await existingIds(tx, "transaction", [...splitsOf.keys()]);
    for (const [id, lines] of splitsOf) {
      const fate = fateOf.get(id) ?? this.linkedFate.get(id) ?? SAME;
      if (fate.at === "later" && !(await this.droppedBy(tx, fate.by.importLogId, id))) {
        for (const e of lines) await this.journal.give(tx, e, fate.by);
        continue;
      }
      if (fate.at !== "same" || !rows.has(id) || splitNow.has(id)) {
        if (rows.has(id)) lost.add(id);
        continue;
      }
      for (const image of await this.withLiveReferences(tx, lines.map((e) => e.before!))) await insertImage(tx, "split", image);
      this.counts.splitsRestored++;
    }
    const splitStill = await this.rowsWithSplits(tx, [...lost]);
    this.counts.splitsLost = [...lost].filter((id) => !splitStill.has(id)).length;
  }

  /** Tags, bank ids and "not one transfer" notes: taken from rows that stay, or given back to rows that returned. */
  private async returnLinks(tx: DbOrTx): Promise<void> {
    for (const e of [...this.journal.of("transaction_tag"), ...this.journal.of("transfer_dismissal")]) {
      if (e.before !== null || e.after === null) continue;
      const [first, second] = e.key.split(":");
      if (e.table === "transaction_tag") await tx.execute(sql`delete from transaction_tag where transaction_id = ${first!}::uuid and tag_id = ${second!}::uuid`);
      else await tx.execute(sql`delete from transfer_dismissal where first_id = ${first!}::uuid and second_id = ${second!}::uuid`);
    }
    const gone = [...this.gone.transaction_tag, ...this.gone.transaction_alias, ...this.gone.transfer_dismissal];
    const owners = (e: JournalEntry) => (e.table === "transfer_dismissal" ? [get(e.before, "first_id"), get(e.before, "second_id")] : [get(e.before, "transaction_id")]);
    const rows = await existingIds(tx, "transaction", gone.flatMap(owners));
    const tags = await existingIds(tx, "tag", gone.map((e) => get(e.before, "tag_id")));
    for (const e of gone) {
      const ids = owners(e);
      const later = ids.map((id) => (id ? this.linkedFate.get(id) : undefined)).find((f) => f?.at === "later");
      if (later?.at === "later") await this.journal.give(tx, e, later.by);
      else if (ids.every((id) => id === null || rows.has(id)) && (e.table !== "transaction_tag" || tags.has(get(e.before, "tag_id")!))) {
        for (const image of await this.withLiveReferences(tx, [e.before!])) await insertImage(tx, e.table, image);
      }
    }
  }

  /** Lots picked by hand that the import dropped, with the lots they name under their own ids. */
  private async returnPicks(tx: DbOrTx): Promise<void> {
    const lots = new Map(this.gone.lot.map((e) => [e.key, e]));
    const openerOf = new Map([...lots].map(([id, e]) => [id, get(e.before, "opened_by_txn_id")!]));
    const pickedLots = this.gone.lot_pick.map((e) => get(e.before, "lot_id")!);
    for (const ids of chunks(pickedLots.filter((id) => !openerOf.has(id)))) {
      for (const r of await tx.execute<{ id: string; opener: string }>(sql`select id::text as id, opened_by_txn_id::text as opener from lot where id in ${ids}`)) openerOf.set(r.id, r.opener);
    }
    const fateOf = (...ids: Array<string | undefined>): Standing => {
      const fates = ids.map((id) => (id ? (this.tradeFate.get(id) ?? SAME) : SAME));
      return fates.find((f) => f.at === "since") ?? fates.find((f) => f.at === "later") ?? SAME;
    };
    const trades = await existingIds(tx, "investment_txn", [...openerOf.values(), ...this.gone.lot_pick.map((e) => get(e.before, "sell_txn_id"))]);
    const securities = await existingIds(tx, "security", [...lots.values()].map((e) => get(e.before, "security_id")));

    const inserted: RowImage[] = [];
    for (const e of lots.values()) {
      const fate = fateOf(openerOf.get(e.key));
      if (fate.at === "later") await this.journal.give(tx, e, fate.by);
      if (fate.at !== "same" || !trades.has(openerOf.get(e.key)!) || !securities.has(get(e.before, "security_id")!)) continue;
      if (await insertImage(tx, "lot", { ...e.before!, origin_lot_id: null })) inserted.push(e.before!);
      this.accounts.add(e.before!["account_id"]!);
    }
    for (const image of inserted) {
      const origin = get(image, "origin_lot_id");
      if (origin) await tx.execute(sql`update lot set origin_lot_id = ${origin}::uuid where id = ${image["id"]!}::uuid and exists (select 1 from lot o where o.id = ${origin}::uuid)`);
    }

    const bySell = new Map<string, JournalEntry[]>();
    for (const e of this.gone.lot_pick) {
      const sell = get(e.before, "sell_txn_id")!;
      bySell.set(sell, [...(bySell.get(sell) ?? []), e]);
    }
    for (const [sell, picks] of bySell) {
      const fate = fateOf(sell, ...picks.map((e) => openerOf.get(get(e.before, "lot_id")!)));
      if (fate.at === "later") {
        for (const e of picks) await this.journal.give(tx, e, fate.by);
        continue;
      }
      const repicked = (await tx.execute(sql`select 1 from lot_pick where sell_txn_id = ${sell}::uuid and id not in ${picks.map((e) => e.key)} limit 1`)).length > 0;
      let complete = fate.at === "same" && trades.has(sell) && !repicked;
      if (complete) {
        for (const e of picks) {
          const lot = await this.pickedLot(tx, e);
          if (!lot || !(await insertImage(tx, "lot_pick", { ...e.before!, lot_id: lot }))) complete = false;
          else this.pickIds.push(e.key);
        }
        const [row] = await tx.execute<{ account_id: string }>(sql`select account_id::text as account_id from investment_txn where id = ${sell}::uuid`);
        if (row) this.accounts.add(row.account_id);
      }
      if (complete) for (const e of picks) this.pickSells.set(e.key, sell);
      else this.counts.picksLost++;
    }
  }

  /** The lot a dropped pick named: under its own id, or as the same part of the same purchase. */
  private async pickedLot(tx: DbOrTx, e: JournalEntry): Promise<string | null> {
    const id = get(e.before, "lot_id")!;
    const known = this.gone.lot.find((l) => l.key === id)?.before;
    const [lot] = await tx.execute<{ id: string }>(sql`
      select id::text as id from lot
      where id = ${id}::uuid or (opened_by_txn_id = ${get(known, "opened_by_txn_id")}::uuid and ordinal = ${get(known, "ordinal")}::int)
      order by id = ${id}::uuid desc limit 1`);
    return lot?.id ?? null;
  }

  /**
   * After the lots were rebuilt: put back the picks that fell with a lot in between. Accounts with
   * share transfers both ways are built twice, and a lot can be missing after the first time. True
   * when the lots must be rebuilt once more.
   */
  async pickAgain(tx: DbOrTx): Promise<boolean> {
    let any = false;
    for (const e of this.gone.lot_pick.filter((x) => this.pickSells.has(x.key))) {
      const lot = await this.pickedLot(tx, e);
      if (lot && (await insertImage(tx, "lot_pick", { ...e.before!, lot_id: lot }))) any = true;
    }
    return any;
  }

  /** Then: which picks they still carry. */
  async countPicks(tx: DbOrTx): Promise<void> {
    const kept = new Set<string>();
    for (const ids of chunks(this.pickIds)) for (const r of await tx.execute<{ id: string }>(sql`select id::text as id from lot_pick where id in ${ids}`)) kept.add(r.id);
    const sells = new Map<string, boolean>();
    for (const [pick, sell] of this.pickSells) sells.set(sell, (sells.get(sell) ?? true) && kept.has(pick));
    for (const whole of sells.values()) {
      if (whole) this.counts.picksRestored++;
      else this.counts.picksLost++;
    }
  }

  /** Hand every group on to the later imports that need it, and collect by row what goes back now. */
  private async settle(tx: DbOrTx, groups: readonly Group[], seen: (g: Group, at: Standing["at"]) => void): Promise<Map<string, RowImage>> {
    const values = new Map<string, RowImage>();
    for (const g of groups) {
      await this.journal.handOn(tx, g.entry, g.columns, g.standing, g.along);
      seen(g, g.standing.at);
      if (g.standing.at !== "same") continue;
      const row = values.get(g.entry.key) ?? {};
      for (const c of [...g.columns, ...(g.along ?? [])]) if (c in g.entry.before!) row[c] = g.entry.before![c]!;
      values.set(g.entry.key, row);
    }
    return values;
  }

  /** A row that is gone, deleted or undone with the import that made it, is nothing to report. */
  private count(at: Standing["at"], there: boolean): void {
    if (at === "same") this.counts.rowsRestored++;
    else if (at === "later") this.counts.rowsLeftToLater++;
    else if (there) this.counts.rowsChangedSince++;
  }

  private async rowsWithSplits(tx: DbOrTx, ids: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const batch of chunks(ids)) for (const r of await tx.execute<{ id: string }>(sql`select distinct transaction_id::text as id from split where transaction_id in ${batch}`)) out.add(r.id);
    return out;
  }

  /** Whether a later import dropped split lines of the row too: then the household split it again in between. */
  private async droppedBy(tx: DbOrTx, importLogId: string, transactionId: string): Promise<boolean> {
    return (await tx.execute(sql`select 1 from import_change where import_log_id = ${importLogId}::uuid and table_name = 'split' and after is null and before ->> 'transaction_id' = ${transactionId} limit 1`)).length > 0;
  }

  /** Ledger images without the references to what the household has deleted since. */
  private async withLiveReferences(tx: DbOrTx, images: readonly RowImage[]): Promise<RowImage[]> {
    const live = {
      category_id: await existingIds(tx, "category", images.map((v) => get(v, "category_id"))),
      payee_id: await existingIds(tx, "payee", images.map((v) => get(v, "payee_id"))),
      recurring_id: await existingIds(tx, "recurring", images.map((v) => get(v, "recurring_id"))),
      import_log_id: await existingIds(tx, "import_log", images.map((v) => get(v, "import_log_id"))),
    };
    return images.map((image) => {
      const out = { ...image };
      for (const [column, ids] of Object.entries(live)) if (get(image, column) !== null && !ids.has(image[column]!)) out[column] = null;
      return out;
    });
  }
}

/**
 * Rows whose other half went with the undone import, and rows (`unfit`) whose amount went back
 * under a pair made since. Where a later import made the pair, the row goes back to what it was
 * before that, and the import's journal follows; the others are returned for the caller to
 * release as after any removal.
 */
export async function releaseFromLaterImports(tx: DbOrTx, pairIds: readonly string[], unfit: readonly string[]): Promise<string[]> {
  const rest: string[] = [];
  let open: Array<{ id: string; pair: string }> = [];
  for (const ids of chunks(unfit)) open.push(...(await tx.execute<{ id: string; pair: string }>(sql`
    select t.id::text as id, t.transfer_pair_id::text as pair from "transaction" t where t.id in ${ids} and t.transfer_pair_id is not null
      and not exists (select 1 from "transaction" o where o.transfer_pair_id = t.transfer_pair_id and o.id <> t.id and o.amount_cents = -t.amount_cents)`)));
  let pairs = new Set([...pairIds, ...open.map((r) => r.pair)]);
  for (let round = 0; round < 20 && (open.length > 0 || pairs.size > 0); round++) {
    const next = new Set<string>();
    if (open.length === 0) {
      for (const ids of chunks([...pairs])) open.push(...(await tx.execute<{ id: string; pair: string }>(sql`select min(id::text) as id, transfer_pair_id::text as pair from "transaction" where transfer_pair_id in ${ids} group by transfer_pair_id having count(*) = 1`)));
    } else for (const p of pairs) next.add(p);
    for (const { id, pair } of open) {
      if (rest.includes(id)) continue;
      const now = (await currentImages(tx, "transaction", [id])).get(id)!;
      const [made] = await tx.execute<{ import_log_id: string; before: RowImage; after: RowImage }>(sql`
        select import_log_id::text as import_log_id, before, after from import_change
        where table_name = 'transaction' and row_key = ${id} and after ->> 'transfer_pair_id' = ${pair} and before ->> 'transfer_pair_id' is distinct from ${pair} and before is not null
        order by seq desc limit 1`);
      if (!made || CATEGORY.some((c) => get(made.after, c) !== get(now, c)) || get(made.before, "amount_cents") !== get(now, "amount_cents")) {
        rest.push(id);
        continue;
      }
      const back: RowImage = Object.fromEntries(CATEGORY.map((c) => [c, get(made.before, c)]));
      const category = get(back, "category_id");
      if (category && !(await existingIds(tx, "category", [category])).has(category)) back["category_id"] = null;
      // The pair it had before that import is still broken up by it: only that import's undo joins the two again.
      const former = get(back, "transfer_pair_id");
      if (former && (await tx.execute(sql`select 1 from "transaction" where transfer_pair_id = ${former}::uuid limit 1`)).length === 0) {
        Object.assign(back, { transfer_pair_id: null, is_transfer: get(back, "transfer_locked") });
      }
      await writeColumns(tx, "transaction", id, back);
      await followInJournals(tx, "transaction", id, CATEGORY, now, back);
      const lines = await tx.execute<{ before: RowImage }>(sql`delete from import_change where import_log_id = ${made.import_log_id}::uuid and table_name = 'split' and after is null and before ->> 'transaction_id' = ${id} returning before`);
      for (const l of lines) {
        const line = get(l.before, "category_id");
        await insertImage(tx, "split", line && !(await existingIds(tx, "category", [line])).has(line) ? { ...l.before, category_id: null } : l.before);
      }
    }
    open = [];
    pairs = next;
  }
  return rest;
}
