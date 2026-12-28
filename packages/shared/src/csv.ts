import { z } from "zod";
import type { IsoDate } from "./dates.js";
import { sha256Hex } from "./crypto.js";
import { sanitizeText } from "./sanitize.js";
import { isInputDate, MAX_INPUT_CENTS } from "./wire.js";

/** RFC 4180 CSV parser: quoted fields, doubled quotes, CR/LF/CRLF, BOM. */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export const CsvDateFormat = z.enum([
  "YYYY-MM-DD",
  "MM/DD/YYYY",
  "DD/MM/YYYY",
  "MM/DD/YY",
  "YYYY/MM/DD",
  "DD-MM-YYYY",
  "MM-DD-YYYY",
  "MMM D, YYYY",
  "D MMM YYYY",
]);
export type CsvDateFormat = z.infer<typeof CsvDateFormat>;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function build(y: number, m: number, d: number): IsoDate | undefined {
  const date = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  // The same bounds as a date typed into the app: a real calendar date, 1900 to 2199.
  return isInputDate(date) ? date : undefined;
}

export function parseCsvDate(raw: string, format: CsvDateFormat): IsoDate | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const nums = s.split(/[^0-9A-Za-z]+/).filter((p) => p.length > 0);
  switch (format) {
    case "YYYY-MM-DD":
    case "YYYY/MM/DD": {
      if (nums.length < 3) return undefined;
      return build(Number(nums[0]), Number(nums[1]), Number(nums[2]));
    }
    case "MM/DD/YYYY":
    case "MM-DD-YYYY": {
      if (nums.length < 3) return undefined;
      return build(Number(nums[2]), Number(nums[0]), Number(nums[1]));
    }
    case "MM/DD/YY": {
      if (nums.length < 3) return undefined;
      const yy = Number(nums[2]);
      const year = nums[2]!.length === 2 ? (yy >= 70 ? 1900 + yy : 2000 + yy) : yy;
      return build(year, Number(nums[0]), Number(nums[1]));
    }
    case "DD/MM/YYYY":
    case "DD-MM-YYYY": {
      if (nums.length < 3) return undefined;
      return build(Number(nums[2]), Number(nums[1]), Number(nums[0]));
    }
    case "MMM D, YYYY": {
      if (nums.length < 3) return undefined;
      const m = MONTHS.indexOf(nums[0]!.slice(0, 3).toLowerCase());
      if (m < 0) return undefined;
      return build(Number(nums[2]), m + 1, Number(nums[1]));
    }
    case "D MMM YYYY": {
      if (nums.length < 3) return undefined;
      const m = MONTHS.indexOf(nums[1]!.slice(0, 3).toLowerCase());
      if (m < 0) return undefined;
      return build(Number(nums[2]), m + 1, Number(nums[0]));
    }
  }
}

/**
 * The shape of an amount written with a decimal comma ("12,50", "-1.234,56", "1 234,56"): a
 * comma followed by one or two digits at the end of the number. Such an amount is refused, with
 * this as the reason (audit a10-conformance-ledger-08).
 */
export function looksLikeDecimalComma(raw: string): boolean {
  return /\d?,\d{1,2}(?!\d)\s*(?:-|\)|CR|DR)?\s*$/i.test(raw.trim());
}

/**
 * Forgiving money parse for bank exports: "$1,234.56", "(12.34)", "-12.34", "12.34-", "12.34 CR".
 * A comma is read only as a thousands separator, in groups of three digits before the decimal
 * point; any other comma ("12,50", "1.234,56", "1,23,456.00") makes the amount unreadable
 * rather than misread (audit a10-conformance-ledger-08: "12,50" was 1,250.00).
 */
export function parseLooseMoney(raw: string): bigint | undefined {
  let s = raw.trim();
  if (!s) return undefined;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/\bDR\b/i.test(s)) negative = !negative;
  s = s.replace(/\b(CR|DR)\b/gi, "");
  s = s.replace(/[$€£\s]/g, "");
  if (s.includes(",")) {
    // Commas only as thousands separators: 1-3 digits, then groups of exactly three, then an optional decimal part.
    if (!/^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d*)?-?$/.test(s)) return undefined;
    s = s.replace(/,/g, "");
  }
  if (s.endsWith("-")) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  }
  if (s.startsWith("+")) s = s.slice(1);
  const m = /^(\d*)(?:\.(\d{0,2}))?$/.exec(s);
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return undefined;
  // The same bound as an amount typed into the app (15 digits of cents); a longer run of digits is not an amount.
  if (m[1]!.replace(/^0+/, "").length > MAX_INPUT_CENTS.toString().length - 2) return undefined;
  const whole = BigInt(m[1] || "0");
  const frac = BigInt((m[2] ?? "").padEnd(2, "0"));
  const cents = whole * 100n + frac;
  return negative ? -cents : cents;
}

/** A column is addressed by header name or zero-based index. */
export const ColumnRef = z.union([z.string().min(1), z.number().int().min(0)]);
export type ColumnRef = z.infer<typeof ColumnRef>;

export const CsvMapping = z.object({
  hasHeader: z.boolean().default(true),
  skipRows: z.number().int().min(0).default(0),
  date: z.object({ column: ColumnRef, format: CsvDateFormat }),
  description: z.object({ column: ColumnRef }),
  memo: z.object({ column: ColumnRef }).optional(),
  externalId: z.object({ column: ColumnRef }).optional(),
  amount: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("single"),
      column: ColumnRef,
      /** True when the file shows outflows as positive numbers. */
      invert: z.boolean().default(false),
    }),
    z.object({
      mode: z.literal("split"),
      debitColumn: ColumnRef,
      creditColumn: ColumnRef,
    }),
  ]),
});
export type CsvMapping = z.infer<typeof CsvMapping>;
export type CsvMappingInput = z.input<typeof CsvMapping>;

export interface MappedRow {
  rowIndex: number;
  date: IsoDate;
  amountCents: bigint;
  description: string;
  memo?: string;
  externalId: string;
}

export interface MappingError {
  rowIndex: number;
  message: string;
}

/**
 * How a header name is compared with a mapping's column name: sanitized and lower case, so a
 * mapping built from the sanitized headers a preview shows finds the raw header it came from
 * (audit a6-text-rules-accounts-15).
 */
export function headerKey(name: string): string {
  return sanitizeText(name, PREVIEW_CELL_MAX).toLowerCase();
}

/** A preview cell or header is shown with at most this many characters. */
export const PREVIEW_CELL_MAX = 100;

/**
 * The cells of a file as a preview may show them (headers and sample rows): sanitized like
 * every text from an import (no markup, control or bidirectional characters) and at most 100
 * characters each (audit a6-text-rules-accounts-15).
 */
export function previewCells(rows: readonly (readonly string[])[]): string[][] {
  return rows.map((row) => row.map((cell) => sanitizeText(cell, PREVIEW_CELL_MAX)));
}

function resolveColumn(ref: ColumnRef, headers: readonly string[] | undefined): number {
  if (typeof ref === "number") return ref;
  if (!headers) throw new Error(`Column "${sanitizeText(ref, 50)}" referenced by name, but the file has no header row`);
  const key = headerKey(ref);
  const idx = headers.findIndex((h) => headerKey(h) === key);
  if (idx < 0) throw new Error(`Column "${sanitizeText(ref, 50)}" not found in header`);
  return idx;
}

/**
 * The ways a bank CSV row's external id is made (audit a10-conformance-ledger-02):
 * - `csvid2`: `csvid2:<id column>:<the file's own id>`, when the mapping has an id column and the
 *   row a value (second round). The column is named (`csvIdColumnKey`), because ids of two
 *   columns of one file are not comparable: the scheme is `csvid2:<id column>`;
 * - `csvid`: `csvid:<the file's own id>`, the same before the second round, without the column;
 * - `csv2`: `csv2:<sha256(date|cents|description text)>[:n]`, the content hash of rows without an
 *   id (current);
 * - `csv`: `csv:<sha256(date|cents|normalized payee)>[:n]`, the content hash before this audit. It
 *   hashed `normalizePayee`'s output, so it changed whenever the payee heuristics did; rows and
 *   ids stored under it keep it and are recognized by their content.
 * Within one scheme the ids decide; across schemes (another id column, an id column and none,
 * ids made before) the same purchase is found by its content (`findSameTransactions` in
 * packages/db).
 */
export type CsvIdScheme = "csvid" | "csv2" | "csv" | `csvid2:${string}` | "ofx" | "ofx0" | "hist";

/** The scheme of a CSV external id, or undefined for an id that is not one. */
export function csvIdScheme(externalId: string | null | undefined): CsvIdScheme | undefined {
  if (!externalId) return undefined;
  if (externalId.startsWith("csvid2:")) {
    const end = externalId.indexOf(":", "csvid2:".length);
    return end < 0 ? undefined : (externalId.slice(0, end) as CsvIdScheme);
  }
  if (externalId.startsWith("csvid:")) return "csvid";
  if (externalId.startsWith("csv2:")) return "csv2";
  if (externalId.startsWith("csv:")) return "csv";
  // OFX and QFX files (Phase 6): the bank's FITID, or the content of a row whose FITID is missing or not its own.
  if (externalId.startsWith("ofx:")) return "ofx";
  if (externalId.startsWith("ofx0:")) return "ofx0";
  // The export of another budgeting app (`historyCsv.ts`): the content of a row.
  if (externalId.startsWith("hist:")) return "hist";
  return undefined;
}

/**
 * How a `csvid2` id names its column (audit a10-conformance-ledger-02, second round): the
 * header's text as a mapping matches it (`headerKey`: sanitized, lower case), or `#<position>`
 * for a file without a header row or a column without a name. `%` and `:` are escaped, so the
 * column ends at the id's second colon.
 */
export function csvIdColumnKey(headers: readonly string[] | undefined, column: number): string {
  const name = headers?.[column] !== undefined ? headerKey(headers[column]!).trim() : "";
  const key = name !== "" ? name : `#${column}`;
  return key.replace(/%/g, "%25").replace(/:/g, "%3A");
}

/**
 * The description text a content id hashes: the cell as the file has it, in NFC, with runs of
 * white space as one space, trimmed and in lower case. Nothing heuristic (no payee
 * normalization, no sanitizer pass), so the id of a row does not change when the app's payee
 * rules or text cleaning change (audit a10-conformance-ledger-02).
 */
export function csvIdText(description: string): string {
  return description.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Stable id for rows without a bank-provided id: csv2:<sha256(date|cents|csvIdText(description))>[:n]. */
export async function csvExternalId(date: IsoDate, amountCents: bigint, description: string, ordinal: number): Promise<string> {
  const key = `${date}|${amountCents.toString()}|${csvIdText(description)}`;
  const hash = await sha256Hex(key);
  return ordinal === 0 ? `csv2:${hash}` : `csv2:${hash}:${ordinal}`;
}

/** A line some downloads put into the table (Bank of America: "Beginning balance as of 01/01/2026"): a balance, with no amount. */
const OPENING_BALANCE = /^\s*(?:beginning|opening|ending|closing) balance\b/i;

/** Apply a mapping to parsed rows. Rows that cannot be mapped are reported, not thrown. */
export async function mapCsvRows(rows: readonly string[][], mappingInput: CsvMappingInput): Promise<{ rows: MappedRow[]; errors: MappingError[] }> {
  const mapping = CsvMapping.parse(mappingInput);
  const body = rows.slice(mapping.skipRows);
  const headers = mapping.hasHeader ? body[0] : undefined;
  const data = mapping.hasHeader ? body.slice(1) : body;

  const dateCol = resolveColumn(mapping.date.column, headers);
  const descCol = resolveColumn(mapping.description.column, headers);
  const memoCol = mapping.memo ? resolveColumn(mapping.memo.column, headers) : undefined;
  const idCol = mapping.externalId ? resolveColumn(mapping.externalId.column, headers) : undefined;
  const idColumnKey = idCol !== undefined ? csvIdColumnKey(headers, idCol) : "";
  const amountCols =
    mapping.amount.mode === "single"
      ? { mode: "single" as const, col: resolveColumn(mapping.amount.column, headers), invert: mapping.amount.invert }
      : {
          mode: "split" as const,
          debit: resolveColumn(mapping.amount.debitColumn, headers),
          credit: resolveColumn(mapping.amount.creditColumn, headers),
        };

  const out: MappedRow[] = [];
  const errors: MappingError[] = [];
  const seen = new Map<string, number>();
  const offset = mapping.skipRows + (mapping.hasHeader ? 1 : 0);

  for (let i = 0; i < data.length; i++) {
    const row = data[i]!;
    const rowIndex = i + offset;
    if (row.every((c) => c.trim() === "")) continue;
    const date = parseCsvDate(row[dateCol] ?? "", mapping.date.format);
    if (!date) {
      errors.push({ rowIndex, message: `Unreadable date "${sanitizeText(row[dateCol] ?? "", 50)}"` });
      continue;
    }
    let amountCents: bigint | undefined;
    if (amountCols.mode === "single") {
      amountCents = parseLooseMoney(row[amountCols.col] ?? "");
      if (amountCents !== undefined && amountCols.invert) amountCents = -amountCents;
    } else {
      const debit = parseLooseMoney(row[amountCols.debit] ?? "");
      const credit = parseLooseMoney(row[amountCols.credit] ?? "");
      if (debit !== undefined && debit !== 0n) amountCents = debit > 0n ? -debit : debit;
      else if (credit !== undefined) amountCents = credit < 0n ? -credit : credit;
      else amountCents = debit;
    }
    if (amountCents === undefined && OPENING_BALANCE.test(row[descCol] ?? "") && (amountCols.mode === "single" ? [amountCols.col] : [amountCols.debit, amountCols.credit]).every((c) => (row[c] ?? "").trim() === "")) continue;
    if (amountCents === undefined) {
      const cells = amountCols.mode === "single" ? [row[amountCols.col] ?? ""] : [row[amountCols.debit] ?? "", row[amountCols.credit] ?? ""];
      const comma = cells.find((c) => looksLikeDecimalComma(c));
      errors.push({
        rowIndex,
        message: comma !== undefined ? `Unreadable amount "${sanitizeText(comma, 50)}": a comma before the cents is not read; export the file with a decimal point` : "Unreadable amount",
      });
      continue;
    }
    const description = sanitizeText(row[descCol] ?? "", 500);
    const memo = memoCol !== undefined ? sanitizeText(row[memoCol] ?? "", 500) : "";
    let externalId: string;
    const providedId = idCol !== undefined ? sanitizeText(row[idCol] ?? "", 200) : "";
    if (providedId) {
      // The id column is part of the id (second round): another column's ids are another scheme, compared by content.
      externalId = `csvid2:${idColumnKey}:${providedId}`;
    } else {
      // The cell as the file has it (not the sanitized text): the id must not move when the sanitizer does.
      const rawDescription = row[descCol] ?? "";
      const baseKey = `${date}|${amountCents}|${csvIdText(rawDescription)}`;
      const ordinal = seen.get(baseKey) ?? 0;
      seen.set(baseKey, ordinal + 1);
      externalId = await csvExternalId(date, amountCents, rawDescription, ordinal);
    }
    const mapped: MappedRow = { rowIndex, date, amountCents, description, externalId };
    if (memo) mapped.memo = memo;
    out.push(mapped);
  }
  return { rows: out, errors };
}

const DATE_HEADERS = ["date", "transaction date", "posted date", "post date", "trans date", "posting date"];
const DESC_HEADERS = ["description", "payee", "name", "merchant", "details", "memo", "narrative", "transaction"];
const AMOUNT_HEADERS = ["amount", "transaction amount", "amt"];
const DEBIT_HEADERS = ["debit", "withdrawal", "withdrawals", "money out", "outflow", "debit amount"];
const CREDIT_HEADERS = ["credit", "deposit", "deposits", "money in", "inflow", "credit amount"];
const ID_HEADERS = ["transaction id", "id", "reference", "reference number", "fitid"];

function findHeader(headers: readonly string[], candidates: readonly string[]): string | undefined {
  const lower = headers.map((h) => h.trim().toLowerCase());
  for (const c of candidates) {
    const idx = lower.indexOf(c);
    if (idx >= 0) return headers[idx];
  }
  for (const c of candidates) {
    const idx = lower.findIndex((h) => h.includes(c));
    if (idx >= 0) return headers[idx];
  }
  return undefined;
}

export function guessDateFormat(samples: readonly string[]): CsvDateFormat {
  const s = samples.map((x) => x.trim()).filter((x) => x.length > 0);
  if (s.some((x) => /^\d{4}-\d{2}-\d{2}/.test(x))) return "YYYY-MM-DD";
  if (s.some((x) => /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(x))) return "YYYY/MM/DD";
  if (s.some((x) => /^[A-Za-z]{3}/.test(x))) return "MMM D, YYYY";
  if (s.some((x) => /^\d{1,2}\s+[A-Za-z]{3}/.test(x))) return "D MMM YYYY";
  if (s.some((x) => /^\d{1,2}\/\d{1,2}\/\d{2}$/.test(x))) return "MM/DD/YY";
  if (s.some((x) => /^\d{1,2}-\d{1,2}-\d{4}$/.test(x))) return "MM-DD-YYYY";
  // Disambiguate MM/DD vs DD/MM: if any first part exceeds 12 it's DD/MM.
  if (s.some((x) => Number(x.split(/[/-]/)[0]) > 12)) return "DD/MM/YYYY";
  return "MM/DD/YYYY";
}

/** Guess a mapping from a header row and a few sample rows. Returns undefined when no date column is found. */
export function guessCsvMapping(headers: readonly string[], samples: readonly string[][]): CsvMappingInput | undefined {
  const date = findHeader(headers, DATE_HEADERS);
  const description = findHeader(headers, DESC_HEADERS);
  if (!date || !description) return undefined;
  const dateIdx = headers.indexOf(date);
  const format = guessDateFormat(samples.map((r) => r[dateIdx] ?? ""));
  const amount = findHeader(headers, AMOUNT_HEADERS);
  const debit = findHeader(headers, DEBIT_HEADERS);
  const credit = findHeader(headers, CREDIT_HEADERS);
  const id = findHeader(headers, ID_HEADERS);
  const memo = headers.find((h) => /^(memo|notes?)$/i.test(h.trim()) && h !== description);

  const base: CsvMappingInput = {
    hasHeader: true,
    date: { column: date, format },
    description: { column: description },
    amount: amount
      ? { mode: "single", column: amount, invert: false }
      : debit && credit
        ? { mode: "split", debitColumn: debit, creditColumn: credit }
        : { mode: "single", column: headers[headers.length - 1] || Math.max(headers.length - 1, 0), invert: false },
  };
  if (memo) base.memo = { column: memo };
  if (id) base.externalId = { column: id };
  return base;
}
