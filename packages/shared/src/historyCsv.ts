import { z } from "zod";
import { ColumnRef, CsvDateFormat, csvIdText, guessDateFormat, headerKey, looksLikeDecimalComma, parseCsvDate, parseLooseMoney, previewCells } from "./csv.js";
import { sha256Hex } from "./crypto.js";
import type { IsoDate } from "./dates.js";
import { sanitizeText } from "./sanitize.js";

/**
 * The whole export of another budgeting app: one CSV with an account column (docs/improvements.md,
 * "Import lane", 3). This module reads the file; `packages/db/src/services/historyImport.ts`
 * compares it with the ledger and writes it.
 */

export const HistoryApp = z.enum(["simplifi", "monarch", "ynab", "mint", "actual", "rocket_money", "copilot", "quicken", "other"]);
export type HistoryApp = z.infer<typeof HistoryApp>;

export interface HistoryPreset {
  name: string;
  /** Header names (lower case) that only this app's export has together. */
  signature: readonly string[];
  /** Splits come as plain rows that share the day, the payee and the bank's text. */
  splitRows: boolean;
  /** Where the layout comes from; `confirmed` when that is the app's own source or an open-source reader of the files. */
  confirmed: boolean;
  source: string;
}

export const HISTORY_PRESETS: Record<Exclude<HistoryApp, "other">, HistoryPreset> = {
  actual: { name: "Actual Budget", signature: ["account", "date", "payee", "notes", "category", "amount", "cleared"], splitRows: false, confirmed: true, source: "Actual's own export code" },
  mint: { name: "Mint", signature: ["date", "description", "original description", "amount", "transaction type", "category", "account name"], splitRows: true, confirmed: true, source: "an open-source reader of Mint's files" },
  rocket_money: { name: "Rocket Money", signature: ["original date", "account name", "institution name", "custom name", "ignored from"], splitRows: true, confirmed: false, source: "the column list of an open-source tool; which sign a purchase has is read from the file" },
  copilot: { name: "Copilot", signature: ["date", "name", "amount", "parent category", "excluded", "account", "account mask"], splitRows: true, confirmed: false, source: "the descriptions of two open-source tools" },
  monarch: { name: "Monarch", signature: ["date", "merchant", "category", "account", "original statement", "amount"], splitRows: true, confirmed: false, source: "third-party descriptions" },
  ynab: { name: "YNAB", signature: ["account", "date", "payee", "outflow", "inflow"], splitRows: false, confirmed: false, source: "YNAB's help and third-party tools" },
  simplifi: { name: "Quicken Simplifi", signature: ["account", "payee", "category", "tags", "amount", "date|postedon", "status|state"], splitRows: true, confirmed: false, source: "users' posts about the export" },
  quicken: { name: "Quicken", signature: ["date", "account", "payee", "memo/notes|memo", "tag|tags", "clr|scheduled|num|chknum|check #", "amount"], splitRows: false, confirmed: false, source: "third-party descriptions; the columns follow the register's own" },
};

const Column = z.object({ column: ColumnRef });
export const HistoryMapping = z.object({
  app: HistoryApp.default("other"),
  delimiter: z.enum([",", "\t", ";"]).default(","),
  /** Lines above the header. */
  skipRows: z.number().int().min(0).max(100).default(0),
  date: z.object({ column: ColumnRef, format: CsvDateFormat }),
  /** Without one every row belongs to one account, `ONE_ACCOUNT`. */
  account: Column.optional(),
  payee: Column,
  /** Read when the payee cell is empty. */
  payeeElse: Column.optional(),
  /** The bank's own text, which later syncs are recognised by. */
  original: Column.optional(),
  /** A name, or "Group: Name" when there is no group column. */
  category: Column.optional(),
  group: Column.optional(),
  tags: Column.optional(),
  notes: Column.optional(),
  amount: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("single"), column: ColumnRef, /** Money out is positive in the file. */ invert: z.boolean().default(false) }),
    z.object({ mode: z.literal("split"), outColumn: ColumnRef, inColumn: ColumnRef }),
    /** Unsigned amounts, with "debit" or "credit" in another column. */
    z.object({ mode: z.literal("typed"), column: ColumnRef, typeColumn: ColumnRef }),
  ]),
  status: Column.optional(),
  excluded: Column.optional(),
  type: Column.optional(),
  /** Rows of one account, day, payee and bank text with different categories are one purchase, split. */
  joinSplitRows: z.boolean().default(false),
});
export type HistoryMapping = z.infer<typeof HistoryMapping>;
export type HistoryMappingInput = z.input<typeof HistoryMapping>;

/** The account name of a file without an account column. */
export const ONE_ACCOUNT = "This file";

export interface HistoryLine {
  amountCents: bigint;
  category: string;
  memo: string;
  /** The file says this part went to or came from another account: a split line has no transfer mark, so it stays without a category. */
  transfer?: true;
}
export interface HistoryRow {
  rowIndex: number;
  account: string;
  date: IsoDate;
  amountCents: bigint;
  /** As the app shows it; may be empty. */
  payee: string;
  /** The bank's text, or the payee when the file has none. */
  original: string;
  /** "Group: Name", "Name" or "". */
  category: string;
  tags: string[];
  notes: string;
  pending: boolean;
  /** The app left it out of its budget or reports. */
  excluded: boolean;
  /** The file itself says it is a transfer. */
  transfer: boolean;
  /** An opening balance or a balance correction, not money in or out. */
  balanceEntry: boolean;
  /** The parts of a split purchase, adding up to the amount; null for an ordinary row. */
  lines: HistoryLine[] | null;
  /** The parts were joined because they look alike, not because the file marks them. */
  joined: boolean;
  /** The rows of the file that were joined, as they stand in it: the bank may know them as purchases of their own. */
  apart: HistoryRow[] | null;
  externalId: string;
}
export interface HistoryFile {
  rows: HistoryRow[];
  errors: Array<{ rowIndex: number; message: string }>;
  /** Purchases that look split although `joinSplitRows` is off. */
  looksSplit: number;
}

/** Lets other work run: a large file is read in slices. */
export type Pause = () => Promise<void>;
const noPause: Pause = async () => {};
const SLICE = 2000;

/** The records of a delimited text, one at a time (RFC 4180, as `parseCsv`). */
function* records(text: string, delimiter: string): Generator<string[]> {
  let row: string[] = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    let field = "";
    if (text[i] === '"') {
      for (i++; i < n; ) {
        const q = text.indexOf('"', i);
        if (q < 0) {
          field += text.slice(i);
          i = n;
        } else {
          field += text.slice(i, q);
          i = q + 1;
          if (text[i] !== '"') break;
          field += '"';
          i++;
        }
      }
    }
    const from = i;
    while (i < n && text[i] !== delimiter && text[i] !== "\n" && text[i] !== "\r") i++;
    row.push(field + text.slice(from, i));
    if (text[i] === delimiter) {
      i++;
      if (i < n) continue;
      row.push("");
    }
    if (text[i] === "\r" && text[i + 1] === "\n") i++;
    i++;
    if (row.length > 1 || row[0] !== "") yield row;
    row = [];
  }
}

export async function parseDelimited(text: string, delimiter: string, pause: Pause = noPause): Promise<string[][]> {
  const out: string[][] = [];
  for (const row of records(text, delimiter)) {
    out.push(row);
    if (out.length % SLICE === 0) await pause();
  }
  return out;
}

/** The delimiter the file's first lines use most. */
export function guessDelimiter(text: string): HistoryMapping["delimiter"] {
  const head = text.slice(0, 5000).split(/\r?\n/).slice(0, 20).join("\n").replace(/"[^"]*"/g, "");
  const count = (d: string) => head.split(d).length;
  const by = ([",", "\t", ";"] as const).map((d) => [d, count(d)] as const).sort((a, b) => b[1] - a[1]);
  return by[0]![0];
}

const FIELDS = {
  date: ["date", "transaction date", "postedon", "posted on", "posted date", "trans date"],
  account: ["account", "account name"],
  payee: ["payee", "merchant", "custom name", "name", "description", "merchant name"],
  original: ["original statement", "original description", "original name", "statement description", "fi payee", "bank description"],
  category: ["category", "category group/category", "category name"],
  group: ["category group", "category_group", "parent category", "group", "master category"],
  tags: ["tags", "labels", "tag", "label"],
  notes: ["notes", "note", "memo", "memo/notes", "comment", "comments"],
  amount: ["amount", "transaction amount", "amount (usd)", "value"],
  out: ["outflow", "debit", "money out", "withdrawal", "withdrawals"],
  in: ["inflow", "credit", "money in", "deposit", "deposits"],
  direction: ["transaction type", "debit/credit", "credit/debit", "credit debit indicator"],
  status: ["status", "state"],
  excluded: ["excluded", "ignored from", "exclude", "hidden", "exclusion", "ignored"],
  type: ["type"],
} as const;

/** Header lines looked for below title lines. */
const TITLE_LINES = 15;

export interface HistoryGuess {
  mapping: HistoryMappingInput;
  reasons: string[];
}

function detectApp(header: readonly string[]): HistoryApp {
  const has = (name: string) => name.split("|").some((n) => header.includes(n));
  for (const app of ["mint", "rocket_money", "copilot", "monarch", "ynab", "actual", "simplifi", "quicken"] as const) if (HISTORY_PRESETS[app].signature.every(has)) return app;
  return "other";
}

/** Find the header, the columns, the date format and the direction of the amounts. Undefined when there is no date, amount or payee column. */
export function guessHistoryMapping(rows: readonly string[][], delimiter: HistoryMapping["delimiter"] = ","): HistoryGuess | undefined {
  for (let skipRows = 0; skipRows <= TITLE_LINES && skipRows < rows.length; skipRows++) {
    const shown = previewCells([rows[skipRows]!])[0]!;
    const keys = shown.map((c) => c.trim().toLowerCase());
    const used = new Set<number>();
    const find = (field: keyof typeof FIELDS): { column: string | number } | undefined => {
      for (const name of FIELDS[field]) {
        const i = keys.findIndex((k, at) => k === name && !used.has(at));
        if (i >= 0) {
          used.add(i);
          return { column: shown[i]! };
        }
      }
      return undefined;
    };
    const date = find("date");
    const amountColumn = find("amount");
    const out = find("out");
    const inflow = find("in");
    if (!date || (!amountColumn && !(out && inflow))) continue;
    const app = detectApp(keys);
    const body = rows.slice(skipRows + 1);
    const cells = (ref: { column: string | number }) => {
      const i = columnOf(ref.column, rows[skipRows]!);
      return body.map((r) => r[i] ?? "");
    };
    const direction = find("direction");
    const account = find("account");
    const original = find("original") ?? (app === "rocket_money" && keys.includes("description") ? { column: shown[keys.indexOf("description")]! } : undefined);
    const payee = find("payee") ?? original;
    if (!payee) continue;
    const group = find("group");
    const category = find("category");
    const reasons: string[] = [];
    const preset = app === "other" ? undefined : HISTORY_PRESETS[app];
    if (preset) reasons.push(`The columns are those of a ${preset.name} export${preset.confirmed ? "" : `, as far as known (from ${preset.source}): check the first rows below`}.`);
    if (skipRows > 0) reasons.push(`The table starts at line ${skipRows + 1}.`);
    const typed = direction && amountColumn && cells(direction).some((c) => /^(debit|credit|dr|cr)$/i.test(c.trim()));
    let amount: HistoryMappingInput["amount"];
    if (out && inflow) amount = { mode: "split", outColumn: out.column, inColumn: inflow.column };
    else if (typed) amount = { mode: "typed", column: amountColumn!.column, typeColumn: direction!.column };
    else {
      const sign = spendingIsPositive(cells(amountColumn!), category ? cells(category) : [], group ? cells(group) : []);
      amount = { mode: "single", column: amountColumn!.column, invert: sign.invert };
      if (sign.reason) reasons.push(sign.reason);
    }
    const optional = Object.fromEntries(
      Object.entries({ account, payeeElse: app === "rocket_money" ? find("payee") : undefined, original, category, group, tags: find("tags"), notes: find("notes"), status: find("status"), excluded: find("excluded"), type: find("type") }).filter(([, v]) => v !== undefined),
    );
    return { mapping: { app, delimiter, skipRows, date: { column: date.column, format: guessDateFormat(cells(date).map(dateText)) }, payee, ...optional, amount, joinSplitRows: preset ? preset.splitRows : original !== undefined }, reasons };
  }
  return undefined;
}

const INCOME_TAX = /\b(tax|taxes|withholding)\b/i;
const INCOME = /\b(income|paychecks?|salary|payroll|wages|ready to assign)\b/i;

/** Money in is negative in the file (Copilot): the income rows say so, or else nearly every row is positive. */
function spendingIsPositive(amounts: readonly string[], categories: readonly string[], groups: readonly string[]): { invert: boolean; reason: string | null } {
  let [income, incomeNegative, positive, negative] = [0, 0, 0, 0];
  amounts.forEach((cell, i) => {
    const cents = moneyOf(cell);
    if (!cents) return;
    // "Income Tax" is money out.
    if (INCOME.test(`${groups[i] ?? ""} ${categories[i] ?? ""}`) && !INCOME_TAX.test(categories[i] ?? "")) {
      income++;
      if (cents < 0n) incomeNegative++;
    } else if (cents > 0n) positive++;
    else negative++;
  });
  const turned = "The signs are turned around";
  if (income > 0 && incomeNegative * 2 > income && positive >= negative) return { invert: true, reason: `${incomeNegative} of ${income} income rows are negative and most others positive, so spending is positive in this file. ${turned}.` };
  const mostlyPositive = positive > 0 && positive >= negative * 4;
  if (income > 0 && incomeNegative * 2 !== income) {
    // The income rows say that money in is positive (or both kinds are mostly negative): the other rows may disagree.
    const doubt = incomeNegative * 2 < income ? mostlyPositive : negative > positive;
    return { invert: false, reason: doubt ? `The income rows and the others have the same sign in most rows, so the file does not say which sign spending has. The signs are left as they are: check that a purchase shows as money out.` : null };
  }
  return mostlyPositive ? { invert: true, reason: `${positive} of ${positive + negative} rows are positive, so spending is taken to be positive in this file. ${turned}: check that a purchase shows as money out.` } : { invert: false, reason: null };
}

/** The mapping names a column the file does not have. */
export class HistoryMappingError extends Error {}

function columnOf(ref: string | number, header: readonly string[]): number {
  if (typeof ref === "number") return ref;
  const i = header.findIndex((h) => headerKey(h) === headerKey(ref));
  if (i < 0) throw new HistoryMappingError(`Column "${sanitizeText(ref, 50)}" not found in header`);
  return i;
}

const moneyOf = (cell: string) => parseLooseMoney(cell.replace(/[\u2212\u2013]/g, "-"));
/** "2026-01-05T00:00:00Z" → "2026-01-05". */
const dateText = (cell: string) => cell.trim().replace(/^(\d{4}-\d{2}-\d{2})[T ].*$/, "$1");
/** Exports protect a text that a spreadsheet would read as a formula with an apostrophe. */
const plain = (cell: string, max: number) => sanitizeText(cell.replace(/^'(?=[=+\-@])/, ""), max);

const PART = /^\(?split\s*\(?(\d+)\s*(?:\/|of)\s*(\d+)\)\s*/i;
const WHOLE = /^\(split into (\d+)\)\s*/i;
const BALANCE_ENTRY = /^(?:starting balance|opening balance|initial balance|manual balance adjustment|reconciliation balance adjustment|balance adjustment|reconciliation discrepancy)$/i;
/** Alike rows beyond this number are separate purchases, not the parts of one. */
const MAX_JOINED = 20;

/** "Group: Name" from the two cells, or from one that holds both. */
export function historyCategoryKey(group: string, name: string): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const [g, n] = [clean(group), clean(name)];
  if (n === "") return "";
  return g !== "" && g.toLowerCase() !== n.toLowerCase() && !n.toLowerCase().startsWith(`${g.toLowerCase()}:`) ? `${g}: ${n}` : n.replace(/\s*:\s*/, ": ");
}
export function historyCategoryParts(key: string): { group: string; name: string } {
  const at = key.indexOf(": ");
  return at > 0 ? { group: key.slice(0, at), name: key.slice(at + 2) } : { group: "", name: key };
}

type Draft = Omit<HistoryRow, "externalId" | "apart"> & { apart: Draft[] | null };

/** Read a file's rows with a mapping. Rows that cannot be read are reported, not thrown. */
export async function mapHistoryRows(rows: readonly string[][], input: HistoryMappingInput, pause: Pause = noPause): Promise<HistoryFile> {
  const m = HistoryMapping.parse(input);
  const header = rows[m.skipRows] ?? [];
  const at = (c: { column: ColumnRef } | undefined) => (c ? columnOf(c.column, header) : -1);
  const col = { date: at(m.date), account: at(m.account), payee: at(m.payee), payeeElse: at(m.payeeElse), original: at(m.original), category: at(m.category), group: at(m.group), tags: at(m.tags), notes: at(m.notes), status: at(m.status), excluded: at(m.excluded), type: at(m.type) };
  const a = m.amount;
  const money =
    a.mode === "single"
      ? { cols: [columnOf(a.column, header)], read: ([v]: Array<bigint | undefined>) => (v === undefined ? undefined : a.invert ? -v : v) }
      : a.mode === "split"
        ? {
            cols: [columnOf(a.outColumn, header), columnOf(a.inColumn, header)],
            // Both filled ("$0.00" and "$5.00"): what came in less what went out.
            read: ([out, into]: Array<bigint | undefined>) => (out === undefined && into === undefined ? undefined : (into ?? 0n) - (out !== undefined && a.outColumn !== a.inColumn ? (out < 0n ? -out : out) : 0n)),
          }
        : { cols: [columnOf(a.column, header)], read: ([v]: Array<bigint | undefined>) => v };
  const typeCol = a.mode === "typed" ? columnOf(a.typeColumn, header) : -1;

  const drafts: Draft[] = [];
  const errors: HistoryFile["errors"] = [];
  const open = new Map<string, { draft: Draft; parts: Set<number>; whole: boolean }>();
  /** Parts of marked splits without a category, with their payees. */
  const unnamed: Array<{ line: HistoryLine; payee: string }> = [];
  for (let i = m.skipRows + 1; i < rows.length; i++) {
    if (i % SLICE === 0) await pause();
    const row = rows[i]!;
    if (row.every((c) => c.trim() === "")) continue;
    const cell = (c: number, max = 200) => (c < 0 ? "" : plain(row[c] ?? "", max));
    const date = parseCsvDate(dateText(row[col.date] ?? ""), m.date.format);
    if (!date) {
      errors.push({ rowIndex: i, message: `Unreadable date "${sanitizeText(row[col.date] ?? "", 50)}"` });
      continue;
    }
    let amountCents = money.read(money.cols.map((c) => moneyOf(row[c] ?? "")));
    if (amountCents !== undefined && typeCol >= 0) {
      const kind = (row[typeCol] ?? "").trim();
      const size = amountCents < 0n ? -amountCents : amountCents;
      if (/^(debit|dr)$/i.test(kind)) amountCents = -size;
      else if (/^(credit|cr)$/i.test(kind)) amountCents = size;
      else amountCents = undefined;
    }
    if (amountCents === undefined) {
      const comma = money.cols.map((c) => row[c] ?? "").find((c) => looksLikeDecimalComma(c));
      errors.push({ rowIndex: i, message: comma !== undefined ? `Unreadable amount "${sanitizeText(comma, 50)}": a comma before the cents is not read; export the file with a decimal point` : "Unreadable amount" });
      continue;
    }
    const account = col.account < 0 ? ONE_ACCOUNT : cell(col.account) || "(no account)";
    const payee = cell(col.payee) || cell(col.payeeElse);
    const category = historyCategoryKey(cell(col.group, 100), cell(col.category, 200));
    let notes = cell(col.notes, 500);
    const excluded = cell(col.excluded);
    const part = PART.exec(notes);
    const whole = part ? null : WHOLE.exec(notes);
    if (part) notes = notes.slice(part[0].length);
    if (whole) notes = notes.slice(whole[0].length);
    const draft: Draft = {
      rowIndex: i,
      account,
      date,
      amountCents,
      payee,
      original: cell(col.original, 500) || payee,
      category,
      tags: [...new Set(cell(col.tags, 500).split(/[,;]/).map((t) => t.trim()).filter((t) => t !== ""))],
      notes,
      pending: /^pending$/i.test(cell(col.status)),
      excluded: excluded !== "" && !/^(false|no|0|none|n)$/i.test(excluded),
      transfer: /^transfer\s*:/i.test(payee) || /^\[.+\]$/.test(category) || /^(internal )?transfer$/i.test(cell(col.type)),
      balanceEntry: BALANCE_ENTRY.test(payee),
      lines: null,
      joined: false,
      apart: null,
    };
    if (draft.transfer && /^\[.+\]$/.test(category)) draft.category = "";

    if (!part && !whole) {
      drafts.push(draft);
      continue;
    }
    // The parts of a split the file marks as such, one after another.
    const total = Number(part ? part[2] : whole![1]);
    const key = `${account}|${date}|${total}`;
    const held = open.get(key);
    if (whole) {
      drafts.push({ ...draft, amountCents: 0n, category: "", lines: [] });
      open.set(key, { draft: drafts[drafts.length - 1]!, parts: new Set(), whole: true });
      continue;
    }
    const nth = Number(part![1]);
    let group = held && !held.parts.has(nth) ? held : undefined;
    if (!group) {
      drafts.push({ ...draft, amountCents: 0n, category: "", transfer: false, lines: [] });
      open.set(key, (group = { draft: drafts[drafts.length - 1]!, parts: new Set(), whole: false }));
    }
    group.parts.add(nth);
    group.draft.amountCents += amountCents;
    const line: HistoryLine = { amountCents, category: draft.category, memo: draft.transfer ? payee : notes, ...(draft.transfer ? { transfer: true } : {}) };
    group.draft.lines!.push(line);
    if (!draft.transfer && category === "") unnamed.push({ line, payee });
    for (const t of draft.tags) if (!group.draft.tags.includes(t)) group.draft.tags.push(t);
    // A part that is a transfer names the other account; the purchase has the first real payee.
    if (/^transfer\s*:/i.test(group.draft.payee) && !draft.transfer) group.draft.payee = group.draft.original = payee;
    if (!group.whole && group.draft.notes === notes) group.draft.notes = "";
    if (group.parts.size === total) open.delete(key);
  }

  // Actual writes a transfer with the other account as its payee and no category.
  const accounts = new Set(drafts.map((d) => d.account.toLowerCase()));
  for (const { line, payee } of unnamed) {
    if (accounts.size < 2 || !accounts.has(payee.toLowerCase())) continue;
    line.transfer = true;
    line.memo ||= payee;
  }
  for (const d of drafts) {
    if (d.category === "" && d.lines === null && accounts.size > 1 && accounts.has(d.payee.toLowerCase())) d.transfer = true;
    if (d.lines !== null && d.lines.length < 2) {
      const [only] = d.lines;
      if (only) [d.category, d.transfer] = [only.category, only.transfer === true];
      d.lines = null;
    }
  }

  const { kept, looksSplit } = joinAlike(drafts, m.joinSplitRows);
  await pause();

  // The day, the amount and the bank's text, not the category or the payee's name: those are edited in the other app.
  // A joined row says so in its id (`isJoinedRow`), and its rows have the ids they would have by themselves.
  const ids = new Map<Draft, string>();
  const seen = new Map<string, number>();
  const all = kept.flatMap((d) => [d, ...(d.apart ?? [])]);
  for (let i = 0; i < all.length; i += 500) {
    const slice = all.slice(i, i + 500).map((d) => {
      const base = `${csvIdText(d.account)}|${d.date}|${d.amountCents}|${csvIdText(d.original)}`;
      const key = `${d.joined ? JOINED_ID : "hist:"}${base}`;
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      return { d, base, n };
    });
    const hashes = await Promise.all(slice.map((x) => sha256Hex(x.base)));
    slice.forEach(({ d, n }, j) => ids.set(d, `${d.joined ? JOINED_ID : "hist:"}${hashes[j]}${n > 0 ? `:${n}` : ""}`));
    await pause();
  }
  const finished = (d: Draft): HistoryRow => ({ ...d, apart: d.apart && d.apart.map(finished), externalId: ids.get(d)! });
  const out = kept.map(finished);
  return { rows: out, errors, looksSplit };
}

const JOINED_ID = "hist:joined:";
/** Whether a ledger row came from several rows of a history file that were joined because they look alike. */
export const isJoinedRow = (externalId: string | null): boolean => externalId !== null && externalId.startsWith(JOINED_ID) && !externalId.includes("#");

/** Rows of one account, day, payee and bank text whose categories all differ are the parts of one purchase. */
function joinAlike(drafts: readonly Draft[], join: boolean): { kept: Draft[]; looksSplit: number } {
  const alike = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (d.lines !== null || d.transfer || d.pending || d.balanceEntry || d.category === "" || d.amountCents === 0n) continue;
    const key = `${d.account}|${d.date}|${d.amountCents < 0n}|${d.excluded}|${d.payee.toLowerCase()}|${d.original.toLowerCase()}`;
    const list = alike.get(key);
    if (list) list.push(d);
    else alike.set(key, [d]);
  }
  const gone = new Set<Draft>();
  let looksSplit = 0;
  for (const group of alike.values()) {
    if (group.length < 2 || group.length > MAX_JOINED || new Set(group.map((d) => d.category)).size !== group.length) continue;
    looksSplit++;
    if (!join) continue;
    const first = group[0]!;
    first.apart = group.map((d) => ({ ...d }));
    first.lines = group.map((d) => ({ amountCents: d.amountCents, category: d.category, memo: d.notes }));
    first.joined = true;
    first.amountCents = group.reduce((n, d) => n + d.amountCents, 0n);
    first.category = "";
    first.tags = [...new Set(group.flatMap((d) => d.tags))];
    const notes = new Set(group.map((d) => d.notes));
    if (notes.size > 1) first.notes = "";
    else for (const l of first.lines) l.memo = "";
    for (const d of group.slice(1)) gone.add(d);
  }
  return { kept: gone.size > 0 ? drafts.filter((d) => !gone.has(d)) : [...drafts], looksSplit: join ? 0 : looksSplit };
}
