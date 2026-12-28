import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { category, tag, transaction, transactionTag } from "@meridian/db";
import { PLAN_SEED_TODAY, seedPlanFixture, type PlanSeed } from "@meridian/db/testing";
import { parseCsv, type SpendingReport, type TransactionList } from "@meridian/shared";
import { createTestApp, signInOwner, TEST_DATABASE_URL, viewerCookies, type TestApp } from "./test/helpers.js";

/** /api/reports and the register filters behind it (docs/design/phase-6/polish.md §1.8, §1.9). */

const TODAY = PLAN_SEED_TODAY;
const OCT = `from=2026-10-01&to=2026-10-31&today=${TODAY}`;
const NAMES = ["spending", "income-spending", "cash-flow", "net-worth", "subscriptions"] as const;

describe.skipIf(!TEST_DATABASE_URL)("reports API", () => {
  let t: TestApp;
  let S: PlanSeed;
  beforeAll(async () => {
    t = await createTestApp({ now: () => new Date(`${TODAY}T18:00:00Z`) });
    S = await seedPlanFixture(t.db.db);
    await signInOwner(t);
  });
  afterAll(async () => {
    await t?.cleanup();
  });
  const get = (url: string) => t.call({ method: "GET", url });

  it("answers every report as JSON and as a CSV file, neither to be stored", async () => {
    for (const name of NAMES) {
      const json = await get(`/api/reports/${name}?${OCT}`);
      expect(json.statusCode, `${name}: ${json.body.slice(0, 200)}`).toBe(200);
      expect(json.headers["cache-control"]).toBe("no-store");
      expect(json.json().meta).toMatchObject({ today: TODAY, from: "2026-10-01", to: "2026-10-31", filtered: false });
      const csv = await get(`/api/reports/${name}.csv?${OCT}`);
      expect(csv.statusCode, `${name}.csv`).toBe(200);
      expect(csv.headers["content-type"]).toBe("text/csv; charset=utf-8");
      expect(csv.headers["content-disposition"]).toBe(`attachment; filename="meridian-${name}-2026-10-01-2026-10-31.csv"`);
      expect(csv.headers["cache-control"]).toBe("no-store");
      expect(csv.rawPayload.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
      expect(parseCsv(csv.body).length).toBeGreaterThan(1);
    }
  });

  it("gives the file the page's figures", async () => {
    const view = (await get(`/api/reports/spending?${OCT}`)).json() as SpendingReport;
    expect(view.total.amountCents).toBe("261649");
    const rows = parseCsv((await get(`/api/reports/spending.csv?${OCT}`)).body);
    expect(rows.find((r) => r[0] === "Total")![4]).toBe("2616.49");
    expect(rows.find((r) => r[0] === "Groceries")!.slice(4, 10)).toEqual(["545.00", "20.82", "3", "300.00", "245.00", "81.66"]);
  });

  it("neutralizes a category named like a formula", async () => {
    await t.db.db.update(category).set({ name: '=HYPERLINK("http://x")' }).where(eq(category.id, S.categories.oldHobby));
    const csv = (await get(`/api/reports/spending.csv?${OCT}`)).body;
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
  });

  it("lets a viewer read, and nobody without a session", async () => {
    const viewer = await viewerCookies(t);
    expect((await t.app.inject({ method: "GET", url: `/api/reports/spending.csv?${OCT}`, cookies: viewer })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: `/api/reports/spending.csv?${OCT}` })).statusCode).toBe(401);
  });

  it("refuses bad ranges and filters", async () => {
    const status = async (q: string, name = "spending") => {
      const res = await get(`/api/reports/${name}?${q}`);
      return `${res.statusCode} ${res.json().code}`;
    };
    const NOBODY = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    expect(await status("from=2026-10-31&to=2026-10-01")).toBe("400 validation");
    expect(await status("from=2015-10-01&to=2026-10-31")).toBe("400 range_too_long");
    expect(await status("to=2026-10-31")).toBe("400 validation");
    expect(await status("from=2026-02-30&to=2026-10-31")).toBe("400 validation");
    expect(await status(`${OCT}&accountIds=${NOBODY}`)).toBe("404 not_found");
    expect(await status(`${OCT}&tagIds=${NOBODY}`)).toBe("404 not_found");
    expect(await status(`${OCT}&accountIds=x`)).toBe("400 validation");
    expect(await status(`${OCT}&buckets=income`)).toBe("400 validation");
    expect(await status(`${OCT}&buckets=nope`)).toBe("400 validation");
    expect(await status(`${OCT}&categoryIds=${NOBODY}`, "subscriptions")).toBe("404 not_found");
  });

  it("filters the register by accounts, tags, payee and bucket, and lists the tags", async () => {
    const db = t.db.db;
    const [g] = await db.insert(tag).values({ name: "trip" }).returning({ id: tag.id });
    await db.insert(transactionTag).values({ transactionId: S.transactions.netflixOct, tagId: g!.id });
    await db.update(transaction).set({ payeeId: S.payees.netflix }).where(eq(transaction.id, S.transactions.netflixOct));
    const list = async (q: string) => ((await get(`/api/transactions?${q}`)).json() as TransactionList).items;
    expect((await get("/api/tags")).json()).toEqual([{ id: g!.id, name: "trip" }]);
    expect((await list(`tagIds=${g!.id}`)).map((x) => x.id)).toEqual([S.transactions.netflixOct]);
    expect((await list(`payeeId=${S.payees.netflix}`)).map((x) => x.id)).toEqual([S.transactions.netflixOct]);
    expect((await list("payeeId=none&limit=500")).some((x) => x.payeeId !== null)).toBe(false);
    // Visa: sushi, fuel, Amazon, the card payment. Savings: two transfers in, one out.
    expect(await list(`accountIds=${S.accounts.visa},${S.accounts.savings}&limit=500`)).toHaveLength(7);
    // October's bills: rent and Netflix.
    expect(await list("buckets=bills&planScope=true&from=2026-10-01&to=2026-10-31")).toHaveLength(2);
    expect(await list("goalTransfers=true&planScope=true&from=2026-10-01&to=2026-10-31")).toHaveLength(2);
    expect((await get("/api/transactions?payeeId=nope")).statusCode).toBe(400);
  });
});
