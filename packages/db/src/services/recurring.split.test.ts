import { asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IsoDate } from "@meridian/shared";
import { account, alert, category, recurring, transaction } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { seedDefaultCategories } from "./categories.js";
import { resolvePayee } from "./payees.js";
import { runRecurringDetection, setRecurringStatus, updateRecurring } from "./recurring.js";

/**
 * Two monthly subscriptions of one payee in the database (docs/improvements.md, app lane): what a
 * run makes of a suggestion or a confirmed item that an earlier version read as twice monthly, and
 * which item a new charge goes to once both are confirmed. The engine's own cases are in
 * packages/shared/src/recurringDetect.split.test.ts.
 */

const noon = (d: IsoDate) => new Date(`${d}T12:00:00Z`);
const MONTHS = ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"];
const SEP_30 = "2026-09-30";

describe.skipIf(!TEST_DATABASE_URL)("two monthly subscriptions of one payee", () => {
  let t: TestDb;
  let card: string;
  let categoryId: string;
  let payeeId: string;
  beforeAll(async () => {
    t = await createTestDb();
    await seedDefaultCategories(t.db);
    card = (await t.db.insert(account).values({ name: "Card", type: "credit", taxTreatment: "none", balanceCents: 0n, balanceDate: SEP_30 }).returning())[0]!.id;
    categoryId = (await t.db.select().from(category).limit(1))[0]!.id;
    payeeId = (await resolvePayee(t.db, "Streamly")).id;
  });
  beforeEach(async () => {
    await t.db.delete(alert);
    await t.db.delete(transaction);
    await t.db.delete(recurring);
  });
  afterAll(async () => t?.cleanup());

  async function charge(date: IsoDate, amountCents: bigint): Promise<string> {
    return (await t.db.insert(transaction).values({ accountId: card, source: "manual", date, amountCents, payeeId, rawDescription: "Streamly" }).returning())[0]!.id;
  }
  async function monthly(day: string, cents: bigint): Promise<string[]> {
    const ids: string[] = [];
    for (const m of MONTHS) ids.push(await charge(`${m}-${day}`, cents));
    return ids;
  }
  const items = () => t.db.select().from(recurring).orderBy(asc(recurring.anchorDay), asc(recurring.id));
  const linksOf = async (id: string) => (await t.db.select().from(transaction).where(eq(transaction.recurringId, id)).orderBy(asc(transaction.date))).map((x) => x.id);
  const run = (today: IsoDate) => runRecurringDetection(t.db, { today, now: noon(today) });
  /** The one item earlier versions made of both: twice monthly on the 5th and 20th, holding every charge. */
  async function merged(links: string[], o: Partial<typeof recurring.$inferInsert> = {}): Promise<string> {
    const [row] = await t.db
      .insert(recurring)
      .values({ payeeId, name: "Streamly", cadence: "twice_monthly", anchorDay: 5, anchorDay2: 20, expectedCents: -1299n, toleranceCents: 200n, amountMode: "variable", source: "detected", status: "suggested", accountId: card, firstChargeDate: "2026-04-05", lastChargeDate: "2026-09-20", lastChargeCents: -1299n, chargeCount: 12, statusChangedAt: noon(SEP_30), detectedAt: noon("2026-09-29"), createdAt: noon("2026-09-29"), updatedAt: noon("2026-09-29"), ...o })
      .returning();
    await t.db.update(transaction).set({ recurringId: row!.id }).where(inArray(transaction.id, links));
    return row!.id;
  }

  it("a twice-monthly suggestion of an earlier version becomes the first of the two, and the second is added", async () => {
    const a = await monthly("05", -1099n);
    const b = await monthly("20", -1299n);
    const old = await merged([...a, ...b]);
    expect(await run(SEP_30)).toMatchObject({ suggestionsCreated: 1, suggestionsUpdated: 1, suggestionsDeleted: 0 });
    const [first, second] = await items();
    expect(first).toMatchObject({ id: old, cadence: "monthly", anchorDay: 5, anchorDay2: null, expectedCents: -1099n, chargeCount: 6, nextDueDate: "2026-10-05" });
    expect(second).toMatchObject({ status: "suggested", cadence: "monthly", anchorDay: 20, expectedCents: -1299n, chargeCount: 6, nextDueDate: "2026-10-20" });
    expect(await linksOf(first!.id)).toEqual(a);
    expect(await linksOf(second!.id)).toEqual(b);
    // A second run changes nothing.
    expect(await run(SEP_30)).toMatchObject({ suggestionsCreated: 0, suggestionsUpdated: 2, suggestionsDeleted: 0 });
  });

  it.each(["active", "paused", "dismissed", "cancelled"] as const)("a twice-monthly item the owner left %s stays as it is, and nothing is suggested beside it", async (status) => {
    const links = [...(await monthly("05", -1099n)), ...(await monthly("20", -1299n))];
    const id = await merged(links, { status, categoryId, missedFromDate: "2026-09-20", nextDueDate: "2026-10-05" });
    await run(SEP_30);
    await run("2026-10-02");
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, status, cadence: "twice_monthly", anchorDay: 5, anchorDay2: 20, chargeCount: 12 });
    expect((await linksOf(id)).sort()).toEqual([...links].sort());
    expect(await t.db.$count(alert)).toBe(0);
    if (status !== "active") return;
    // It goes on taking both charges.
    const next = [await charge("2026-10-05", -1099n), await charge("2026-10-20", -1299n)];
    await run("2026-10-21");
    expect(await linksOf(id)).toEqual(expect.arrayContaining(next));
    expect(await items()).toHaveLength(1);
  });

  it("a suggestion whose schedule the owner set to twice monthly keeps it, with all its charges", async () => {
    const links = [...(await monthly("05", -1099n)), ...(await monthly("20", -1299n))];
    const id = await merged(links, { scheduleLocked: true });
    await run(SEP_30);
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, status: "suggested", cadence: "twice_monthly" });
    expect(await linksOf(id)).toHaveLength(12);
  });

  /** Both subscriptions confirmed on September 30. */
  async function confirmed(dayB: string, centsB: bigint): Promise<[string, string]> {
    await monthly("05", -1099n);
    await monthly(dayB, centsB);
    await run(SEP_30);
    const rows = await items();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      await updateRecurring(t.db, r.id, { categoryId }, SEP_30, noon(SEP_30));
      await setRecurringStatus(t.db, r.id, "active", { today: SEP_30, now: noon(SEP_30) });
    }
    return [rows[0]!.id, rows[1]!.id];
  }

  it("prices within a dollar: the charge of the 21st goes to the item of the 21st, although it is nearer the other's next date", async () => {
    // October 21 is 15 days before November 5 and 16 after October 5, and 11.49 is within 1.00 of 10.99:
    // the item of the 5th could take it for November's.
    const [fifth, twentyFirst] = await confirmed("21", -1149n);
    await charge("2026-10-05", -1099n);
    await run("2026-10-06");
    const late = await charge("2026-10-21", -1149n);
    await run("2026-10-22");
    expect(await linksOf(twentyFirst)).toContain(late);
    expect(await linksOf(fifth)).not.toContain(late);
    const [a, b] = await items();
    expect([a!.nextDueDate, b!.nextDueDate]).toEqual(["2026-11-05", "2026-11-21"]);
    expect(await t.db.$count(alert, eq(alert.kind, "price_increase"))).toBe(0);
  });

  it("days close together: whichever charge posts first goes to its own item, by its price", async () => {
    const [fifth, eighth] = await confirmed("08", -1249n);
    // The second one posts early, on the 6th, before the first one's.
    const early = await charge("2026-10-06", -1249n);
    await run("2026-10-06");
    expect(await linksOf(eighth)).toContain(early);
    const own = await charge("2026-10-07", -1099n);
    await run("2026-10-08");
    expect(await linksOf(fifth)).toContain(own);
    expect(await t.db.$count(alert, eq(alert.kind, "price_increase"))).toBe(0);
  });

  it("a late charge is not left to the other item when that one has its own charge of the month", async () => {
    // Same price class (11.49 and 10.99 are within 1.00), days 5 and 8. October 7 is nearer the 8th, whose charge is there on the 8th.
    const [fifth, eighth] = await confirmed("08", -1149n);
    const late = await charge("2026-10-07", -1099n);
    const own = await charge("2026-10-08", -1149n);
    await run("2026-10-09");
    expect(await linksOf(fifth)).toContain(late);
    expect(await linksOf(eighth)).toContain(own);
  });
});
