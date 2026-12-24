import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AccountView, ImportHistoryItem, OfxStatementView } from "@meridian/shared";
import { importHistoryLine, undoResultText } from "../../lib/ledgerCorrections.js";
import { ImportPage } from "../../pages/ImportPage.js";
import { IMPORT_HISTORY_KEY, undoTitle } from "./ImportHistory.js";
import { accountsFor, correctionText, initialOfxChoices, ofxCommitBody, ofxCommitIssue, ofxCommitLabel, ofxResultText, ofxStatementLabel, ofxStatementRequest, otherAccountQuestion, toBase64, willSetBalance } from "./ofxForm.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const TODAY = "2026-10-14";
const FILE = "T0ZY";

const statement = (over: Partial<OfxStatementView> = {}): OfxStatementView => ({
  index: 0,
  kind: "bank",
  maskedAccount: "…6789",
  accountType: "CHECKING",
  start: "2026-10-01",
  end: "2026-10-15",
  currency: "USD",
  refusal: null,
  rowCount: 4,
  warnings: [],
  errors: [],
  errorCount: 0,
  suggestedAccountId: null,
  accountId: null,
  bank: { rows: [], totalRows: 4, duplicateCount: 1, changedCount: 0, suspects: [], suspectCount: 1, corrections: [], balance: { date: "2026-10-14", amountCents: "120000", canRecord: true } },
  investment: null,
  ...over,
});
const investment = (over: Partial<NonNullable<OfxStatementView["investment"]>> = {}): OfxStatementView =>
  statement({
    kind: "investment",
    bank: null,
    investment: {
      trades: [],
      totalTrades: 14,
      duplicateCount: 2,
      changedCount: 0,
      userEditedCount: 0,
      skipped: [],
      asOf: "2026-10-13",
      positions: [],
      totalPositions: 3,
      totalValueCents: "710576",
      cash: { availableCents: "38076", positionsCents: "0", choiceNeeded: false, used: "available" },
      existingSource: null,
      willReplace: true,
      setBalanceDefault: true,
      incomplete: false,
      securities: [],
      ...over,
    },
  });
const accounts = [
  { id: A, name: "Checking", type: "checking", closed: false },
  { id: B, name: "Brokerage", type: "brokerage", closed: false },
  { id: "c", name: "Old card", type: "credit", closed: true },
] as AccountView[];

/** Phase 6, lane O step O4: what the OFX tab decides without the server (docs/design/phase-6/polish.md §2.8). */
describe("the OFX form", () => {
  it("sends the file's bytes, not its text", () => {
    // CAF\xC9 in windows-1252: 43 41 46 C9 is Q0FGyQ== in base64.
    expect(toBase64(new Uint8Array([0x43, 0x41, 0x46, 0xc9]))).toBe("Q0FGyQ==");
    const large = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(Buffer.from(toBase64(large), "base64").equals(Buffer.from(large))).toBe(true);
  });

  it("asks for one statement only when a choice differs from what the file's preview answered", () => {
    const s = statement({ accountId: A, suggestedAccountId: A });
    const c = initialOfxChoices(s);
    expect(ofxStatementRequest(s, c, TODAY)).toBeNull();
    expect(ofxStatementRequest(s, { ...c, importSuspects: true, setBalance: true }, TODAY)).toBeNull();
    expect(ofxStatementRequest(s, { ...c, accountId: B, flipSigns: true }, TODAY)).toEqual({ statementIndex: 0, accountId: B, flipSigns: true, choices: [], today: TODAY });
    // Back to no account: still compared with none, not with the suggestion.
    expect(ofxStatementRequest(s, { ...c, accountId: "" }, TODAY)).toEqual({ statementIndex: 0, flipSigns: false, choices: [], today: TODAY });
  });

  it("names the statement and offers accounts of its kind", () => {
    expect(ofxStatementLabel(statement())).toMatch(/^Bank account …6789 · .+ to .+ · 4 rows$/);
    expect(accountsFor(statement(), accounts).map((a) => a.id)).toEqual([A]);
    expect(accountsFor(investment(), accounts).map((a) => a.id)).toEqual([B]);
  });

  it("asks before a statement goes into another account than the last time", () => {
    expect(otherAccountQuestion(statement(), A, accounts)).toBeNull();
    expect(otherAccountQuestion(statement({ suggestedAccountId: A }), A, accounts)).toBeNull();
    expect(otherAccountQuestion(statement({ suggestedAccountId: B }), A, accounts)).toBe("The statement of account …6789 went into Brokerage the last time. Import it into Checking instead?");
  });

  it("a bank balance is recorded only when asked, a statement's positions set it by the server's default", () => {
    const c = initialOfxChoices(statement({ accountId: A }));
    expect(willSetBalance(statement(), c)).toBe(false);
    expect(willSetBalance(statement(), { setBalance: true })).toBe(true);
    const fed = statement();
    fed.bank!.balance!.canRecord = false;
    expect(willSetBalance(fed, { setBalance: true })).toBe(false);
    expect(willSetBalance(investment(), c)).toBe(true);
    expect(willSetBalance(investment(), { setBalance: false })).toBe(false);
  });

  it("says why a statement cannot be imported yet", () => {
    const c = { ...initialOfxChoices(statement()), accountId: A };
    expect(ofxCommitIssue(statement(), { ...c, accountId: "" })).toMatch(/Choose the account/);
    expect(ofxCommitIssue(statement(), c)).toBeNull();
    expect(ofxCommitIssue(statement({ refusal: { code: "currency", message: "EUR" } }), c)).toBe("EUR");
    const empty = statement();
    empty.bank!.totalRows = 0;
    expect(ofxCommitIssue(empty, c)).toMatch(/no transactions/);
    expect(ofxCommitIssue(empty, { ...c, setBalance: true })).toBeNull();

    expect(ofxCommitIssue(investment(), c)).toBeNull();
    expect(ofxCommitIssue(investment({ incomplete: true }), c)).toMatch(/confirm to import the rest/);
    expect(ofxCommitIssue(investment({ incomplete: true }), { ...c, acceptIncomplete: true })).toBeNull();
    const twice = investment({ cash: { availableCents: "75000", positionsCents: "50000", choiceNeeded: true, used: null } });
    expect(ofxCommitIssue(twice, c)).toMatch(/cash twice/);
    expect(ofxCommitIssue(twice, { ...c, importPositions: false })).toBeNull();
    expect(ofxCommitIssue(investment({ existingSource: "manual", willReplace: false }), c)).toMatch(/entered by hand/);
    expect(ofxCommitIssue(investment({ totalTrades: 0 }), { ...c, importPositions: false })).toMatch(/Nothing/);
  });

  it("commits what is on the page", () => {
    const c = { ...initialOfxChoices(statement()), accountId: A, setBalance: true, flipBalance: true };
    expect(ofxCommitBody(FILE, statement(), c, TODAY)).toEqual({ fileBase64: FILE, statementIndex: 0, accountId: A, today: TODAY, flipSigns: false, importSuspects: false, setBalance: true, flipBalance: true });
    expect(ofxCommitBody(FILE, investment(), { ...c, accountId: B, setBalance: null, cashChoice: "available" }, TODAY)).toEqual({ fileBase64: FILE, statementIndex: 0, accountId: B, today: TODAY, setBalance: true, importPositions: true, acceptIncomplete: false, choices: [], cashChoice: "available" });
    // 4 rows, 1 there, 1 probably there: 2 new, or 3 with the probable one.
    expect(ofxCommitLabel(statement(), c)).toBe("Import 2 new transactions");
    expect(ofxCommitLabel(statement(), { ...c, importSuspects: true })).toBe("Import 3 new transactions");
    const changes = statement();
    changes.bank!.changedCount = 1;
    expect(ofxCommitLabel(changes, c)).toBe("Import 2 new transactions and change 1");
    expect(ofxCommitLabel(investment(), c)).toBe("Import 12 new trades and 3 positions");
    expect(ofxCommitLabel(investment(), { ...c, importPositions: false })).toBe("Import 12 new trades");
  });

  it("the result and the bank's corrections in words", () => {
    const bank = { created: 3, updated: 0, duplicates: 2, skipped: 0, tombstoned: 0, transfersPaired: 1, errors: [], suspects: 1, corrections: 1, balanceWritten: true };
    expect(ofxResultText({ importLogId: A, kind: "bank", bank, trades: null, positions: null } as never)).toBe(
      "Imported 3 new, 2 already there, paired 1 transfer; 1 left out as probably already in the ledger; 1 correction for you to make by hand; the statement's balance recorded.",
    );
    const row = { date: "2026-10-01", amountCents: "-450", description: "COFFEE" };
    expect(correctionText({ action: "DELETE", ...row, ledger: row })).toMatch(/^The bank took back .+ · COFFEE · -\$4\.50$/);
    expect(correctionText({ action: "REPLACE", ...row, ledger: null })).toMatch(/^The bank replaced a transaction that is not in this account with .+ COFFEE/);
  });
});

describe("the history of every kind of import", () => {
  const item: ImportHistoryItem = { id: A, startedAt: "2026-10-14T10:00:00.000Z", status: "ok", accountId: B, accountName: "Brokerage", profileName: null, rowsRead: 14, created: 12, duplicates: 2, rowsHeld: 12, undoneAt: null, canUndo: true, kind: "ofx", positionsDate: "2026-10-13" };
  it("names the kind and the positions' day", () => {
    expect(importHistoryLine(item)).toMatch(/ · Brokerage · OFX \/ QFX · 14 rows: 12 added, 2 already there · positions of /);
    expect(importHistoryLine({ ...item, kind: "csv.positions", rowsRead: 3 })).toMatch(/ · positions · 3 rows · positions of /);
    expect(importHistoryLine({ ...item, kind: "csv", positionsDate: null })).toMatch(/ · Brokerage · 14 rows: 12 added, 2 already there$/);
    expect(undoTitle(item)).toBe("Deletes the 12 rows this import added that are still here and puts the day's positions back as they were");
    expect(undoTitle({ rowsHeld: 0, positionsDate: "2026-10-13" })).toBe("Puts the day's positions back as they were");
    expect(undoTitle({ rowsHeld: 0, positionsDate: null })).toMatch(/^Forgets/);
    expect(undoResultText({ removed: 1, rowsRestored: 2, forgotten: 0 })).toBe("Import undone: 1 row removed, 2 changed rows put back as they were. The file can be imported again.");
    expect(undoResultText({ removed: 16, forgotten: 0, positionsRestored: true, balanceRestored: true })).toBe("Import undone: 16 rows removed, the day's positions put back as they were. The file can be imported again.");
  });

  afterEach(() => vi.unstubAllGlobals());
  const page = (role: "owner" | "viewer", url: string) => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    qc.setQueryData(["auth", "status"], { authenticated: true, role });
    qc.setQueryData(["accounts"], accounts);
    qc.setQueryData(["connections"], []);
    qc.setQueryData(IMPORT_HISTORY_KEY, [item]);
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[url]}>
          <ImportPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  it("the tab is on the page; a viewer gets the history without the undo and no form", () => {
    const owner = page("owner", "/import?kind=ofx");
    expect(owner).toContain("Import an OFX or QFX file");
    expect(owner).toMatch(/aria-pressed="true">OFX \/ QFX</);
    expect(owner).toContain('accept=".ofx,.qfx');
    expect(owner).toMatch(/>Undo</);
    const viewer = page("viewer", "/import?kind=ofx");
    expect(viewer).toContain("Importing OFX and QFX files is for the owner role");
    expect(viewer).not.toContain('type="file"');
    expect(viewer).toContain("OFX / QFX · 14 rows");
    expect(viewer).not.toMatch(/>Undo</);
    // The other tabs keep the history too.
    expect(page("owner", "/import")).toContain("Recent imports");
  });
});
