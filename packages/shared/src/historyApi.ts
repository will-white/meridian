import { z } from "zod";
import { ImportSuspectView } from "./api.js";
import { AccountType, Bucket } from "./enums.js";
import { HistoryMapping } from "./historyCsv.js";
import { CentsInput, CentsString, IsoDateInput, IsoDateString, MonthString } from "./wire.js";

/** Contracts of the import of another app's whole history (docs/improvements.md, "Import lane", 3). */

/** About 100,000 rows. */
export const MAX_HISTORY_CHARS = 25_000_000;
const MAX_NAMES = 2000;

export const HistoryAccountChoice = z.discriminatedUnion("action", [
  z.object({ name: z.string().max(200), action: z.literal("existing"), accountId: z.string().uuid() }),
  z.object({
    name: z.string().max(200),
    action: z.literal("new"),
    newName: z.string().trim().min(1).max(200),
    type: AccountType,
    closed: z.boolean().default(false),
    /** Today's balance (a debt negative); the history itself never sets one. */
    balanceCents: CentsInput.optional(),
  }),
  z.object({ name: z.string().max(200), action: z.literal("skip") }),
]);
export type HistoryAccountChoice = z.infer<typeof HistoryAccountChoice>;

export const HistoryCategoryChoice = z.discriminatedUnion("action", [
  z.object({ key: z.string().max(400), action: z.literal("existing"), categoryId: z.string().uuid() }),
  z.object({ key: z.string().max(400), action: z.literal("new"), name: z.string().trim().min(1).max(100), bucket: Bucket, group: z.string().trim().max(100).default("") }),
  /** Left to the rules and the payee's usual category. */
  z.object({ key: z.string().max(400), action: z.literal("none") }),
  /** Money between the household's own accounts: out of the plan and the reports. */
  z.object({ key: z.string().max(400), action: z.literal("transfer") }),
]);
export type HistoryCategoryChoice = z.infer<typeof HistoryCategoryChoice>;

export const HistoryOptions = z.object({
  /** What the other app left out of its budget: kept as transfers, imported like any other row, or left out. */
  excluded: z.enum(["transfer", "ordinary", "skip"]).default("transfer"),
  /** Only rows up to this day. */
  until: IsoDateInput.optional(),
  /** Import the rows the ledger probably has. */
  importSuspects: z.boolean().default(false),
});
export type HistoryOptions = z.infer<typeof HistoryOptions>;

const Choices = {
  accounts: z.array(HistoryAccountChoice).max(MAX_NAMES),
  categories: z.array(HistoryCategoryChoice).max(MAX_NAMES),
};

export const HistoryPreviewBody = z.object({
  csvText: z.string().min(1).max(MAX_HISTORY_CHARS),
  mapping: HistoryMapping.optional(),
  /** Accounts chosen so far; the others count as suggested. */
  accounts: Choices.accounts.default([]),
  options: HistoryOptions.default({}),
});

export const HistoryCommitBody = z.object({ csvText: z.string().min(1).max(MAX_HISTORY_CHARS), mapping: HistoryMapping, ...Choices, options: HistoryOptions });
export type HistoryCommitBody = z.input<typeof HistoryCommitBody>;

const Count = z.number().int();
export const HistoryCounts = z.object({
  /** Purchases and payments read, a split one counted once. */
  read: Count,
  splits: Count,
  /** Parts of splits that the file calls transfers: they are imported without a category. */
  transferParts: Count.default(0),
  transfers: Count,
  /** Opening balances and corrections: kept as transfers, never income. */
  balanceEntries: Count,
  excluded: Count,
  /** Left out: pending rows, days still to come, days after `until`, accounts skipped, excluded rows when they are left out. */
  pending: Count,
  future: Count,
  later: Count,
  skipped: Count,
  excludedOut: Count,
  /** The ledger has them. */
  duplicates: Count,
  suspects: Count,
  /** What the import adds, suspects not counted. */
  fresh: Count,
});
export type HistoryCounts = z.infer<typeof HistoryCounts>;

const HistoryTotals = z.object({ rows: Count, firstDate: IsoDateString, lastDate: IsoDateString, inCents: CentsString, outCents: CentsString });
export const HistoryPreviewResponse = z.object({
  headers: z.array(z.string()),
  delimiter: z.enum([",", "\t", ";"]),
  sampleRows: z.array(z.array(z.string())),
  mapping: HistoryMapping.nullable(),
  /** What the file itself looks like, whatever mapping is in use: why the first one was proposed. */
  reasons: z.array(z.string()),
  /** The purchases that look split, when they are not joined. */
  looksSplit: Count,
  errors: z.array(z.object({ rowIndex: Count, message: z.string() })),
  errorCount: Count,
  accounts: z.array(HistoryTotals.extend({ name: z.string(), suggestion: HistoryAccountChoice, /** For a new account, were it one. */ guessedType: AccountType, fresh: Count, duplicates: Count, suspects: Count })),
  categories: z.array(z.object({ key: z.string(), rows: Count, totalCents: CentsString, suggestion: HistoryCategoryChoice })),
  counts: HistoryCounts,
  /** What is added per account and month, newest first. */
  months: z.array(z.object({ account: z.string(), month: MonthString, rows: Count, inCents: CentsString, outCents: CentsString })),
  suspects: z.array(ImportSuspectView.extend({ account: z.string() })),
  /** The first rows as they will be. */
  rows: z.array(z.object({ rowIndex: Count, account: z.string(), date: IsoDateString, amountCents: CentsString, payee: z.string(), original: z.string(), category: z.string(), tags: z.array(z.string()), notes: z.string(), transfer: z.boolean(), state: z.enum(["new", "duplicate", "suspect"]), lines: z.array(z.object({ amountCents: CentsString, category: z.string(), memo: z.string() })) })),
  plan: z.object({
    startMonth: MonthString,
    /** Rows added before the plan starts, and in its months. */
    before: Count,
    within: Count,
    /** Categories that carry over from month to month; what is added in plan months changes them. */
    rollover: z.array(z.string()),
  }),
  /** The choices of the last import of this kind were used. */
  remembered: z.boolean(),
});
export type HistoryPreviewResponse = z.infer<typeof HistoryPreviewResponse>;

export const HistoryRunResult = HistoryCounts.extend({
  created: Count,
  accountsCreated: Count,
  categoriesCreated: Count,
  payeesCreated: Count,
  transfersPaired: Count,
  errors: Count,
});
export type HistoryRunResult = z.infer<typeof HistoryRunResult>;
/** `GET /api/import/app/:id`: the worker does the import; the page asks until it is done. */
export const HistoryRunView = z.object({ importLogId: z.string().uuid(), status: z.enum(["running", "ok", "error"]), message: z.string().nullable(), result: HistoryRunResult.nullable() });
export type HistoryRunView = z.infer<typeof HistoryRunView>;
