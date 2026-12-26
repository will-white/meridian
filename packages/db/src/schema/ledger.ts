import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { account } from "./accounts.js";
import { importLog } from "./sources.js";

export const BUCKETS = ["income", "bills", "savings", "spending"] as const;
/** `investment`: Phase 3 synthetic income rows (`investment_income_feed = create`), keyed `inv:<investment_txn id>`. */
export const TRANSACTION_SOURCES = ["simplefin", "csv", "manual", "investment"] as const;

/**
 * Minimal category table, pulled forward from Phase 2 so Phase 1 can categorize
 * and rules can set a category. `category_group` and `month_plan` arrive in Phase 2.
 */
export const category = pgTable(
  "category",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    bucket: text("bucket", { enum: BUCKETS }).notNull().default("spending"),
    hidden: boolean("hidden").notNull().default(false),
    /** Phase 2: group within the bucket (nullable; ungrouped rows render after the groups). */
    groupId: uuid("group_id"),
    position: integer("position").notNull().default(0),
    /** none | surplus (carry max(0, remaining)) | all (carry remaining, may be negative). Income is always none. */
    rolloverMode: text("rollover_mode", { enum: ["none", "surplus", "all"] }).notNull().default("none"),
    /** Month (YYYY-MM) the carry chain starts; null = household plan_start_month. */
    rolloverFromMonth: text("rollover_from_month"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("category_group_position_idx").on(t.groupId, t.position), index("category_bucket_position_idx").on(t.bucket, t.position)],
);

export const payee = pgTable("payee", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  /** Raw descriptions or former payee names that map to this payee. */
  aliases: jsonb("aliases").$type<string[]>().notNull().default([]),
  defaultCategoryId: uuid("default_category_id").references(() => category.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const transaction = pgTable(
  "transaction",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull().references(() => account.id, { onDelete: "cascade" }),
    /** SimpleFIN transaction id, a CSV content hash, `inv:<investment_txn id>` for feed rows, or null for manual entries. */
    externalId: text("external_id"),
    source: text("source", { enum: TRANSACTION_SOURCES }).notNull(),
    importLogId: uuid("import_log_id").references(() => importLog.id, { onDelete: "set null" }),
    date: date("date").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    /** Positive = money in, negative = money out. Cents as bigint. */
    amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
    payeeId: uuid("payee_id").references(() => payee.id, { onDelete: "set null" }),
    /** True once the user picked the payee by hand; sync and rules then leave it alone. */
    payeeLocked: boolean("payee_locked").notNull().default(false),
    rawDescription: text("raw_description").notNull(),
    memo: text("memo"),
    categoryId: uuid("category_id").references(() => category.id, { onDelete: "set null" }),
    /** True once the user categorized by hand; re-running rules never overrides it. */
    categoryLocked: boolean("category_locked").notNull().default(false),
    bucketOverride: text("bucket_override", { enum: BUCKETS }),
    pending: boolean("pending").notNull().default(false),
    /** Excluded from the budget. Set by pairing or by a rule, even when the other leg is not connected. */
    isTransfer: boolean("is_transfer").notNull().default(false),
    /** Two legs of a transfer share one pair id. */
    transferPairId: uuid("transfer_pair_id"),
    /**
     * A rule said this row is not a transfer (its "not a transfer" action): automatic pairing
     * leaves it alone, as it does a row categorized by hand. Set and cleared by the rules at
     * import and on demand; marking or pairing the row by hand clears it (audit
     * a10-conformance-ledger-03).
     */
    notTransfer: boolean("not_transfer").notNull().default(false),
    /**
     * The household decided by hand whether this row is a transfer: marked it one, marked it not
     * one, paired it, or linked it to an investment row. The rules then leave its transfer state
     * alone, and a row the household said is not a transfer is not paired automatically (audit
     * a10-conformance-ledger-03, second round). Cleared when a pair the household did not make
     * is released, and on the other leg of a pair the household undoes.
     */
    transferLocked: boolean("transfer_locked").notNull().default(false),
    /**
     * For a pending row stored from an item without a date of its own (dated by the day it was
     * first seen, decision 108): the last day the feed listed it. Its posted form is matched
     * against the days from `date` to this one (audit a10-conformance-ledger-05, second round).
     * Null for a dated item and once the row posts.
     */
    pendingSeenThrough: date("pending_seen_through"),
    /** Phase 2: the recurring item this charge belongs to (set by the detector/matcher). */
    recurringId: uuid("recurring_id"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("transaction_account_external_idx").on(t.accountId, t.externalId),
    index("transaction_account_date_idx").on(t.accountId, t.date),
    index("transaction_date_idx").on(t.date),
    index("transaction_payee_idx").on(t.payeeId),
    index("transaction_category_idx").on(t.categoryId),
    index("transaction_transfer_pair_idx").on(t.transferPairId),
    index("transaction_recurring_idx").on(t.recurringId),
    index("transaction_payee_date_idx").on(t.payeeId, t.date),
  ],
);

export const split = pgTable(
  "split",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    transactionId: uuid("transaction_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
    categoryId: uuid("category_id").references(() => category.id, { onDelete: "set null" }),
    amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
    memo: text("memo"),
  },
  // Deleting a transaction or a category looks its splits up through the foreign key (phase-6 design §5.2).
  (t) => [index("split_transaction_idx").on(t.transactionId), index("split_category_idx").on(t.categoryId)],
);

/** Ordered rules: conditions (payee/description/amount/account/day) -> actions (set payee, category, tags, transfer). */
export const rule = pgTable("rule", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().default(""),
  position: integer("position").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  conditions: jsonb("conditions").$type<Record<string, unknown>>().notNull(),
  actions: jsonb("actions").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tag = pgTable("tag", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
});

export const transactionTag = pgTable(
  "transaction_tag",
  {
    transactionId: uuid("transaction_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id").notNull().references(() => tag.id, { onDelete: "cascade" }),
  },
  // The key leads with the transaction; deleting or filtering by a tag needs its own index.
  (t) => [primaryKey({ columns: [t.transactionId, t.tagId] }), index("transaction_tag_tag_idx").on(t.tagId)],
);

/**
 * Audit a5-ingest-transfers: an external id the ledger knows under another row of the account,
 * or one the household removed.
 *
 * - A bank CSV row that is the same purchase as a row the feed (or the household) already has
 *   is not inserted; its id is kept here, pointing at that row, so a re-import finds it.
 * - A feed row that took over a CSV row keeps the CSV id here; a pending id whose posted form
 *   took over its row (both listed at once) is kept so the feed's pending copy is ignored.
 * - `transaction_id` null: the household deleted the row, and the id is ignored when the feed
 *   or a file brings it again.
 *
 * An id is either some row's `transaction.external_id` or here, never both.
 */
export const transactionAlias = pgTable(
  "transaction_alias",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull().references(() => account.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    transactionId: uuid("transaction_id").references(() => transaction.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["simplefin", "csv"] }).notNull(),
    /** The import that recorded it (undoing a CSV import removes the ids it recorded). */
    importLogId: uuid("import_log_id").references(() => importLog.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("transaction_alias_account_external_idx").on(t.accountId, t.externalId),
    index("transaction_alias_transaction_idx").on(t.transactionId),
    index("transaction_alias_import_log_idx").on(t.importLogId),
  ],
);

/**
 * Audit a5-ingest-transfers-04: two rows the household said are not one transfer
 * ("transfer · undo"). Automatic pairing never pairs them with each other again. The smaller
 * id comes first.
 */
export const transferDismissal = pgTable(
  "transfer_dismissal",
  {
    firstId: uuid("first_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
    secondId: uuid("second_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.firstId, t.secondId] }), index("transfer_dismissal_second_idx").on(t.secondId)],
);

/**
 * Two rows of one account that may be the same purchase (docs/improvements.md, "The end of a
 * history"): `history_id` came with another app's history, `bank_id` with the bank feed, for the
 * same amount within days, under texts that share nothing. Both stay in the ledger until the
 * household answers: "same purchase" folds the first into the second, and this row goes with it;
 * "two purchases" sets `two_at`, and the two are never asked about again.
 */
export const purchaseQuestion = pgTable(
  "purchase_question",
  {
    historyId: uuid("history_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
    bankId: uuid("bank_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull().defaultNow(),
    twoAt: timestamp("two_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.historyId, t.bankId] }), index("purchase_question_bank_idx").on(t.bankId)],
);
