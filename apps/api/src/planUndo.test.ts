import { randomUUID } from "node:crypto";
import * as OTPAuth from "otpauth";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { category, categoryGroup, householdSetting, monthPlan, payee, recurring, savingsGoal, transaction } from "@meridian/db";
import { PLAN_SEED_TODAY, seedPlanFixture, type PlanSeed } from "@meridian/db/testing";
import type { AuditEntryView } from "@meridian/shared";
import { createTestApp, TEST_DATABASE_URL, type TestApp } from "./test/helpers.js";

/**
 * Audit item b9-conformance-plan-investments-03, second round (Phase 2 plan audit decision A30):
 * `POST /api/audit/undo` puts back what one request changed in the plan, whole or not at all.
 * The seed: Dining rolls over its surplus from 2026-09 and has 200.00 typed in Sep and Oct; today is
 * in October 2026; Rent is a detected recurring item with two linked charges.
 */

const TODAY = PLAN_SEED_TODAY;
type Json = Record<string, unknown>;

describe.skipIf(!TEST_DATABASE_URL)("undoing a change from the plan's history (b9-03, second round)", () => {
  let t: TestApp;
  let S: PlanSeed;
  let C: PlanSeed["categories"];
  let clock: string;

  beforeEach(async () => {
    clock = TODAY;
    t = await createTestApp({ now: () => new Date(`${clock}T18:00:00Z`) });
    S = await seedPlanFixture(t.db.db);
    C = S.categories;
    await t.call({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "correct horse battery staple" } });
    const setup = await t.call({ method: "POST", url: "/api/auth/totp/setup" });
    const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(setup.json().secret), digits: 6, period: 30 }).generate();
    await t.call({ method: "POST", url: "/api/auth/totp/confirm", payload: { code } });
  });
  afterEach(async () => {
    await t?.cleanup();
  });

  const send = async (method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: Json): Promise<Json> => {
    const res = await t.call({ method, url: `/api${url}`, ...(payload ? { payload } : {}) });
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.json() as Json;
  };
  const history = async (params = ""): Promise<{ items: AuditEntryView[]; nextCursor: string | null }> => (await t.call({ method: "GET", url: `/api/audit?limit=200${params}` })).json();
  const latest = async (): Promise<string> => (await history()).items[0]!.batchId;
  const undo = async (batchId: string, extra: Json = {}) => {
    const res = await t.call({ method: "POST", url: "/api/audit/undo", payload: { batchId, ...extra } });
    return { status: res.statusCode, ...(res.json() as Json) } as { status: number; code?: string; error?: string; undone?: number; batchId?: string };
  };
  /** Everything the plan's history covers, as stored, without the bookkeeping timestamps and row ids. */
  const planState = async () => {
    const db = t.db.db;
    const strip = (rows: Json[], ...drop: string[]) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !["createdAt", "updatedAt", "statusChangedAt", ...drop].includes(k)).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])));
    const by = (a: Json, b: Json) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
    return {
      cells: strip(await db.select().from(monthPlan), "id").sort(by),
      categories: strip(await db.select().from(category)).sort(by),
      groups: strip(await db.select().from(categoryGroup)).sort(by),
      goals: strip(await db.select().from(savingsGoal)).sort(by),
      recurring: strip(await db.select().from(recurring), "missedFromDate", "consecutiveMissed").sort(by),
      settings: strip(await db.select().from(householdSetting)),
      links: (await db.select({ id: transaction.id, recurringId: transaction.recurringId }).from(transaction)).sort(by),
      payees: (await db.select({ id: payee.id, category: payee.defaultCategoryId }).from(payee)).sort(by),
    };
  };
  const newCategory = async (name: string, bucket = "spending") => (await send("POST", "/categories", { name, bucket }))["id"] as string;

  it("the first amount edit of a detected recurring item, which also locks its amount, is undone with the lock", async () => {
    // Unlocked, the amount follows the charges, so settle it from them first (Internet: one charge of 79.99).
    const id = S.recurring.internet;
    await send("PATCH", `/recurring/${id}`, { notes: "n" });
    const before = await planState();
    await send("PATCH", `/recurring/${id}`, { expectedCents: "-9000" });
    const edited = (await history()).items[0]!;
    expect([(edited.before as Json)["amountLocked"], (edited.after as Json)["amountLocked"]]).toEqual([false, true]);
    expect(await undo(edited.batchId)).toMatchObject({ status: 200, undone: 1 });
    expect(await planState()).toEqual(before);
  });

  it("a confirmed suggestion is a suggestion again, and a cancelled item is active again", async () => {
    await send("PATCH", `/recurring/${S.recurring.spotify}`, { categoryId: C.music });
    const suggested = await planState();
    await send("PATCH", `/recurring/${S.recurring.spotify}`, { status: "active" });
    const confirmed = await latest();
    await send("PATCH", `/recurring/${S.recurring.internet}`, { status: "cancelled" });
    expect(await undo(await latest())).toMatchObject({ status: 200 });
    const [internet] = await t.db.db.select().from(recurring).where(eq(recurring.id, S.recurring.internet));
    // Active again, its missed clock from today as after a resume, so no old month is reported as missed.
    expect(internet).toMatchObject({ status: "active", consecutiveMissed: 0, missedFromDate: TODAY });
    expect(await undo(confirmed)).toMatchObject({ status: 200 });
    expect((await planState()).recurring.find((r) => r["id"] === S.recurring.spotify)).toMatchObject({ status: "suggested", statusReason: null });
    expect((await planState()).recurring.length).toBe(suggested.recurring.length);
  });

  it("a deleted recurring item comes back with its charges; a suggestion made from them since goes", async () => {
    // The seed's charges carry no payee; a real charge has its item's.
    const [item] = await t.db.db.select().from(recurring).where(eq(recurring.id, S.recurring.rent));
    await t.db.db.update(transaction).set({ payeeId: item!.payeeId }).where(eq(transaction.recurringId, S.recurring.rent));
    const before = await planState();
    await send("DELETE", `/recurring/${S.recurring.rent}`);
    const batch = await latest();
    const [rent] = before.recurring.filter((r) => r["id"] === S.recurring.rent);
    const [again] = await t.db.db.insert(recurring).values({ payeeId: rent!["payeeId"] as string, name: "Rent", cadence: "monthly", anchorDay: 1, expectedCents: -180000n, source: "detected", status: "suggested" }).returning();
    const charges = before.links.filter((l) => l.recurringId === S.recurring.rent).map((l) => l.id);
    expect(charges).toHaveLength(2);
    await t.db.db.update(transaction).set({ recurringId: again!.id }).where(eq(transaction.id, charges[0]!));
    expect(await undo(batch)).toMatchObject({ status: 200, undone: 1 });
    const after = await planState();
    expect(after.links).toEqual(before.links);
    expect(after.recurring.map((r) => r["id"]).sort()).toEqual(before.recurring.map((r) => r["id"]).sort());
    expect(after.recurring.find((r) => r["id"] === S.recurring.rent)).toMatchObject({ status: "active", chargeCount: 2, expectedCents: "-180000", lastChargeDate: "2026-10-01" });
  });

  it("moves and reorders go back to the places they came from", async () => {
    const before = await planState();
    await send("PATCH", `/categories/${C.fuel}`, { groupId: null });
    const moved = await latest();
    await send("POST", "/categories/reorder", { groupId: S.groups.everyday, ids: [C.dining, C.groceries] });
    const reordered = await latest();
    await send("PATCH", `/categories/${C.shopping}`, { bucket: "bills" });
    const bucket = await latest();
    for (const b of [bucket, reordered, moved]) expect(await undo(b)).toMatchObject({ status: 200 });
    expect(await planState()).toEqual(before);
  });

  it("a created category, group and goal are removed, a deleted one returns whole: its cells, its categories, the payees and the setting that pointed at it", async () => {
    const before = await planState();
    const goal = await send("POST", "/goals", { name: "Trip", newCategory: { name: "Trip fund" }, targetCents: "100000" });
    expect(await undo(await latest())).toMatchObject({ status: 200, undone: 2 });
    expect(await planState()).toEqual(before);
    expect(goal["name"]).toBe("Trip");

    // A category with two planned months, a payee's default and the investment income setting.
    const id = await newCategory("Side income", "income");
    await send("PUT", "/plan/cells", { edits: ["2026-10", "2026-11"].map((month) => ({ month, categoryId: id, plannedCents: "5000" })), today: TODAY });
    await t.db.db.update(payee).set({ defaultCategoryId: id }).where(eq(payee.name, "Gym"));
    await send("PATCH", "/settings", { investmentIncomeCategoryId: id });
    const whole = await planState();
    await send("DELETE", `/categories/${id}`);
    const deleted = await latest();
    expect((await history(`&batchId=${deleted}`)).items.map((e) => [e.entity, e.action]).sort()).toEqual([["category", "delete"], ["household_setting", "update"], ["month_plan", "delete"], ["month_plan", "delete"]]);
    const undone = await undo(deleted);
    expect(undone).toMatchObject({ status: 200, undone: 4 });
    expect(await planState()).toEqual(whole);
    // The undo is itself in the history: undoing it deletes the category again.
    expect(await undo(undone.batchId!)).toMatchObject({ status: 200, undone: 4 });
    expect((await planState()).categories.some((c) => c["id"] === id)).toBe(false);

    const grouped = await planState();
    // The group and its four categories (the hidden one included).
    await send("DELETE", `/category-groups/${S.groups.everyday}`);
    expect(await undo(await latest())).toMatchObject({ status: 200, undone: 5 });
    expect(await planState()).toEqual(grouped);
  });

  it("a rollover change is undone with the pins it wrote; a month closed under it since keeps its mode", async () => {
    // Dining: surplus from 2026-09. Off in October pins September to "surplus".
    const before = await planState();
    await send("PATCH", `/categories/${C.dining}`, { rolloverMode: "none" });
    const off = await latest();
    const pin = async (month: string) => (await t.db.db.select().from(monthPlan).where(and(eq(monthPlan.categoryId, C.dining), eq(monthPlan.month, month))))[0]?.rolloverMode ?? null;
    expect(await pin("2026-09")).toBe("surplus");
    expect(await undo(off)).toMatchObject({ status: 200, undone: 2 });
    expect(await planState()).toEqual(before);

    // On "all" in October, undone in November: October ran under "all" and stays so.
    await send("PATCH", `/categories/${C.dining}`, { rolloverMode: "all" });
    const all = await latest();
    clock = "2026-11-10";
    expect(await undo(all)).toMatchObject({ status: 200 });
    expect([await pin("2026-09"), await pin("2026-10")]).toEqual([null, "all"]);
    expect((await planState()).categories.find((c) => c["id"] === C.dining)).toMatchObject({ rolloverMode: "surplus", rolloverFromMonth: "2026-09" });
  });

  it("a cell comes back with its rollover pin, and a value frozen by the month's close as frozen", async () => {
    await t.db.db.insert(monthPlan).values({ categoryId: C.netflix, month: "2026-09", plannedCents: 1549n, plannedSource: "recurring", rolloverMode: "surplus" });
    const before = await planState();
    await send("PUT", "/plan/cells", { edits: [{ month: "2026-09", categoryId: C.netflix, plannedCents: "1700", rolloverMode: null }], today: TODAY });
    expect(await undo(await latest())).toMatchObject({ status: 200, undone: 1 });
    expect(await planState()).toEqual(before);
  });

  it("a value that changed again since is only put back when asked to; a change of something else is no reason to ask", async () => {
    await send("PUT", "/plan/cells", { edits: ["2026-11", "2026-12"].map((month) => ({ month, categoryId: C.fuel, plannedCents: "1000" })), today: TODAY });
    const fill = await latest();
    await send("PATCH", `/categories/${C.fuel}`, { name: "Petrol" });
    await send("PUT", "/plan/cells", { edits: [{ month: "2026-12", categoryId: C.fuel, plannedCents: "2000" }], today: TODAY });
    const state = await planState();
    const refused = await undo(fill);
    expect(refused).toMatchObject({ status: 409, code: "changed_since" });
    expect(refused.error).toMatch(/^1 of the 2 values/);
    expect(await planState()).toEqual(state);
    // One cell of the batch, from that cell's own history: November has not changed since.
    expect(await undo(fill, { entityId: `2026-11:${C.fuel}` })).toMatchObject({ status: 200, undone: 1 });
    expect(await undo(fill, { force: true })).toMatchObject({ status: 200, undone: 1 });
    expect((await planState()).cells.some((c) => c["categoryId"] === C.fuel && String(c["month"]) > "2026-10")).toBe(false);
    expect(await undo(fill)).toMatchObject({ status: 409, code: "already_undone" });
  });

  it("whole or not at all: when one part cannot go back nothing does, and the answer says which rule stands in the way", async () => {
    await send("POST", "/goals", { name: "Trip", newCategory: { name: "Trip fund" }, targetCents: "100000" });
    const batch = await latest();
    const [trip] = await t.db.db.select().from(category).where(eq(category.name, "Trip fund"));
    const [charge] = await t.db.db.select({ id: transaction.id }).from(transaction).limit(1);
    await t.db.db.update(transaction).set({ categoryId: trip!.id }).where(eq(transaction.id, charge!.id));
    const state = await planState();
    const refused = await undo(batch);
    expect(refused).toMatchObject({ status: 409, code: "in_use" });
    expect(refused.error).toMatch(/1 transaction/);
    expect(await planState()).toEqual(state);

    // A name taken since: the rename cannot go back.
    await send("PATCH", `/categories/${C.fuel}`, { name: "Petrol" });
    const rename = await latest();
    await newCategory("Fuel");
    expect(await undo(rename)).toMatchObject({ status: 409, code: "conflict", error: 'Another category is named "Fuel" now' });
    // An edit of something deleted since names the deletion.
    const id = await newCategory("Brief");
    await send("PATCH", `/categories/${id}`, { name: "Briefly" });
    const edit = await latest();
    await send("DELETE", `/categories/${id}`);
    expect(await undo(edit)).toMatchObject({ status: 409, code: "gone" });
    expect(await undo(randomUUID())).toMatchObject({ status: 404, code: "not_found" });
  });

  // ---- Final check of the audit (docs/audit/phases-1-3/b9-…, "Final check") ----

  it("undoing one value of a cell leaves its other values as they are now", async () => {
    const cell = { month: "2026-11", categoryId: C.fuel };
    const row = async () => (await t.db.db.select().from(monthPlan).where(and(eq(monthPlan.categoryId, C.fuel), eq(monthPlan.month, "2026-11"))))[0];
    const put = (edit: Json) => send("PUT", "/plan/cells", { edits: [{ ...cell, ...edit }], today: TODAY });
    await put({ plannedCents: "10000" });
    await put({ note: "road trip" });
    const note = await latest();
    await put({ plannedCents: "20000" });
    // The note goes; the 200.00 planned after it stays, and nothing about the note changed since, so nothing is asked.
    expect(await undo(note)).toMatchObject({ status: 200, undone: 1 });
    expect(await row()).toMatchObject({ plannedCents: 20000n, plannedSource: "manual", note: null });
    // The amount and where it came from are one value: 200.00 typed over by an average of 300.00 is a change since.
    await put({ plannedCents: "20000", source: "average" });
    const source = await latest();
    await put({ plannedCents: "30000", source: "average" });
    expect(await undo(source)).toMatchObject({ status: 409, code: "changed_since" });
    // A cell that was emptied and filled again since: the emptying is not "already undone".
    await put({ plannedCents: null });
    const emptied = await latest();
    await put({ plannedCents: "5000" });
    expect(await undo(emptied)).toMatchObject({ status: 409, code: "changed_since" });
    expect(await undo(emptied, { force: true })).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ plannedCents: 30000n, plannedSource: "average" });
  });

  it("a frozen value comes back with the charges its freeze counted, so a late one is still added", async () => {
    // Netflix, September: frozen at 15.49 with its one charge counted.
    const [charge] = await t.db.db.select({ id: transaction.id }).from(transaction).where(eq(transaction.recurringId, S.recurring.netflix)).limit(1);
    await t.db.db.insert(monthPlan).values({ categoryId: C.netflix, month: "2026-09", plannedCents: 1549n, plannedSource: "recurring", frozenChargeIds: [charge!.id] });
    const before = await planState();
    await send("PUT", "/plan/cells", { edits: [{ month: "2026-09", categoryId: C.netflix, plannedCents: "1700" }], today: TODAY });
    expect(await undo(await latest())).toMatchObject({ status: 200, undone: 1 });
    expect(await planState()).toEqual(before);
  });

  it("undoing the undo of a deleted group asks nothing: its categories are part of the same change", async () => {
    await send("DELETE", `/category-groups/${S.groups.everyday}`);
    const after = await planState();
    const first = await undo(await latest());
    expect(first).toMatchObject({ status: 200, undone: 5 });
    expect(await undo(first.batchId!)).toMatchObject({ status: 200, undone: 5 });
    expect(await planState()).toEqual(after);
    // A category put into a created group later is a reason to ask.
    const group = await send("POST", "/category-groups", { name: "Fun", bucket: "spending" });
    const created = await latest();
    await send("PATCH", `/categories/${C.fuel}`, { groupId: group["id"] });
    expect(await undo(created)).toMatchObject({ status: 409, code: "changed_since" });
  });

  it("the default category a confirm gave the payee goes with the undo, unless someone set another since", async () => {
    await send("PATCH", `/recurring/${S.recurring.spotify}`, { categoryId: C.music });
    const [item] = await t.db.db.select().from(recurring).where(eq(recurring.id, S.recurring.spotify));
    const mine = async () => (await planState()).payees.find((p) => p.id === item!.payeeId)!.category;
    await t.db.db.update(payee).set({ defaultCategoryId: null }).where(eq(payee.id, item!.payeeId));
    await send("PATCH", `/recurring/${S.recurring.spotify}`, { status: "active" });
    expect(await mine()).toBe(C.music);
    const first = await undo(await latest());
    expect([first.status, await mine()]).toEqual([200, null]);
    const again = await undo(first.batchId!);
    expect([again.status, await mine()]).toEqual([200, C.music]);
    await t.db.db.update(payee).set({ defaultCategoryId: C.shopping }).where(eq(payee.id, item!.payeeId));
    expect(await undo(again.batchId!)).toMatchObject({ status: 200 });
    expect(await mine()).toBe(C.shopping);
  });

  it("a plan start moved later stands in the way of neither a rename nor an undo", async () => {
    // Dining carries its surplus from 2026-09, and has a value typed there. The plan now starts in October.
    await send("PATCH", `/categories/${C.dining}`, { rolloverMode: "none" });
    const off = await latest();
    const id = await newCategory("Brief");
    await send("PUT", "/plan/cells", { edits: [{ month: "2026-09", categoryId: id, plannedCents: "700" }], today: TODAY });
    const whole = await planState();
    await send("PATCH", "/settings", { planStartMonth: "2026-10" });
    await send("DELETE", `/categories/${id}`);
    expect(await undo(await latest())).toMatchObject({ status: 200, undone: 2 });
    expect((await planState()).cells).toEqual(whole.cells);
    expect(await undo(off)).toMatchObject({ status: 200 });
    expect((await planState()).categories.find((c) => c["id"] === C.dining)).toMatchObject({ rolloverMode: "surplus", rolloverFromMonth: "2026-09" });
    // An ordinary edit that leaves the rollover alone is not refused either.
    await send("PATCH", `/categories/${C.dining}`, { name: "Eating out" });
    await send("PATCH", `/categories/${C.dining}`, { groupId: null });
    const refused = await t.call({ method: "PATCH", url: `/api/categories/${C.dining}`, payload: { rolloverFromMonth: "2026-08" } });
    expect([refused.statusCode, (refused.json() as Json)["code"]]).toEqual([400, "before_plan_start"]);
  });

  it("a page of the history never ends inside a change", async () => {
    await send("PUT", "/plan/cells", { edits: ["2026-11", "2026-12", "2027-01", "2027-02"].map((month) => ({ month, categoryId: C.fuel, plannedCents: "1000" })), today: TODAY });
    const fill = await latest();
    await send("PATCH", "/settings", { zeroBased: true });
    const page = async (cursor: string | null, whole = true) => (await t.call({ method: "GET", url: `/api/audit?entities=month_plan,household_setting&limit=2${whole ? "&wholeBatches=true" : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}` })).json() as { items: AuditEntryView[]; nextCursor: string | null };
    expect((await page(null, false)).items).toHaveLength(2);
    const first = await page(null);
    expect(first.items.map((e) => e.batchId === fill)).toEqual([false, true, true, true, true]);
    expect(first.nextCursor).toBeNull();
    await send("PUT", "/plan/cells", { edits: [{ month: "2026-11", categoryId: C.dining, plannedCents: "1" }], today: TODAY });
    await send("PATCH", "/settings", { zeroBased: false });
    const newest = await page(null);
    expect(newest.items).toHaveLength(2);
    expect((await page(newest.nextCursor)).items.map((e) => e.id)).toEqual(first.items.map((e) => e.id));
  });
});
