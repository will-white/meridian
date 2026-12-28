import { z } from "zod";
import { CsvImportHistoryItem, ImportResult, ImportSuspectView, LedgerRowRef, MappedPositionView, MappedRowView, MappedTradeView, PositionsImportResult, PreviewSecurityRef, RowChoice, TradesImportResult, UndoImportResult } from "./api.js";
import { HoldingSource, ImportLogKind } from "./enums.js";
import { CentsString, IsoDateInput, IsoDateString, MAX_LIST_ITEMS } from "./wire.js";

/** Request and response contracts of the OFX and QFX import (docs/design/phase-6/polish.md §2). */

/** 5,000,000 bytes in base64. */
export const MAX_OFX_BASE64 = 6_666_668;
const FileBase64 = z
  .string()
  .min(1)
  .max(MAX_OFX_BASE64, "The file is larger than 5 MB; download a shorter date range")
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, "The file did not arrive whole");

const OfxCashChoiceInput = z.enum(["positions", "available"]);
/** One security or split ratio of a row; a security counts for every row of the statement that names the same one. */
const Choices = z.array(RowChoice).max(MAX_LIST_ITEMS).default([]);

export const OfxPreviewBody = z.object({
  fileBase64: FileBase64,
  /** Only this statement, compared with `accountId`; without it every statement, each compared with its suggested account. */
  statementIndex: z.number().int().min(0).max(1000).optional(),
  accountId: z.string().uuid().optional(),
  flipSigns: z.boolean().default(false),
  cashChoice: OfxCashChoiceInput.optional(),
  choices: Choices,
  today: IsoDateInput.optional(),
});
export type OfxPreviewBody = z.infer<typeof OfxPreviewBody>;

const OfxRowError = z.object({ rowIndex: z.number().int(), code: z.string(), message: z.string() });

export const OfxBankRowView = MappedRowView.extend({
  /** The ledger probably has the purchase, under a bank id this file no longer lists or another day; not imported unless asked. */
  suspect: z.boolean(),
  /** The ledger has the row by its bank id with another day, amount or text: the import changes it. */
  changed: z.boolean(),
  note: z.string().nullable(),
});
export type OfxBankRowView = z.infer<typeof OfxBankRowView>;

export const OfxCorrectionView = z.object({
  rowIndex: z.number().int(),
  date: IsoDateString,
  amountCents: CentsString,
  description: z.string(),
  action: z.enum(["REPLACE", "DELETE"]).nullable(),
  /** The ledger row it names; null when the ledger has none (or no account is chosen). */
  ledger: LedgerRowRef.nullable(),
});

export const OfxBankPreview = z.object({
  /** The first 200. */
  rows: z.array(OfxBankRowView),
  totalRows: z.number().int(),
  duplicateCount: z.number().int(),
  /** Of the duplicates, those the import changes. */
  changedCount: z.number().int(),
  suspects: z.array(ImportSuspectView),
  suspectCount: z.number().int(),
  corrections: z.array(OfxCorrectionView),
  /** The statement's own balance, as stated. `canRecord` is false for an account whose balance comes from its feed. */
  balance: z.object({ date: IsoDateString, amountCents: CentsString, canRecord: z.boolean() }).nullable(),
});

export const OfxInvestmentPreview = z.object({
  /** The first 200. */
  trades: z.array(MappedTradeView),
  totalTrades: z.number().int(),
  duplicateCount: z.number().int(),
  changedCount: z.number().int(),
  userEditedCount: z.number().int(),
  skipped: z.array(z.object({ rowIndex: z.number().int(), text: z.string() })),
  /** Null when the statement lists no positions. */
  asOf: IsoDateString.nullable(),
  /** The first 200. */
  positions: z.array(MappedPositionView),
  totalPositions: z.number().int(),
  totalValueCents: CentsString,
  cash: z.object({ availableCents: CentsString.nullable(), positionsCents: CentsString, choiceNeeded: z.boolean(), used: OfxCashChoiceInput.nullable() }),
  existingSource: HoldingSource.nullable(),
  /** False when positions entered by hand for the day outrank the file. */
  willReplace: z.boolean(),
  setBalanceDefault: z.boolean(),
  /** Positions the import cannot read: the total will not match the statement (`acceptIncomplete`). */
  incomplete: z.boolean(),
  /** The securities the file names that the database does not know, or that a choice was made for. */
  securities: z.array(z.object({ rowIndex: z.number().int(), rows: z.number().int(), security: PreviewSecurityRef })),
});

export const OfxStatementView = z.object({
  index: z.number().int(),
  kind: z.enum(["bank", "card", "investment"]),
  /** "…" and at most the last four characters. */
  maskedAccount: z.string(),
  accountType: z.string().nullable(),
  start: IsoDateString.nullable(),
  end: IsoDateString.nullable(),
  currency: z.string(),
  /** Why the statement cannot be imported at all. */
  refusal: z.object({ code: z.string(), message: z.string() }).nullable(),
  rowCount: z.number().int(),
  warnings: z.array(z.string()),
  /** The first 50. */
  errors: z.array(OfxRowError),
  errorCount: z.number().int(),
  suggestedAccountId: z.string().uuid().nullable(),
  /** The account the rows were compared with. */
  accountId: z.string().uuid().nullable(),
  bank: OfxBankPreview.nullable(),
  investment: OfxInvestmentPreview.nullable(),
});
export type OfxStatementView = z.infer<typeof OfxStatementView>;

export const OfxPreviewResponse = z.object({
  institution: z.string().nullable(),
  warnings: z.array(z.string()),
  statements: z.array(OfxStatementView),
});
export type OfxPreviewResponse = z.infer<typeof OfxPreviewResponse>;

export const OfxCommitBody = z.object({
  fileBase64: FileBase64,
  statementIndex: z.number().int().min(0).max(1000),
  accountId: z.string().uuid(),
  flipSigns: z.boolean().default(false),
  importSuspects: z.boolean().default(false),
  /** Record the balance: off by default for a bank statement; for positions as `PositionsCommitBody.setBalance` (on without a feed). */
  setBalance: z.boolean().optional(),
  /** Bank and card statements: store the balance with the other sign. */
  flipBalance: z.boolean().default(false),
  /** False imports an investment statement's transactions only. */
  importPositions: z.boolean().default(true),
  cashChoice: OfxCashChoiceInput.optional(),
  acceptIncomplete: z.boolean().default(false),
  choices: Choices,
  today: IsoDateInput.optional(),
});
export type OfxCommitBody = z.input<typeof OfxCommitBody>;

export const OfxImportResult = z.object({
  importLogId: z.string().uuid(),
  kind: z.enum(["bank", "card", "investment"]),
  bank: ImportResult.extend({ suspects: z.number().int(), corrections: z.number().int(), balanceWritten: z.boolean().nullable() }).nullable(),
  /** `unchanged` includes the rows the account already had from another kind of file or by hand (`alreadyThere`). */
  trades: TradesImportResult.extend({ alreadyThere: z.number().int() }).nullable(),
  positions: PositionsImportResult.nullable(),
});
export type OfxImportResult = z.infer<typeof OfxImportResult>;

/** `POST /api/import/:id/undo`, for every kind of file. */
export const UndoImportBody = z.object({
  /** Also remove rows that were edited by hand (otherwise 409 `edited_rows`). */
  force: z.boolean().default(false),
});
export const UndoImportResponse = UndoImportResult.extend({ rowsRestored: z.number().int(), positionsRestored: z.boolean(), balanceRestored: z.boolean() });
export type UndoImportResponse = z.infer<typeof UndoImportResponse>;

/**
 * `POST /api/import/:id/undo/preview`: what undoing an import now would take back and what it
 * would leave. The undo is carried out and rolled back, so it says what the undo does; nothing is
 * changed. An import that cannot be undone answers as the undo itself does (409 `superseded`, ...).
 */
export const UndoPreviewResponse = UndoImportResponse.extend({
  /** Rows the import added that go: register rows and investment transactions. */
  ledgerRemoved: z.number().int(),
  tradesRemoved: z.number().int(),
  /** Of those, the ones worked on by hand since; `editedTrades` of them make the undo ask for `force`. */
  workedOn: z.number().int(),
  editedTrades: z.number().int(),
  /** Rows the import changed that were changed again since: by hand or by the feed (left alone), or by a later import (put back when that one is undone). */
  rowsChangedSince: z.number().int(),
  rowsLeftToLater: z.number().int(),
  /** Rows that get their category, transfer mark or pair back. */
  categoriesRestored: z.number().int(),
  /** Rows whose split lines come back, and rows changed since that end up without any. */
  splitsRestored: z.number().int(),
  splitsLost: z.number().int(),
  /** Sales whose hand-picked lots come back, or do not. */
  picksRestored: z.number().int(),
  picksLost: z.number().int(),
  /** The day whose positions or balance the import wrote. */
  day: IsoDateString.nullable(),
  /** The balance of that day was changed since and stays. */
  balanceKept: z.boolean(),
  created: z.object({
    /** Names of what the import created and nothing uses any more: removed. */
    securities: z.array(z.string()),
    payees: z.array(z.string()),
    tags: z.array(z.string()),
    /** The history of another app may create these too. */
    categories: z.array(z.string()),
    groups: z.array(z.string()),
    accounts: z.array(z.string()),
    /** Other names and numbers it learned for securities. */
    identifiers: z.number().int(),
    /** Created by the import and left in place. */
    kept: z.array(z.object({ kind: z.enum(["security", "payee", "tag", "category", "category group", "account"]), name: z.string(), reason: z.enum(["in_use", "edited"]) })),
  }),
  /** Later imports into the same account: rows their files also list go with this one. */
  laterImports: z.number().int(),
  /** Made before imports kept what they changed: securities, payees, split lines and lot picks stay as they are now. */
  old: z.boolean(),
});
export type UndoPreviewResponse = z.infer<typeof UndoPreviewResponse>;

/** `GET /api/import/history`: the latest imports of files, whatever their kind. */
export const ImportHistoryItem = CsvImportHistoryItem.extend({ kind: ImportLogKind, positionsDate: IsoDateString.nullable() });
export type ImportHistoryItem = z.infer<typeof ImportHistoryItem>;
