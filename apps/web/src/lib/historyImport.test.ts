import { describe, expect, it } from "vitest";
import type { HistoryAccountChoice, HistoryPreviewResponse } from "@meridian/shared";
import { accountChoice, categoryChoice, categorySummary, commitAccounts, countLines, handBuiltHistoryMapping, planLines, previewAccounts, runResultText, setHistoryAmountMode, setHistoryColumn, type AccountForm } from "./historyImport.js";
import { importHistoryLine } from "./ledgerCorrections.js";

const fresh = (name: string, over: object = {}): HistoryAccountChoice => ({ name, action: "new", newName: name, type: "checking", closed: false, ...over });
const rows = (...choices: HistoryAccountChoice[]) => ({ accounts: choices.map((suggestion) => ({ name: suggestion.name, suggestion, guessedType: "checking" as const, rows: 1, firstDate: "2026-01-01", lastDate: "2026-01-01", inCents: "0", outCents: "0", fresh: 1, duplicates: 0, suspects: 0 })) });
const counts = { read: 0, splits: 0, transferParts: 0, transfers: 0, balanceEntries: 0, excluded: 0, pending: 0, future: 0, later: 0, skipped: 0, excludedOut: 0, duplicates: 0, suspects: 0, fresh: 0 };

describe("the import of another app's history on the page", () => {
  it("sends each account's choice, with the balance read by its kind: what is owed on a card is negative", () => {
    const forms = new Map<string, AccountForm>([["Card", { choice: fresh("Card", { newName: " Blue card ", type: "credit" }), balance: "1,250.50" }]]);
    expect(commitAccounts(rows(fresh("Card"), { name: "Old", action: "skip" }), forms, [{ name: "Everyday" }])).toEqual({ ok: true, accounts: [fresh("Card", { newName: "Blue card", type: "credit", balanceCents: "-125050" }), { name: "Old", action: "skip" }] });
  });
  it("says what to correct first", () => {
    const problem = (form: AccountForm) => commitAccounts(rows(fresh("Card")), new Map([["Card", form]]), [{ name: "Everyday" }]);
    expect(problem({ choice: fresh("Card", { newName: " " }), balance: "" })).toEqual({ ok: false, error: 'Name the new account for "Card".' });
    expect(problem({ choice: fresh("Card", { newName: "everyday" }), balance: "" })).toMatchObject({ ok: false, error: expect.stringContaining("already") });
    expect(problem({ choice: fresh("Card"), balance: "abc" })).toEqual({ ok: false, error: "Card: Not an amount" });
    expect(problem({ choice: { name: "Card", action: "skip" }, balance: "" })).toEqual({ ok: false, error: "Every account is skipped." });
  });
  it("previews again when the rows go elsewhere, not when a name is typed", () => {
    const forms = (choice: HistoryAccountChoice) => new Map([["A", { choice, balance: "5" }]]);
    expect(previewAccounts(forms(fresh("A", { newName: "x", type: "loan" })))).toEqual(previewAccounts(forms(fresh("A", { newName: "xy" }))));
    expect(accountChoice("A", "new", { suggestion: { name: "A", action: "skip" }, guessedType: "credit" })).toEqual(fresh("A", { type: "credit" }));
    expect(accountChoice("A", "id", { suggestion: fresh("A"), guessedType: "checking" })).toEqual({ name: "A", action: "existing", accountId: "id" });
  });
  it("keeps the proposed new category, or names one by the file's group and name", () => {
    const suggestion = { key: "Food: Cafes", action: "new" as const, name: "Cafes", bucket: "bills" as const, group: "Food" };
    expect(categoryChoice("Food: Cafes", "new", suggestion)).toBe(suggestion);
    expect(categoryChoice("Food: Cafes", "new", { key: "Food: Cafes", action: "none" })).toEqual({ ...suggestion, bucket: "spending" });
    expect(categorySummary([suggestion, { key: "T", action: "transfer" }])).toBe("Of 2 categories in the file, 1 is created, 1 counts as a transfer.");
  });
  it("says what is left out, and what the plan does with the months", () => {
    expect(countLines({ counts, errorCount: 0 })).toEqual([]);
    expect(countLines({ counts: { ...counts, duplicates: 1200, pending: 1 }, errorCount: 1 })).toEqual(["1,200 are in the register already (from the bank feed, a file or an earlier import) and are not added again", "1 pending, left out: the bank or a later export brings them once they are final", "1 line could not be read"]);
    expect(countLines({ counts: { ...counts, splits: 1, transferParts: 1 }, errorCount: 0 })[1]).toMatch(/^1 part of splits went to or came from another account: .* it stays uncategorized/);
    const plan = (p: Partial<HistoryPreviewResponse["plan"]>) => planLines({ startMonth: "2026-10", before: 0, within: 0, rollover: ["Food"], ...p });
    expect(plan({})).toHaveLength(1);
    expect(plan({ before: 12 })[1]).toMatch(/^12 rows are from before Oct\w* 2026\.$/);
    expect(plan({ within: 1 })[2]).toMatch(/One category carries .*\(Food\).* last day of Sep\w* 2026\.$/);
  });
  it("sums up the import, and names it in the list of imports", () => {
    expect(runResultText({ ...counts, duplicates: 2, created: 1, accountsCreated: 1, categoriesCreated: 3, payeesCreated: 0, transfersPaired: 1, errors: 0 })).toBe("1 transaction added. 2 were in the register already. Created: 1 account, 3 categories. 1 transfer matched between accounts.");
    expect(importHistoryLine({ id: "x", startedAt: "2026-10-01T10:00:00Z", status: "ok", accountId: null, accountName: null, profileName: null, rowsRead: 3, created: 2, duplicates: 1, rowsHeld: 2, undoneAt: null, canUndo: true, kind: "csv.history", positionsDate: null })).toContain("several accounts · another app's history · 3 rows: 2 added, 1 already there");
  });
  it("changes one column at a time", () => {
    const m = handBuiltHistoryMapping({ headers: ["When", "Who", "How much"], delimiter: ";" });
    expect(m).toMatchObject({ delimiter: ";", date: { column: "When" }, payee: { column: "Who" }, amount: { mode: "single", column: "How much" } });
    expect(setHistoryColumn(setHistoryColumn(m, "tags", "Who"), "tags", "").tags).toBeUndefined();
    expect(setHistoryAmountMode(m, "split").amount).toEqual({ mode: "split", outColumn: "How much", inColumn: "How much" });
  });
});
