import { account, claimNextJob, ingestTransactions, job, runHistoryImport, transaction } from "@meridian/db";
import type { HistoryPreviewResponse, HistoryRunView, PurchaseQuestionView, UndoPreviewResponse } from "@meridian/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, signInOwner, TEST_DATABASE_URL, viewerCookies, type TestApp } from "./test/helpers.js";

const suite = TEST_DATABASE_URL ? describe : describe.skip;

const csvText = [
  "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags",
  "2024-01-05,River Market,Groceries,Everyday,RIVER MKT 0231,,-60.00,trip",
  "2024-01-20,Acme Works,Paychecks,Everyday,ACME PAY,,900.00,",
  "2024-02-05,River Market,Groceries,Old card,RIVER MKT 0231,,-24.50,",
  "2024-02-31,Broken,Groceries,Old card,X,,-1.00,",
].join("\n");

suite("another app's history through the API", () => {
  let t: TestApp;
  let everyday: string;
  beforeAll(async () => {
    t = await createTestApp();
    await signInOwner(t);
    everyday = (await t.db.db.insert(account).values({ name: "Everyday", type: "checking", taxTreatment: "taxable" }).returning({ id: account.id }))[0]!.id;
  });
  afterAll(async () => t.cleanup());

  const preview = (payload: Record<string, unknown>) => t.call({ method: "POST", url: "/api/import/app/preview", payload });
  const state = async (id: string) => (await t.call({ method: "GET", url: `/api/import/app/${id}` })).json() as HistoryRunView;

  it("previews with the layout guessed, accounts and categories suggested, and totals per account and month", async () => {
    const res = await preview({ csvText });
    expect(res.statusCode).toBe(200);
    const p = res.json() as HistoryPreviewResponse;
    expect(p.mapping).toMatchObject({ app: "monarch" });
    expect(p.reasons.length).toBeGreaterThan(0);
    expect(p.counts).toMatchObject({ read: 3, fresh: 3, duplicates: 0 });
    expect(p.errors).toHaveLength(1);
    expect(p.accounts).toEqual([
      expect.objectContaining({ name: "Everyday", suggestion: { name: "Everyday", action: "existing", accountId: everyday }, rows: 2, fresh: 2, firstDate: "2024-01-05", lastDate: "2024-01-20", inCents: "90000", outCents: "6000" }),
      expect.objectContaining({ name: "Old card", guessedType: "credit", suggestion: expect.objectContaining({ action: "new", newName: "Old card", type: "credit" }), rows: 1, outCents: "2450" }),
    ]);
    expect(p.months).toEqual([
      { account: "Old card", month: "2024-02", rows: 1, inCents: "0", outCents: "2450" },
      { account: "Everyday", month: "2024-01", rows: 2, inCents: "90000", outCents: "6000" },
    ]);
    expect(p.plan).toMatchObject({ before: 3, within: 0 });
    // The owner's choices win.
    const skipped = (await preview({ csvText, mapping: p.mapping, accounts: [{ name: "Old card", action: "skip" }], options: { until: "2024-01-10" } })).json() as HistoryPreviewResponse;
    expect(skipped.counts).toMatchObject({ skipped: 1, later: 1, fresh: 1 });
    expect(skipped.reasons).toEqual(p.reasons);
  });

  it("answers a file it cannot read, and a mapping that names no column", async () => {
    const p = (await preview({ csvText: "a,b\n1,2\n" })).json() as HistoryPreviewResponse;
    expect(p).toMatchObject({ mapping: null, headers: ["a", "b"], accounts: [] });
    const { mapping } = (await preview({ csvText })).json() as HistoryPreviewResponse;
    const bad = await preview({ csvText, mapping: { ...mapping, payee: { column: "Nope" } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: "bad_mapping" });
  });

  it("queues the import, tells how far it is, lists it, and undoes it", async () => {
    const p = (await preview({ csvText })).json() as HistoryPreviewResponse;
    const res = await t.call({ method: "POST", url: "/api/import/app/commit", payload: { csvText, mapping: p.mapping, accounts: p.accounts.map((a) => a.suggestion), categories: p.categories.map((c) => c.suggestion), options: {} } });
    expect(res.statusCode).toBe(200);
    const { importLogId } = res.json() as HistoryRunView;
    expect(await state(importLogId)).toMatchObject({ status: "running", result: null });
    expect((await t.call({ method: "POST", url: `/api/import/${importLogId}/undo`, payload: {} })).statusCode).toBe(409);
    const next = await claimNextJob(t.db.db, "test", "quick");
    expect(next).toMatchObject({ type: "import.history", payload: { importLogId } });
    await runHistoryImport(t.db.db, importLogId, { today: "2026-10-15" });
    expect(await state(importLogId)).toMatchObject({ status: "ok", result: { created: 3, accountsCreated: 1 } });
    const history = (await t.call({ method: "GET", url: "/api/import/history" })).json() as Array<{ id: string }>;
    expect(history[0]).toMatchObject({ id: importLogId, kind: "csv.history", created: 3, rowsRead: 3, canUndo: true });
    // The choices are remembered.
    expect((await preview({ csvText })).json()).toMatchObject({ remembered: true, counts: { duplicates: 3, fresh: 0 } });
    const undo = (await t.call({ method: "POST", url: `/api/import/${importLogId}/undo/preview`, payload: {} })).json() as UndoPreviewResponse;
    expect(undo).toMatchObject({ ledgerRemoved: 3, created: { accounts: ["Old card"], tags: ["trip"] } });
    expect((await t.call({ method: "POST", url: `/api/import/${importLogId}/undo`, payload: {} })).statusCode).toBe(200);
    expect(await t.db.db.select().from(transaction)).toEqual([]);
    expect((await preview({ csvText })).json()).toMatchObject({ remembered: false });
  });

  it("the end of the history: a bank's file lists the row, a sync asks, a viewer only reads, and one answer settles it", async () => {
    // The history ends on 2024-01-20 with 900.00; the bank has 900.00 on the 21st under another text.
    const p = (await preview({ csvText })).json() as HistoryPreviewResponse;
    const { importLogId } = (await t.call({ method: "POST", url: "/api/import/app/commit", payload: { csvText, mapping: p.mapping, accounts: [{ name: "Everyday", action: "existing", accountId: everyday }, { name: "Old card", action: "skip" }], categories: p.categories.map((c) => c.suggestion), options: {} } })).json() as HistoryRunView;
    await runHistoryImport(t.db.db, importLogId, { today: "2024-03-01" });
    const text = "Date,Description,Amount\n2024-01-21,DEPOSIT 7781,900.00\n";
    const file = await t.call({ method: "POST", url: "/api/import/csv/preview", payload: { accountId: everyday, csvText: text } });
    expect(file.json()).toMatchObject({ suspectCount: 1, suspects: [{ amountCents: "90000", ledger: { date: "2024-01-20" } }] });

    await ingestTransactions(t.db.db, [{ externalId: "f1", date: "2024-01-21", amountCents: 90000n, description: "DEPOSIT 7781", pending: false }], { accountId: everyday, source: "simplefin", rules: [], windowStart: "2024-01-01" });
    const cookies = await viewerCookies(t);
    const url = "/api/transactions/same-purchase";
    const seen = await t.app.inject({ method: "GET", url, cookies });
    expect(seen.statusCode).toBe(200);
    const [q] = seen.json() as PurchaseQuestionView[];
    expect(q).toMatchObject({ accountId: everyday, history: { date: "2024-01-20", amountCents: "90000" }, bank: { date: "2024-01-21", description: "DEPOSIT 7781" }, part: false, withOtherHalf: false });
    const payload = { historyId: q!.history.id, bankId: q!.bank.id, same: true };
    expect((await t.app.inject({ method: "POST", url, cookies, payload })).statusCode).toBe(403);
    expect((await t.call({ method: "GET", url: "/api/dashboard" })).json()).toMatchObject({ review: { samePurchase: 1 } });
    expect((await t.call({ method: "POST", url, payload: { ...payload, bankId: "x" } })).statusCode).toBe(400);
    expect((await t.call({ method: "POST", url, payload })).json()).toEqual({ ok: true });
    expect((await t.call({ method: "GET", url })).json()).toEqual([]);
    const again = await t.call({ method: "POST", url, payload });
    expect(again.statusCode).toBe(404);
    expect(again.json()).toMatchObject({ code: "not_asked" });
    expect((await t.db.db.select().from(transaction).where(eq(transaction.amountCents, 90000n))).map((r) => r.externalId)).toEqual(["f1"]);
  });

  it("lets a viewer change nothing", async () => {
    const cookies = await viewerCookies(t);
    const res = await t.app.inject({ method: "POST", url: "/api/import/app/commit", cookies, payload: { csvText } });
    expect(res.statusCode).toBe(403);
  });

  it("an import whose job is gone reads as failed", async () => {
    const p = (await preview({ csvText })).json() as HistoryPreviewResponse;
    const { importLogId } = (await t.call({ method: "POST", url: "/api/import/app/commit", payload: { csvText, mapping: p.mapping, accounts: [], categories: [], options: {} } })).json() as HistoryRunView;
    await t.db.db.delete(job).where(eq(job.type, "import.history"));
    expect(await state(importLogId)).toMatchObject({ status: "error", message: expect.stringContaining("Nothing was added") });
    expect((await t.call({ method: "GET", url: `/api/import/app/${everyday}` })).statusCode).toBe(404);
  });
});
