import { readFileSync } from "node:fs";
import { asc, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, balanceSnapshot, connection, holdingSnapshot, importLog, investmentTxn, job, lot, transaction } from "@meridian/db";
import { INV_SEED_TODAY } from "@meridian/db/testing";
import type { AccountView, CsvPreviewResponse, ImportHistoryItem, OfxCommitBody, OfxImportResult, OfxPreviewResponse, UndoImportResponse } from "@meridian/shared";
import { TEST_DATABASE_URL } from "./test/helpers.js";
import { freshInvestmentApp, viewerCookies, type InvestmentApp } from "./test/investments.js";

const TODAY = INV_SEED_TODAY;
const fixture = (name: string): Buffer => readFileSync(new URL(`../../../packages/shared/src/__fixtures__/ofx/${name}`, import.meta.url));
const b64 = (name: string): string => fixture(name).toString("base64");
const text = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/** Phase 6, lane O step O4: the OFX and QFX routes and the undo of every kind of file (docs/design/phase-6/polish.md §2.8). */
describe.skipIf(!TEST_DATABASE_URL)("OFX import routes", () => {
  let A: InvestmentApp;
  let checking: string;
  let brokerage: string;
  const newAccount = async (name: string, type: AccountView["type"]): Promise<string> => {
    const res = await A.t.call({ method: "POST", url: "/api/accounts", payload: { name, type } });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as AccountView).id;
  };
  beforeAll(async () => {
    A = await freshInvestmentApp();
    checking = await newAccount("OFX checking", "checking");
    brokerage = await newAccount("OFX brokerage", "brokerage");
  });
  afterAll(async () => {
    await A?.t.cleanup();
  });

  const preview = (payload: Record<string, unknown>) => A.t.call({ method: "POST", url: "/api/import/ofx/preview", payload: { today: TODAY, ...payload } });
  const commit = (payload: OfxCommitBody) => A.t.call({ method: "POST", url: "/api/import/ofx/commit", payload: { today: TODAY, ...payload } });
  const undo = (id: string, payload: Record<string, unknown> = {}) => A.t.call({ method: "POST", url: `/api/import/${id}/undo`, payload });
  const history = async () => (await A.t.call({ method: "GET", url: "/api/import/history" })).json() as ImportHistoryItem[];
  const logs = async () => (await A.t.db.db.select({ id: importLog.id }).from(importLog)).length;
  const errorOf = (res: { statusCode: number; json: () => unknown }) => [res.statusCode, (res.json() as { code: string }).code];

  it("a bank file: preview writes nothing, the commit imports it, the account is suggested the next time, undo takes it out", async () => {
    const before = await logs();
    const first = await preview({ fileBase64: b64("bank-sgml.ofx") });
    expect(first.statusCode, first.body).toBe(200);
    const file = first.json() as OfxPreviewResponse;
    expect(file.institution).toBe("Example Bank");
    expect(file.statements).toHaveLength(1);
    expect(file.statements[0]).toMatchObject({ index: 0, kind: "bank", maskedAccount: "…6789", start: "2026-10-01", end: "2026-10-15", suggestedAccountId: null, accountId: null, errorCount: 0, investment: null });
    expect(file.statements[0]!.bank).toMatchObject({ totalRows: 4, duplicateCount: 0, suspectCount: 0 });
    // The account number is not in the answer.
    expect(first.body).not.toContain("000123456789");
    expect(await logs()).toBe(before);

    // The balance is dated 2026-10-15; the household's day is the 14th, so it is not offered.
    expect(file.statements[0]!.bank!.balance).toBeNull();
    const done = await commit({ fileBase64: b64("bank-sgml.ofx"), statementIndex: 0, accountId: checking });
    expect(done.statusCode, done.body).toBe(200);
    const result = done.json() as OfxImportResult;
    expect(result).toMatchObject({ kind: "bank", bank: { created: 4, duplicates: 0, suspects: 0, corrections: 0, balanceWritten: null }, trades: null, positions: null });
    const rows = await A.t.db.db.select().from(transaction).where(eq(transaction.accountId, checking)).orderBy(asc(transaction.date));
    expect(rows.map((r) => [r.externalId, r.source, r.amountCents, r.importLogId])).toEqual([["ofx:F1", "csv", -4532n, result.importLogId], ["ofx:F2", "csv", -27757n, result.importLogId], ["ofx:F3", "csv", 150000n, result.importLogId], ["ofx:F4", "csv", -1250n, result.importLogId]]);
    const [log] = await A.t.db.db.select().from(importLog).where(eq(importLog.id, result.importLogId));
    expect(log).toMatchObject({ kind: "ofx", status: "ok", rawPayload: { fileBase64: b64("bank-sgml.ofx"), statementIndex: 0, accountId: checking } });
    expect((await A.t.db.db.select().from(job).where(eq(job.type, "recurring.detect")).orderBy(desc(job.createdAt))).length).toBeGreaterThan(0);

    // The same account in a file written another way is recognised, and nothing in it is new.
    const again = (await preview({ fileBase64: b64("bank-one-line.qfx") })).json() as OfxPreviewResponse;
    expect(again.statements[0]).toMatchObject({ suggestedAccountId: checking, accountId: checking, bank: { duplicateCount: 4 } });
    expect((await history())[0]).toMatchObject({ id: result.importLogId, kind: "ofx", accountId: checking, accountName: "OFX checking", rowsRead: 4, created: 4, rowsHeld: 4, positionsDate: null, canUndo: true });

    const undone = await undo(result.importLogId);
    expect(undone.json() as UndoImportResponse).toEqual({ removed: 4, rowsRestored: 0, forgotten: 0, positionsRestored: false, balanceRestored: false });
    expect(await A.t.db.db.select().from(transaction).where(eq(transaction.accountId, checking))).toEqual([]);
    expect((await history())[0]).toMatchObject({ rowsHeld: 0, canUndo: false });
    expect(errorOf(await undo(result.importLogId))).toEqual([409, "already_undone"]);
    // The older route undoes any kind too; an unknown id is a 404.
    expect((await A.t.call({ method: "POST", url: "/api/import/csv/00000000-0000-4000-8000-00000000dead/undo" })).statusCode).toBe(404);
  });

  it("flip signs, suspects and corrections", async () => {
    const id = await newAccount("OFX second", "checking");
    const page = (rows: string) => text(`OFXHEADER:100\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>7<ACCTID>5550001111</BANKACCTFROM><BANKTRANLIST><DTSTART>20260915<DTEND>20261014${rows}</BANKTRANLIST><LEDGERBAL><BALAMT>10.00<DTASOF>20261014</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`);
    const row = (fit: string, more = "") => `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261001<TRNAMT>-4.50<FITID>${fit}${more}<NAME>COFFEE</STMTTRN>`;
    expect((await commit({ fileBase64: page(row("F1")), statementIndex: 0, accountId: id, setBalance: true })).json()).toMatchObject({ bank: { created: 1, balanceWritten: true } });
    expect((await A.t.db.db.select().from(account).where(eq(account.id, id)))[0]).toMatchObject({ balanceCents: 1000n, balanceDate: "2026-10-14" });

    const later = page(row("F9") + row("N1", "<CORRECTFITID>F1<CORRECTACTION>DELETE"));
    const seen = (await preview({ fileBase64: later, statementIndex: 0, accountId: id, flipSigns: false })).json() as OfxPreviewResponse;
    expect(seen.statements[0]!.bank).toMatchObject({
      totalRows: 1,
      duplicateCount: 0,
      suspectCount: 1,
      rows: [{ externalId: "ofx:F9", duplicate: false, suspect: true }],
      suspects: [{ description: "COFFEE", amountCents: "-450", ledger: { amountCents: "-450", date: "2026-10-01" } }],
      corrections: [{ action: "DELETE", ledger: { description: "COFFEE" } }],
      balance: { date: "2026-10-14", amountCents: "1000", canRecord: true },
    });
    expect(((await preview({ fileBase64: later, statementIndex: 0, accountId: id, flipSigns: true })).json() as OfxPreviewResponse).statements[0]!.bank!.rows[0]!.amountCents).toBe("450");
    expect((await commit({ fileBase64: later, statementIndex: 0, accountId: id })).json()).toMatchObject({ bank: { created: 0, suspects: 1, corrections: 1 } });
    expect((await commit({ fileBase64: later, statementIndex: 0, accountId: id, importSuspects: true })).json()).toMatchObject({ bank: { created: 0, duplicates: 1 } }); // recorded already
  });

  it("the undo's preview says what goes and what stays, and changes nothing", async () => {
    const id = await newAccount("OFX looked at", "checking");
    const done = (await commit({ fileBase64: b64("bank-sgml.ofx"), statementIndex: 0, accountId: id })).json() as OfxImportResult;
    const look = () => A.t.call({ method: "POST", url: `/api/import/${done.importLogId}/undo/preview` });
    const rows = () => A.t.db.db.select().from(transaction).where(eq(transaction.accountId, id)).orderBy(asc(transaction.id));
    const [first] = await rows();
    await A.t.db.db.update(transaction).set({ notes: "kept the receipt" }).where(eq(transaction.id, first!.id));
    const before = await rows();
    const res = await look();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ removed: 4, ledgerRemoved: 4, tradesRemoved: 0, workedOn: 1, editedTrades: 0, rowsRestored: 0, positionsRestored: false, day: null, laterImports: 0, old: false, created: { kept: [] } });
    expect(await rows()).toEqual(before);
    expect((await history()).find((h) => h.id === done.importLogId)).toMatchObject({ canUndo: true, rowsHeld: 4 });
    expect((await A.t.call({ method: "POST", url: `/api/import/${done.importLogId}/undo/preview`, cookies: await viewerCookies(A.t) })).statusCode).toBe(403);
    expect((await undo(done.importLogId)).statusCode).toBe(200);
    expect(errorOf(await look())).toEqual([409, "already_undone"]);
    expect((await A.t.call({ method: "POST", url: "/api/import/00000000-0000-4000-8000-00000000dead/undo/preview" })).statusCode).toBe(404);
  });

  it("a card's balance is stored as what is owed, whichever sign the file has", async () => {
    const id = await newAccount("OFX card", "credit");
    const file = text(fixture("card.qfx").toString("latin1").replace("<BALAMT>-345.67\r\n<DTASOF>20261015", "<BALAMT>345.67\r\n<DTASOF>20261014"));
    const res = await commit({ fileBase64: file, statementIndex: 0, accountId: id, setBalance: true, flipBalance: true });
    expect(res.json()).toMatchObject({ kind: "card", bank: { created: 3, balanceWritten: true } });
    expect((await A.t.db.db.select().from(account).where(eq(account.id, id)))[0]).toMatchObject({ balanceCents: -34567n });
  });

  it("an investment statement: trades and positions commit together and are undone together", async () => {
    const file = b64("investment.ofx");
    const seen = (await preview({ fileBase64: file, statementIndex: 0, accountId: brokerage })).json() as OfxPreviewResponse;
    const inv = seen.statements[0]!.investment!;
    expect(inv).toMatchObject({ totalTrades: 14, duplicateCount: 0, asOf: "2026-10-13", totalPositions: 3, totalValueCents: "710576", incomplete: false, setBalanceDefault: true, willReplace: true, existingSource: null });
    expect(inv.trades.find((x) => x.externalId === "ofx:T1")).toMatchObject({ type: "buy", quantity: "100", price: "50", amountCents: "-502500", feeCents: "2500", security: { ticker: "VTI" } });
    expect(seen.statements[0]!.errorCount).toBe(4);
    // The note is not in the database; every row that names it counts for one choice.
    const unknown = inv.securities.find((x) => x.security.name.startsWith("Example Corp"));
    expect(unknown).toMatchObject({ rows: 2, security: { isNew: true } });

    const choice = { rowIndex: unknown!.rowIndex, security: { kind: "create" as const, security: { ticker: null, name: "Example Corp 4.5% 2030", type: "bond" as const, assetClass: "bonds" as const, cusip: "921937835", isin: null } } };
    const res = await commit({ fileBase64: file, statementIndex: 0, accountId: brokerage, choices: [choice] });
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json() as OfxImportResult;
    expect(result).toMatchObject({ kind: "investment", bank: null, trades: { created: 14, alreadyThere: 0, ledgerCreated: 2, securitiesCreated: 1 }, positions: { asOf: "2026-10-13", positions: 3, totalValueCents: "710576", balanceWritten: true } });
    const trades = await A.t.db.db.select().from(investmentTxn).where(eq(investmentTxn.accountId, brokerage));
    expect(trades.find((x) => x.externalId === "ofx:T1")).toMatchObject({ amountCents: -502500n, source: "ofx" });
    const held = await A.t.db.db.select().from(holdingSnapshot).where(eq(holdingSnapshot.accountId, brokerage));
    expect(held.map((h) => [h.valueCents, h.source]).sort()).toEqual([[38076n, "csv"], [573000n, "csv"], [99500n, "csv"]]);
    // The note's trade and its position are one security.
    expect(held.find((h) => h.valueCents === 99500n)!.securityId).toBe(trades.find((x) => x.externalId === "ofx:T8")!.securityId);

    const again = (await preview({ fileBase64: file })).json() as OfxPreviewResponse;
    expect(again.statements[0]).toMatchObject({ accountId: brokerage, investment: { duplicateCount: 14, changedCount: 0, existingSource: "csv", securities: [] } });
    expect((await history())[0]).toMatchObject({ kind: "ofx", created: 14, positionsDate: "2026-10-13", canUndo: true });

    // A note on one of the rows: the undo asks first.
    const edit = await A.t.call({ method: "PATCH", url: `/api/investments/txns/${trades.find((x) => x.externalId === "ofx:T1")!.id}`, payload: { memo: "first buy" } });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(errorOf(await undo(result.importLogId))).toEqual([409, "edited_rows"]);
    const undone = await undo(result.importLogId, { force: true });
    expect(undone.json()).toEqual({ removed: 16, rowsRestored: 0, forgotten: 0, positionsRestored: true, balanceRestored: true });
    for (const table of [investmentTxn, holdingSnapshot, lot, balanceSnapshot, transaction] as const) expect(await A.t.db.db.select().from(table).where(eq(table.accountId, brokerage))).toEqual([]);
    expect((await A.t.db.db.select().from(account).where(eq(account.id, brokerage)))[0]).toMatchObject({ balanceCents: null, balanceDate: null });
  });

  it("a statement cut short is refused, in the preview and by the commit, and writes nothing (Phase 6 review, OFX-1 to OFX-3)", async () => {
    const whole = fixture("investment.ofx").toString("latin1");
    const before = await logs();
    for (const cut of [whole.slice(0, whole.indexOf("</INVPOS>")), whole.slice(0, whole.lastIndexOf("<SECLISTMSGSRSV1>")), whole.slice(0, whole.lastIndexOf("</SECLIST>"))]) {
      const seen = (await preview({ fileBase64: text(cut), statementIndex: 0, accountId: brokerage })).json() as OfxPreviewResponse;
      expect(seen.statements[0]).toMatchObject({ refusal: { code: "cut_short" }, investment: null });
      expect(errorOf(await commit({ fileBase64: text(cut), statementIndex: 0, accountId: brokerage }))).toEqual([400, "cut_short"]);
    }
    const bank = fixture("bank-sgml.ofx").toString("latin1");
    expect(errorOf(await commit({ fileBase64: text(bank.slice(0, bank.indexOf("-277.5700") + 4)), statementIndex: 0, accountId: checking }))).toEqual([400, "cut_short"]);
    expect(await logs()).toBe(before);
  });

  it("the same file without its list of securities changes nothing, and the preview says so (Phase 6 review, OFX-1)", async () => {
    const id = await newAccount("OFX listless", "brokerage");
    const whole = fixture("investment.ofx").toString("latin1");
    const listless = text(whole.replace(/<SECLISTMSGSRSV1>[\s\S]*<\/SECLISTMSGSRSV1>/, ""));
    expect((await commit({ fileBase64: b64("investment.ofx"), statementIndex: 0, accountId: id, importPositions: false })).statusCode).toBe(200);
    const seen = (await preview({ fileBase64: listless, statementIndex: 0, accountId: id })).json() as OfxPreviewResponse;
    const inv = seen.statements[0]!.investment!;
    expect([inv.changedCount, inv.duplicateCount]).toEqual([0, inv.totalTrades]);
    expect((await commit({ fileBase64: listless, statementIndex: 0, accountId: id, importPositions: false })).json()).toMatchObject({ trades: { created: 0, updated: 0, securitiesCreated: 0 } });
  });

  it("a bank id used again and a CSV after the statement: what the preview says is what the commit does (Phase 6 review, OFX-4 to OFX-6)", async () => {
    const id = await newAccount("OFX reuse", "checking");
    const page = (rows: string) => text(`OFXHEADER:100\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKTRANLIST><DTSTART>20260901<DTEND>20261014${rows}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`);
    const row = (fit: string, date: string, amount: string, name: string) => `<STMTTRN><DTPOSTED>${date}<TRNAMT>${amount}<FITID>${fit}<NAME>${name}</STMTTRN>`;
    await commit({ fileBase64: page(row("1", "20260901", "-4.50", "COFFEE") + row("2", "20261003", "-30.00", "GROCERY MART")), statementIndex: 0, accountId: id });
    const next = page(row("1", "20261001", "-77.00", "SHOES") + row("2", "20261003", "-31.00", "GROCERY MART"));
    const seen = (await preview({ fileBase64: next, statementIndex: 0, accountId: id })).json() as OfxPreviewResponse;
    expect(seen.statements[0]!.warnings.join(" ")).toContain("1 row has a bank id the ledger knows for a different purchase");
    expect(seen.statements[0]!.bank).toMatchObject({ duplicateCount: 1, changedCount: 1, rows: [{ duplicate: false, changed: false }, { externalId: "ofx:2", duplicate: true, changed: true }] });
    expect((await commit({ fileBase64: next, statementIndex: 0, accountId: id })).json()).toMatchObject({ bank: { created: 1, updated: 1 } });

    const csvText = "Date,Description,Amount\n2026-10-02,GROCERY MART,-31.00\n2026-10-05,BOOKS,-9.00";
    const csv = (await A.t.call({ method: "POST", url: "/api/import/csv/preview", payload: { csvText, accountId: id } })).json() as CsvPreviewResponse;
    expect(csv).toMatchObject({ duplicateCount: 0, suspectCount: 1, suspects: [{ date: "2026-10-02", ledger: { date: "2026-10-03", amountCents: "-3100" } }] });
    const send = (more: object) => A.t.call({ method: "POST", url: "/api/import/csv/commit", payload: { csvText, accountId: id, mapping: csv.mapping, ...more } });
    const done = (await send({})).json() as { importLogId: string };
    expect(done).toMatchObject({ created: 1, duplicates: 0, suspects: 1 });
    await undo(done.importLogId);
    expect((await send({ importSuspects: true })).json()).toMatchObject({ created: 2, suspects: 0 });
  });

  it("cash stated twice and positions that cannot be read need the household's word", async () => {
    const id = await newAccount("OFX sweep", "ira");
    const body = { fileBase64: b64("investment-sweep.ofx"), statementIndex: 0, accountId: id };
    const seen = (await preview(body)).json() as OfxPreviewResponse;
    expect(seen.statements[0]!.investment).toMatchObject({ incomplete: true, cash: { availableCents: "75000", positionsCents: "50000", choiceNeeded: true, used: null } });
    expect(errorOf(await commit(body))).toEqual([400, "incomplete"]);
    expect(errorOf(await commit({ ...body, acceptIncomplete: true }))).toEqual([400, "cash_choice_required"]);
    // Without the positions there is nothing in this file.
    expect(errorOf(await commit({ ...body, importPositions: false }))).toEqual([400, "no_rows"]);
    const res = await commit({ ...body, acceptIncomplete: true, cashChoice: "available" });
    expect(res.json()).toMatchObject({ trades: { created: 0 }, positions: { positions: 2, totalValueCents: "375000" } });
  });

  it("a CSV of trades and an OFX file of the same period: nothing twice, for a positions CSV an undo as well", async () => {
    const id = await newAccount("OFX and CSV", "brokerage");
    const csvText = ["Date,Action,Symbol,Quantity,Price,Fee,Amount,Id", "2026-09-03,YOU BOUGHT,VTI,100,50.00,25.00,-5025.00,T1", "2026-09-25,DIVIDEND RECEIVED,VTI,,,,12.34,T3"].join("\n");
    const guessed = (await A.t.call({ method: "POST", url: "/api/import/trades/preview", payload: { csvText, accountId: id } })).json() as { mapping: unknown };
    const csv = await A.t.call({ method: "POST", url: "/api/import/trades/commit", payload: { csvText, accountId: id, mapping: guessed.mapping, today: TODAY } });
    expect(csv.json()).toMatchObject({ created: 2 });
    const res = (await commit({ fileBase64: b64("investment.ofx"), statementIndex: 0, accountId: id, importPositions: false })).json() as OfxImportResult;
    expect(res).toMatchObject({ trades: { created: 12, alreadyThere: 2 }, positions: null });
    // And the CSV again shows both of its rows as known; one with ids of its own content finds the OFX rows.
    const noIds = csvText.split("\n").map((l) => l.slice(0, l.lastIndexOf(","))).join("\n");
    const g2 = (await A.t.call({ method: "POST", url: "/api/import/trades/preview", payload: { csvText: noIds, accountId: id } })).json() as { duplicateCount: number };
    expect(g2.duplicateCount).toBe(2);
    expect((await undo((csv.json() as { importLogId: string }).importLogId)).json()).toMatchObject({ removed: 2 });

    const positions = "Symbol,Description,Quantity,Last Price,Current Value\nVTI,Vanguard Total Stock,40,312.50,\"$12,500.00\"";
    const p = (await A.t.call({ method: "POST", url: "/api/import/positions/preview", payload: { csvText: positions, accountId: id, asOfDate: "2026-10-01" } })).json() as { mapping: unknown };
    const done = await A.t.call({ method: "POST", url: "/api/import/positions/commit", payload: { csvText: positions, accountId: id, asOfDate: "2026-10-01", mapping: p.mapping, today: TODAY } });
    expect(done.statusCode, done.body).toBe(200);
    expect((await undo((done.json() as { importLogId: string }).importLogId)).json()).toEqual({ removed: 0, rowsRestored: 0, forgotten: 0, positionsRestored: true, balanceRestored: true });
    expect(await A.t.db.db.select().from(holdingSnapshot).where(eq(holdingSnapshot.accountId, id))).toEqual([]);
  });

  it("refusals: the wrong kind of account, a request file, a file that is not one, a currency, a statement that is not there", async () => {
    const before = await logs();
    expect(errorOf(await commit({ fileBase64: b64("bank-sgml.ofx"), statementIndex: 0, accountId: brokerage }))).toEqual([400, "wrong_account_type"]);
    expect(errorOf(await commit({ fileBase64: b64("investment.ofx"), statementIndex: 0, accountId: checking }))).toEqual([400, "wrong_account_type"]);
    expect(errorOf(await preview({ fileBase64: b64("request.ofx") }))).toEqual([400, "ofx_request"]);
    expect(errorOf(await commit({ fileBase64: b64("request.ofx"), statementIndex: 0, accountId: checking }))).toEqual([400, "ofx_request"]);
    expect(errorOf(await preview({ fileBase64: b64("hostile-entity.ofx") }))).toEqual([400, "malformed"]);
    expect(errorOf(await preview({ fileBase64: text("Date,Amount") }))).toEqual([400, "not_ofx"]);
    expect((await preview({ fileBase64: "not base64!" })).statusCode).toBe(400);
    expect((await preview({ fileBase64: "A".repeat(6_666_672) })).statusCode).toBe(400);
    expect(errorOf(await commit({ fileBase64: b64("bank-sgml.ofx"), statementIndex: 3, accountId: checking }))).toEqual([400, "bad_statement"]);
    const eur = text(fixture("bank-sgml.ofx").toString("latin1").replace("<CURDEF>USD", "<CURDEF>EUR"));
    expect(((await preview({ fileBase64: eur })).json() as OfxPreviewResponse).statements[0]).toMatchObject({ refusal: { code: "currency" }, bank: null });
    expect(errorOf(await commit({ fileBase64: eur, statementIndex: 0, accountId: checking }))).toEqual([400, "currency"]);
    expect((await commit({ fileBase64: b64("bank-sgml.ofx"), statementIndex: 0, accountId: "00000000-0000-4000-8000-00000000dead" })).statusCode).toBe(404);
    // None of them stored the file.
    expect(await logs()).toBe(before);
  });

  it("a failed commit keeps the file with its error and writes nothing else", async () => {
    const [conn] = await A.t.db.db.insert(connection).values({ type: "simplefin", name: "Fed bank" }).returning({ id: connection.id });
    const id = (await A.t.db.db.insert(account).values({ name: "Fed checking", type: "checking", taxTreatment: "none", connectionId: conn!.id, externalId: "EXT-OFX" }).returning({ id: account.id }))[0]!.id;
    const file = text(fixture("bank-sgml.ofx").toString("latin1").replace("<DTASOF>20261015", "<DTASOF>20261014"));
    const rows = (await A.t.db.db.select().from(transaction).where(eq(transaction.accountId, id))).length;
    expect(errorOf(await commit({ fileBase64: file, statementIndex: 0, accountId: id, setBalance: true }))).toEqual([409, "feed_account"]);
    expect((await A.t.db.db.select().from(transaction).where(eq(transaction.accountId, id))).length).toBe(rows);
    const item = (await history())[0]!;
    expect(item).toMatchObject({ kind: "ofx", status: "error", canUndo: false });
  });

  it("a viewer may read the history and nothing else", async () => {
    const cookies = await viewerCookies(A.t);
    const id = (await history())[0]!.id;
    const as = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => A.t.call({ method, url, cookies, ...(payload ? { payload } : {}) });
    expect((await as("POST", "/api/import/ofx/preview", { fileBase64: b64("bank-sgml.ofx") })).statusCode).toBe(403);
    expect((await as("POST", "/api/import/ofx/commit", { fileBase64: b64("bank-sgml.ofx"), statementIndex: 0, accountId: checking })).statusCode).toBe(403);
    expect((await as("POST", `/api/import/${id}/undo`, {})).statusCode).toBe(403);
    expect((await as("GET", "/api/import/history")).statusCode).toBe(200);
  });
});
