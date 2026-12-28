import { account } from "@meridian/db";
import type { CsvPreviewResponse } from "@meridian/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, signInOwner, TEST_DATABASE_URL, type TestApp } from "./test/helpers.js";

const suite = TEST_DATABASE_URL ? describe : describe.skip;

suite("bank CSV layouts through the API", () => {
  let t: TestApp;
  let card: string;
  beforeAll(async () => {
    t = await createTestApp();
    await signInOwner(t);
    const [row] = await t.db.db.insert(account).values({ name: "Card", type: "credit", taxTreatment: "none", onBudget: true }).returning({ id: account.id });
    card = row!.id;
  });
  afterAll(async () => t.cleanup());

  const preview = async (payload: Record<string, unknown>) => {
    const res = await t.call({ method: "POST", url: "/api/import/csv/preview", payload });
    expect(res.statusCode).toBe(200);
    return res.json() as CsvPreviewResponse;
  };
  const bofa = 'Description,,Summary Amt.\nTotal credits,,"5.00"\n\nDate,Description,Amount,Running Bal.\n06/01/2026,Beginning balance as of 06/01/2026,,"1.00"\n06/02/2026,SHOP,"-2.00","-1.00"\n';

  it("shows the table below the summary, the lines above it and why", async () => {
    const p = await preview({ csvText: bofa });
    expect(p.mapping?.skipRows).toBe(2);
    expect(p.headers).toEqual(["Date", "Description", "Amount", "Running Bal."]);
    expect(p.sampleRows[0]).toEqual(p.headers);
    expect(p.topRows[0]).toEqual(["Description", "", "Summary Amt."]);
    expect(p.guess).toMatchObject({ layout: "Bank of America", mapping: p.mapping });
    expect(p.rows.map((r) => [r.date, r.amountCents])).toEqual([["2026-06-02", "-200"]]);
    expect(p.errors).toEqual([]);
  });

  it("proposes the sign by the account's kind and keeps the owner's own choice", async () => {
    const csvText = "Date,Description,Amount\n06/02/2026,SHOP,8.00\n06/03/2026,CAFE,3.00\n";
    expect((await preview({ csvText })).rows.map((r) => r.amountCents)).toEqual(["800", "300"]);
    const p = await preview({ csvText, accountId: card });
    expect(p.rows.map((r) => r.amountCents)).toEqual(["-800", "-300"]);
    const own = { ...p.mapping!, amount: { mode: "single", column: "Amount", invert: false } };
    const kept = await preview({ csvText, accountId: card, mapping: own });
    expect(kept.rows.map((r) => r.amountCents)).toEqual(["800", "300"]);
    expect(kept.guess?.mapping.amount).toMatchObject({ invert: true });
  });
});
