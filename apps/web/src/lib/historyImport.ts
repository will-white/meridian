import {
  addMonths,
  HISTORY_PRESETS,
  isInvestmentAccountType,
  AccountType,
  type AccountView,
  type HistoryAccountChoice,
  type HistoryCategoryChoice,
  type HistoryMappingInput,
  type HistoryPreviewResponse,
  type HistoryRunResult,
} from "@meridian/shared";
import { parseManualBalance } from "./accountForms.js";
import { monthLabel } from "./plan.js";

/** The page of the import of another app's history: what it asks, says and sends (improvements, import lane). */

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The kinds a new account may be: a budgeting app's file has no trades or positions. */
export const HISTORY_ACCOUNT_TYPES: readonly AccountType[] = AccountType.options.filter((t) => !isInvestmentAccountType(t));

/** What the page keeps for an account of the file: the choice, and the balance as typed. */
export interface AccountForm {
  choice: HistoryAccountChoice;
  balance: string;
}

/** The accounts a preview needs: only where rows go decides what is in the ledger, so typing a name asks nothing. */
export const previewAccounts = (forms: ReadonlyMap<string, AccountForm>): HistoryAccountChoice[] =>
  [...forms.values()].map(({ choice: c }) => (c.action === "new" ? { name: c.name, action: "new", newName: c.name || "New account", type: "checking", closed: false } : c));

/** The choice behind the account select: "skip", "new" or an account's id. */
export function accountChoice(name: string, value: string, row: Pick<HistoryPreviewResponse["accounts"][number], "suggestion" | "guessedType">): HistoryAccountChoice {
  if (value === "skip") return { name, action: "skip" };
  if (value !== "new") return { name, action: "existing", accountId: value };
  return row.suggestion.action === "new" ? row.suggestion : { name, action: "new", newName: name, type: row.guessedType, closed: false };
}
export const accountValue = (c: HistoryAccountChoice): string => (c.action === "existing" ? c.accountId : c.action);

/** Every account's choice for the import, or the first thing to correct. */
export function commitAccounts(p: Pick<HistoryPreviewResponse, "accounts">, forms: ReadonlyMap<string, AccountForm>, existing: readonly Pick<AccountView, "name">[]): { ok: true; accounts: HistoryAccountChoice[] } | { ok: false; error: string } {
  const taken = new Set(existing.map((a) => a.name.trim().toLowerCase()));
  const accounts: HistoryAccountChoice[] = [];
  for (const a of p.accounts) {
    const form = forms.get(a.name) ?? { choice: a.suggestion, balance: "" };
    const c = form.choice;
    if (c.action !== "new") {
      accounts.push(c);
      continue;
    }
    const name = c.newName.trim();
    if (name === "") return { ok: false, error: `Name the new account for "${a.name}".` };
    if (taken.has(name.toLowerCase())) return { ok: false, error: `There is an account named "${name}" already: choose it for "${a.name}", or give the new one another name.` };
    taken.add(name.toLowerCase());
    const balance = parseManualBalance(form.balance, c.type);
    if (!balance.ok) return { ok: false, error: `${name}: ${balance.error}` };
    accounts.push({ ...c, newName: name, ...(balance.cents === null ? {} : { balanceCents: balance.cents.toString() }) });
  }
  if (accounts.length > 0 && accounts.every((c) => c.action === "skip")) return { ok: false, error: "Every account is skipped." };
  return { ok: true, accounts };
}

/** The category select: "new", "none", "transfer" or a category's id. */
export const categoryValue = (c: HistoryCategoryChoice): string => (c.action === "existing" ? c.categoryId : c.action);
export function categoryChoice(key: string, value: string, suggestion: HistoryCategoryChoice): HistoryCategoryChoice {
  if (value === "none" || value === "transfer") return { key, action: value };
  if (value !== "new") return { key, action: "existing", categoryId: value };
  if (suggestion.action === "new") return suggestion;
  const at = key.indexOf(": ");
  return { key, action: "new", name: (at < 0 ? key : key.slice(at + 2)).slice(0, 100), bucket: "spending", group: at < 0 ? "" : key.slice(0, at).slice(0, 100) };
}

/** How many of the file's categories go where. */
export function categorySummary(choices: readonly HistoryCategoryChoice[]): string {
  const n = (action: HistoryCategoryChoice["action"]) => choices.filter((c) => c.action === action).length;
  const say = (action: HistoryCategoryChoice["action"], one: string, many: string) => (n(action) === 0 ? "" : `${n(action)} ${n(action) === 1 ? one : many}`);
  const parts = [
    say("existing", "goes to a category you have", "go to a category you have"),
    say("new", "is created", "are created"),
    say("transfer", "counts as a transfer", "count as transfers"),
    say("none", "is left uncategorized", "are left uncategorized"),
  ].filter(Boolean);
  return parts.length === 0 ? "The file names no categories." : `Of ${plural(choices.length, "category", "categories")} in the file, ${parts.join(", ")}.`;
}

/** What is left out and what is marked, one line each. */
export function countLines(p: Pick<HistoryPreviewResponse, "counts" | "errorCount">): string[] {
  const c = p.counts;
  const lines: string[] = [];
  const add = (n: number, text: string) => n > 0 && lines.push(`${n.toLocaleString("en-US")} ${text}`);
  add(c.duplicates, c.duplicates === 1 ? "is in the register already (from the bank feed, a file or an earlier import) and is not added again" : "are in the register already (from the bank feed, a file or an earlier import) and are not added again");
  add(c.skipped, `left out with the accounts you skip`);
  add(c.pending, "pending, left out: the bank or a later export brings them once they are final");
  add(c.future, "dated after today, left out");
  add(c.later, "after the last day you chose, left out");
  add(c.excludedOut, "left out because the other app excluded them");
  add(c.splits, "split over several categories");
  add(c.transferParts, `${c.transferParts === 1 ? "part" : "parts"} of splits went to or came from another account: a split cannot mark that, so ${c.transferParts === 1 ? "it stays" : "they stay"} uncategorized and ${c.transferParts === 1 ? "counts" : "count"} as spending or income until you choose a category`)
  add(c.transfers, "marked as transfers between your accounts: in neither spending nor income");
  add(c.balanceEntries, "opening balances or balance corrections, kept as transfers");
  add(p.errorCount, `line${p.errorCount === 1 ? "" : "s"} could not be read`);
  return lines;
}

/** Why the imported months do not disturb the plan, and what they do change. */
export function planLines(plan: HistoryPreviewResponse["plan"]): string[] {
  const start = monthLabel(plan.startMonth);
  const lines = [`Your plan starts in ${start}. Rows before that show in the register, the reports, recurring payments and the retirement baseline, and carry nothing into the plan.`];
  if (plan.before > 0) lines.push(`${plural(plan.before, "row is", "rows are")} from before ${start}.`);
  if (plan.within > 0) {
    lines.push(`${plural(plan.within, "row is", "rows are")} from ${start} or later and ${plan.within === 1 ? "counts" : "count"} as spending or income in those plan months.`);
    if (plan.rollover.length > 0) lines.push(`${plan.rollover.length === 1 ? "One category carries" : "These categories carry"} money over from month to month (${plan.rollover.slice(0, 5).join(", ")}${plan.rollover.length > 5 ? ` and ${plan.rollover.length - 5} more` : ""}), so new spending there changes what is carried. To leave the plan alone, import only up to the last day of ${monthLabel(addMonths(plan.startMonth, -1))}.`);
  }
  return lines;
}

export function runResultText(r: HistoryRunResult): string {
  const made = [
    r.accountsCreated > 0 ? plural(r.accountsCreated, "account") : "",
    r.categoriesCreated > 0 ? plural(r.categoriesCreated, "category", "categories") : "",
    r.payeesCreated > 0 ? plural(r.payeesCreated, "payee") : "",
  ].filter(Boolean);
  return [
    `${plural(r.created, "transaction")} added.`,
    r.duplicates > 0 ? `${r.duplicates.toLocaleString("en-US")} ${r.duplicates === 1 ? "was" : "were"} in the register already.` : "",
    made.length > 0 ? `Created: ${made.join(", ")}.` : "",
    r.transfersPaired > 0 ? `${plural(r.transfersPaired, "transfer")} matched between accounts.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The apps whose layouts are known, and which of them were never checked against the app itself. */
export const knownApps = Object.values(HISTORY_PRESETS).map((p) => p.name);

export type HistoryColumnField = "date" | "account" | "payee" | "original" | "category" | "group" | "tags" | "notes" | "status" | "excluded" | "type";
export const HISTORY_FIELDS: ReadonlyArray<readonly [Exclude<HistoryColumnField, "date" | "payee">, string]> = [
  ["account", "Account column"],
  ["original", "Bank's own text column"],
  ["category", "Category column"],
  ["group", "Category group column"],
  ["tags", "Tags column"],
  ["notes", "Notes column"],
  ["status", "Pending or posted column"],
  ["excluded", "Excluded column"],
  ["type", "Type column (says what is a transfer)"],
];

export function setHistoryColumn(m: HistoryMappingInput, field: HistoryColumnField, column: string): HistoryMappingInput {
  if (field === "date") return { ...m, date: { ...m.date, column } };
  if (field === "payee") return { ...m, payee: { column }, payeeElse: undefined };
  return { ...m, [field]: column === "" ? undefined : { column } };
}

export function setHistoryAmountMode(m: HistoryMappingInput, mode: HistoryMappingInput["amount"]["mode"]): HistoryMappingInput {
  const a = m.amount;
  const column = a.mode === "split" ? a.outColumn : a.column;
  return { ...m, amount: mode === "split" ? { mode, outColumn: column, inColumn: column } : mode === "typed" ? { mode, column, typeColumn: column } : { mode, column, invert: false } };
}

/** A start for a file whose columns say nothing. */
export const handBuiltHistoryMapping = ({ headers, delimiter }: Pick<HistoryPreviewResponse, "headers" | "delimiter">): HistoryMappingInput => {
  const at = (i: number) => headers[Math.min(i, headers.length - 1)] ?? 0;
  return { app: "other", delimiter, date: { column: at(0), format: "MM/DD/YYYY" }, payee: { column: at(1) }, amount: { mode: "single", column: at(2) } };
};
