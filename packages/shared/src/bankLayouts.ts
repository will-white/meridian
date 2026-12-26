import { headerKey, guessCsvMapping, guessDateFormat, parseCsvDate, parseLooseMoney, previewCells, type CsvDateFormat, type CsvMappingInput } from "./csv.js";
import type { AccountType } from "./enums.js";

/**
 * What a bank CSV looks like, read from its content: where its table starts, which columns it
 * has and whether it writes charges as positive amounts. The page shows the reasons and the owner
 * can change everything. The layouts named here come from published descriptions and readers of
 * those files, not from a file of the bank itself (docs/improvements.md, "Import lane").
 */
export interface BankCsvGuess {
  mapping: CsvMappingInput;
  /** The layout it was recognised as; null when only the columns were found. */
  layout: "Bank of America" | "Wells Fargo" | "Discover" | null;
  /** Why the mapping is what it is, in words for the page; empty for an ordinary file. */
  reasons: string[];
}

/** A table that starts further down than this is not looked for. */
export const MAX_SUMMARY_LINES = 15;
/** How many rows decide the date format and the sign. */
const EVIDENCE_ROWS = 2000;

const DATE_FORMATS: readonly CsvDateFormat[] = ["YYYY-MM-DD", "MM/DD/YYYY", "DD/MM/YYYY", "MMM D, YYYY", "D MMM YYYY"];
const isDateCell = (cell: string) => /\d/.test(cell) && DATE_FORMATS.some((f) => parseCsvDate(cell, f) !== undefined);
/** An amount with cents: a whole number may be a check number. */
const isAmountCell = (cell: string) => /\.\d{2}\)?-?\s*$/.test(cell.trim()) && parseLooseMoney(cell) !== undefined;
const filled = (row: readonly string[]) => row.filter((c) => c.trim() !== "").length;
const looksLikeData = (row: readonly string[]) => row.some(isDateCell) && row.some((c) => parseLooseMoney(c) !== undefined);

/** The table as the guess sees it from line `skipRows` on: a header row, or rows without one. */
export function guessBankTable(rows: readonly string[][], skipRows = 0): CsvMappingInput | undefined {
  const first = rows[skipRows];
  if (!first) return undefined;
  const below = rows.slice(skipRows + 1, skipRows + 1 + EVIDENCE_ROWS);
  const at = skipRows > 0 ? { skipRows } : {};
  if (!looksLikeData(first)) {
    const mapping = guessCsvMapping(previewCells([first])[0]!, below);
    return mapping && { ...mapping, ...at };
  }
  // No header row: the columns are told apart by what they hold in every row.
  const sample = [first, ...below].filter((r) => filled(r) > 1);
  const width = Math.max(...sample.map((r) => r.length));
  const columns = Array.from({ length: width }, (_, i) => i);
  const cells = (i: number) => sample.map((r) => r[i] ?? "").filter((c) => c.trim() !== "");
  const mostly = (i: number, test: (c: string) => boolean) => {
    const c = cells(i);
    return c.length >= sample.length * 0.9 && c.filter(test).length >= c.length * 0.9;
  };
  const date = columns.find((i) => mostly(i, isDateCell));
  const amount = columns.find((i) => i !== date && mostly(i, isAmountCell));
  if (date === undefined || amount === undefined) return undefined;
  const letters = (i: number) => cells(i).reduce((n, c) => n + (c.match(/\p{L}/gu)?.length ?? 0), 0);
  const [description] = columns.filter((i) => i !== date && i !== amount && letters(i) > 0).sort((a, b) => letters(b) - letters(a) || a - b);
  if (description === undefined) return undefined;
  return { hasHeader: false, ...at, date: { column: date, format: guessDateFormat(cells(date)) }, description: { column: description }, amount: { mode: "single", column: amount, invert: false } };
}

/** What a card issuer calls the payment it received; a checking account does not write these. */
const RECEIVED = /thank you|payment received/i;
const PAYMENT = /thank you|\b(?:payment|autopay|pymt|pmt)\b/i;

/**
 * Whether charges are positive in the file, and why. The payments decide where there are any: a
 * card file that has them as negative amounts has its charges as positive ones. Without payments
 * most rows of a card are charges, so most rows carry the sign of a charge.
 */
export function chargesArePositive(rows: ReadonlyArray<{ description: string; amountCents: bigint }>, card: { account: boolean; layout: boolean }): { invert: boolean; reason: string } | null {
  const known = card.account || card.layout;
  const payments = rows.filter((r) => r.amountCents !== 0n && (known ? PAYMENT : RECEIVED).test(r.description));
  const others = rows.filter((r) => r.amountCents !== 0n && !payments.includes(r));
  const positive = others.filter((r) => r.amountCents > 0n).length;
  const negative = others.length - positive;
  const paidNegative = payments.filter((r) => r.amountCents < 0n).length;
  if (payments.length > 0 && paidNegative !== payments.length - paidNegative) {
    const invert = paidNegative > payments.length - paidNegative;
    // Payments and charges with one sign say nothing: "payment" is then part of a merchant's name.
    if (others.length === 0 || (invert ? positive >= negative : negative >= positive)) {
      return invert
        ? { invert, reason: `The card payments in it are negative${positive > 0 ? ` and ${positive} of ${others.length} other rows are positive` : ""}, so charges are positive in this file. The signs are turned around: a charge is money out.` }
        : null;
    }
  }
  if (known && others.length > 0 && positive > negative) {
    return { invert: true, reason: `${positive} of ${others.length} rows are positive${card.account ? " and the account is a card" : ""}, so charges are positive in this file. The signs are turned around: a charge is money out.` };
  }
  return null;
}

/** Read a bank or card CSV's layout from its content. `accountType` is the account it goes into, when chosen. */
export function guessBankCsv(rows: readonly string[][], accountType?: AccountType): BankCsvGuess | undefined {
  let mapping: CsvMappingInput | undefined;
  let skipRows = 0;
  for (; skipRows <= MAX_SUMMARY_LINES && skipRows < rows.length; skipRows++) {
    mapping = guessBankTable(rows, skipRows);
    // Below the first line only a row that names the amount too is a header; a summary line may hold a date and a word.
    if (mapping && skipRows > 0 && mapping.hasHeader !== false && !namesAmount(rows[skipRows]!)) mapping = undefined;
    // A dated line of a summary above the table is no row of it.
    if (mapping && skipRows > 0 && mapping.hasHeader === false) mapping = undefined;
    if (mapping) break;
  }
  if (!mapping) return undefined;
  const reasons: string[] = [];
  let layout: BankCsvGuess["layout"] = null;
  const header = mapping.hasHeader === false ? null : rows[skipRows]!.map(headerKey);
  if (skipRows > 0) reasons.push(`The first ${skipRows === 1 ? "line is" : `${skipRows} lines are`} a summary; the table starts at line ${skipRows + 1}.`);
  if (header?.some((h) => h === "running bal.") && header.includes("amount")) {
    layout = "Bank of America";
    if (skipRows > 0) reasons.push("Bank of America's account downloads are described this way. Its opening balance line has no amount and is left out.");
  }
  if (!header) {
    const date = mapping.date.column;
    reasons.push("The file has no header row; the columns were told apart by what they hold.");
    if (date === 0 && mapping.amount.mode === "single" && mapping.amount.column === 1 && mapping.description.column === 4 && rows.slice(0, 20).every((r) => (r[2] ?? "").trim() === "*")) {
      layout = "Wells Fargo";
      reasons.push("Date, amount, an asterisk, a check number and the description: Wells Fargo's downloads are described this way.");
    }
  }
  if (header && ["trans. date", "post date", "description", "amount", "category"].every((h) => header.includes(h))) {
    layout = "Discover";
    reasons.push("The columns are those of Discover's card downloads.");
  }
  if (mapping.amount.mode === "single") {
    const amountAt = columnIndex(mapping.amount.column, rows[skipRows]!);
    const textAt = columnIndex(mapping.description.column, rows[skipRows]!);
    const values = rows.slice(skipRows + (header ? 1 : 0), skipRows + EVIDENCE_ROWS).flatMap((r) => {
      const amountCents = parseLooseMoney(r[amountAt] ?? "");
      return amountCents === undefined ? [] : [{ description: r[textAt] ?? "", amountCents }];
    });
    const account = accountType === "credit";
    // An account that is no card settles it, unless the file is a card's by its columns.
    const sign = accountType !== undefined && !account && layout !== "Discover" ? null : chargesArePositive(values, { account, layout: layout === "Discover" });
    if (sign) {
      mapping = { ...mapping, amount: { ...mapping.amount, invert: true } };
      reasons.push(sign.reason);
    }
  }
  return { mapping, layout, reasons };
}

const namesAmount = (row: readonly string[]) => row.some((c) => /\b(?:amount|debit|credit|withdrawals?|deposits?)\b/i.test(c)) && filled(row) >= 3;
const columnIndex = (ref: string | number, header: readonly string[]) => (typeof ref === "number" ? ref : header.findIndex((h) => headerKey(h) === headerKey(ref)));
