import type { IsoDate } from "./dates.js";
import { formatCents } from "./money.js";
import { sanitizeText } from "./sanitize.js";

/**
 * The CSV writer of the report exports (docs/design/phase-6/polish.md §1.9). UTF-8 with a byte
 * order mark, CRLF. The cell's type, not a pattern, decides what is a number: names come from
 * banks and files, and a payee called "=HYPERLINK(…)" or "-12.34" must never reach a spreadsheet as
 * a formula or a figure.
 *
 * Known limit: a file opened in a spreadsheet and saved again may lose the leading apostrophe that
 * protects such a cell.
 */
export type CsvCell = { text: string } | { cents: bigint } | { int: number } | { date: IsoDate } | null;

const BOM = "\uFEFF";
/** What a spreadsheet reads as the start of a formula, the full-width forms included. */
const FORMULA_START = /^\s*[=+\-@＝＋－＠]/u;
const CONTROL_START = /^[\t\r\n]/;
const MAX_TEXT = 2000;

function textCell(raw: string): string {
  const clean = sanitizeText(raw, MAX_TEXT);
  // Sanitizing trims; one leading space stays, so that the cell reads as the ledger does.
  const text = raw.startsWith(" ") && clean !== "" ? ` ${clean}` : clean;
  const guarded = FORMULA_START.test(text) || CONTROL_START.test(raw) ? `'${text}` : text;
  return `"${guarded.replace(/"/g, '""')}"`;
}

function cell(c: CsvCell): string {
  if (c === null) return "";
  if ("text" in c) return textCell(c.text);
  if ("cents" in c) return formatCents(c.cents);
  if ("int" in c) return Number.isSafeInteger(c.int) ? String(c.int) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(c.date) ? c.date : textCell(c.date);
}

export function writeCsv(header: readonly string[], rows: Iterable<readonly CsvCell[]>): string {
  const lines = [header.map(textCell).join(",")];
  for (const row of rows) lines.push(row.map(cell).join(","));
  return `${BOM}${lines.join("\r\n")}\r\n`;
}
