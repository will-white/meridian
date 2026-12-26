import { bigserial, boolean, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

export interface ConnectionError {
  code: string;
  message: string;
  accountId?: string;
  /** A `sync.gap` notice: the first and the last day it names (ISO dates). It stays on the connection until it is dismissed. */
  from?: string;
  to?: string;
}

/** Phase 3: what a csv connection's saved mapping describes. */
export const CSV_KINDS = ["bank", "positions", "trades"] as const;
export const IMPORT_LOG_KINDS = [
  "simplefin.claim",
  "simplefin.sync",
  "simplefin.balances",
  "csv",
  // Phase 3
  "csv.positions",
  "csv.trades",
  "simplefin.reprocess",
  "prices.fetch",
  // Phase 6: one statement of an OFX or QFX file
  "ofx",
  // Improvements: the whole export of another budgeting app
  "csv.history",
] as const;
export const JOB_TYPES = [
  "simplefin.claim",
  "simplefin.sync",
  "simplefin.balances",
  "rules.run",
  "recurring.detect",
  "plan.close_month",
  // Phase 3
  "simplefin.reprocess_holdings",
  "prices.fetch",
  "investments.valuation",
  "investments.income_feed",
  // Audit a5-ingest-transfers-13
  "simplefin.reprocess_transactions",
  // Improvements: the history of another budgeting app
  "import.history",
  // Phase 4
  "retirement.simulate",
  // Phase 5
  "retirement.study",
] as const;

/** A data source: a SimpleFIN access URL, a CSV mapping profile, or manual entry. */
export const connection = pgTable("connection", {
  id: uuid("id").primaryKey().defaultRandom(),
  type: text("type", { enum: ["simplefin", "csv", "manual"] }).notNull(),
  name: text("name").notNull(),
  /** AES-256-GCM ciphertext of the SimpleFIN Access URL. Never logged, never stored in clear. */
  accessUrlEnc: text("access_url_enc"),
  /** AES-256-GCM ciphertext of a pasted setup token, waiting for the worker to claim it. Cleared after the claim. */
  claimTokenEnc: text("claim_token_enc"),
  /** For csv connections: the saved column mapping for one institution (of the kind in `csv_kind`). */
  csvMapping: jsonb("csv_mapping").$type<Record<string, unknown>>(),
  /** Phase 3: bank | positions | trades; existing rows are `bank` by the default. */
  csvKind: text("csv_kind", { enum: CSV_KINDS }).notNull().default("bank"),
  status: text("status", { enum: ["ok", "claiming", "auth_required", "error", "disabled"] }).notNull().default("ok"),
  /** When a sync (or a csv import) last succeeded. */
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  /**
   * When a sync last ran to its end, whether it worked or not. Scheduled syncs are spaced
   * from this, so a connection that fails is asked no more often than one that works.
   */
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  /**
   * The Bridge refused the access URL (403) or asked for payment (402): trying again cannot
   * help, so the scheduler leaves the connection alone until a sync the household starts
   * succeeds, or the connection is switched back on.
   */
  syncPaused: boolean("sync_paused").notNull().default(false),
  /**
   * High-water mark: the day through which every account's transactions are complete. It
   * moves only after a response with no connection or account problem and no stale account
   * (`highWaterMarkAfterSync`); the next window starts 7 days before it.
   */
  syncedThrough: date("synced_through"),
  lastError: text("last_error"),
  /**
   * SimpleFIN errlist entries (and holdings notes) from the last successful sync, sanitized;
   * emptied when a sync fails. `sync.gap` notices are the exception: they name days no later
   * sync asks for, so they stay until the household dismisses them (`lastErrorsKeepingSyncGaps`).
   */
  lastErrors: jsonb("last_errors").$type<ConnectionError[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Every raw import response is kept so it can be re-processed. Removing the connection or the
 * CSV mapping profile an import came through keeps it (`connection_id` becomes null; audit
 * a10-conformance-ledger-04): the responses are what Re-read transactions and reopening a closed
 * account replay, and a CSV import is undone through its log. A connection added again takes
 * over the stored responses that list one of its accounts.
 */
export const importLog = pgTable(
  "import_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id").references(() => connection.id, { onDelete: "set null" }),
    kind: text("kind", { enum: IMPORT_LOG_KINDS }).notNull(),
    status: text("status", { enum: ["running", "ok", "error"] }).notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** Raw SimpleFIN response or the CSV text, as received (a response that is not JSON as `{ notJson }`; NUL characters and unpaired surrogates, which jsonb refuses, as U+FFFD; nesting deeper than 1000 levels as a marker, audit decision 123). */
    rawPayload: jsonb("raw_payload"),
    /** Counts. An `ofx` row also holds `ofxKey`, a text (the statement's account, hashed), written and read in SQL only (`ofxImport.ts`). */
    stats: jsonb("stats").$type<Record<string, number>>(),
    errors: jsonb("errors").$type<ConnectionError[]>().notNull().default([]),
    message: text("message"),
  },
  (t) => [index("import_log_connection_idx").on(t.connectionId, t.startedAt)],
);

/** The tables whose rows an import's journal keeps (`import_change`): the ones with a journal trigger. */
export const JOURNAL_TABLES = [
  "transaction",
  "split",
  "transaction_tag",
  "transaction_alias",
  "transfer_dismissal",
  "payee",
  "tag",
  "security",
  "security_alias",
  "investment_txn",
  "lot",
  "lot_pick",
  // Only what an import creates (docs/improvements.md, import lane, 3).
  "category",
  "category_group",
  "account",
] as const;
export type JournalTable = (typeof JOURNAL_TABLES)[number];
/** A row as the journal keeps it: every column as text, by its name in the database. */
export type RowImage = Record<string, string | null>;

/**
 * What the import of a file did to each row it touched, so that undoing it puts the row back
 * (docs/improvements.md, import lane). Written by the trigger function `import_journal` of the
 * migration that made this table, never by the app's own statements: while a transaction has
 * `meridian.import_log_id` set (`journaled` in services/importJournal.ts), every insert, update and
 * delete on a journal table lands here, those of cascades included. One row per import and row:
 * `before` is what the first change found (null: the import made the row), `after` what the last
 * one left (null: it is gone). For rows an import makes by the thousand `after` stays `{}`: their
 * own `import_log_id` finds them. Undoing the import removes its journal.
 */
export const importChange = pgTable(
  "import_change",
  {
    importLogId: uuid("import_log_id").notNull().references(() => importLog.id, { onDelete: "cascade" }),
    tableName: text("table_name", { enum: JOURNAL_TABLES }).notNull(),
    /** The row's id, or `<first>:<second>` for the two tables keyed by a pair. */
    rowKey: text("row_key").notNull(),
    /** Orders the imports that changed one row. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    before: jsonb("before").$type<RowImage>(),
    after: jsonb("after").$type<RowImage>(),
  },
  (t) => [primaryKey({ name: "import_change_pk", columns: [t.importLogId, t.tableName, t.rowKey] }), index("import_change_row_idx").on(t.tableName, t.rowKey)],
);

/** Background jobs for the worker. The API only enqueues; the worker claims with SKIP LOCKED. */
export const job = pgTable(
  "job",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type", { enum: JOB_TYPES }).notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull().default("queued"),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    lockedBy: text("locked_by"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("job_status_run_at_idx").on(t.status, t.runAt)],
);
