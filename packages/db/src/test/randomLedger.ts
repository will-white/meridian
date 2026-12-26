import { randomUUID } from "node:crypto";
import { addDays, dayDiff, type IsoDate } from "@meridian/shared";
import type { Db } from "../index.js";
import { account, balanceSnapshot, category, categoryGroup, householdSetting, payee, savingsGoal, split, tag, transaction, transactionTag } from "../schema/index.js";

/**
 * A seeded random household ledger for the reports' properties: every kind of row that decides
 * whether money counts and where. On budget: checking, a card, savings (the linked account of two
 * goals, one after the other); off budget: a brokerage with buys and rows in the investment income
 * category. Rows: income and its reversals, purchases, refunds, splits (some with a line whose
 * category was deleted), uncategorized rows both ways, pending rows, transfers into and out of the
 * goals, card payments, rows without a payee, zero to three tags. The same seed gives the same
 * rows (ids apart).
 */

export interface RandomLedger {
  from: IsoDate;
  to: IsoDate;
  accountIds: string[];
  tagIds: string[];
  payeeIds: string[];
  goalIds: string[];
  /** Transactions written. */
  rows: number;
}

/** mulberry32: a small deterministic generator (tests only). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type NewTransaction = typeof transaction.$inferInsert & { id: string };

export async function seedRandomLedger(db: Db, o: { seed: number; from: IsoDate; to: IsoDate; rows: number }): Promise<RandomLedger> {
  const next = seededRandom(o.seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
  const chance = (p: number): boolean => next() < p;
  const id = () => randomUUID();

  const accounts = { checking: id(), card: id(), savings: id(), brokerage: id() };
  await db.insert(account).values([
    { id: accounts.checking, name: "R Checking", type: "checking", taxTreatment: "none", onBudget: true },
    { id: accounts.card, name: "R Card", type: "credit", taxTreatment: "none", onBudget: true },
    { id: accounts.savings, name: "R Savings", type: "savings", taxTreatment: "none", onBudget: true },
    { id: accounts.brokerage, name: "R Brokerage", type: "brokerage", taxTreatment: "taxable", onBudget: false },
  ]);

  const groupId = id();
  await db.insert(categoryGroup).values({ id: groupId, name: "R Everyday", bucket: "spending", position: 1 });
  const make = (name: string, bucket: "income" | "bills" | "savings" | "spending", extra: { groupId?: string | null; hidden?: boolean } = {}) => ({ id: id(), name: `R ${name}`, bucket, ...extra });
  const income = [make("Paycheck", "income"), make("Side work", "income")];
  const feed = make("Investment income", "income");
  const bills = ["Rent", "Power", "Phone"].map((n) => make(n, "bills"));
  const goals = ["Trip", "Car"].map((n) => make(n, "savings"));
  const spending = Array.from({ length: 16 }, (_, i) => make(`Spending ${String(i + 1).padStart(2, "0")}`, "spending", { groupId: i < 5 ? groupId : null, hidden: i === 15 }));
  await db.insert(category).values([...income, feed, ...bills, ...goals, ...spending]);
  await db.insert(householdSetting).values({ id: 1, planStartMonth: o.from.slice(0, 7), investmentIncomeCategoryId: feed.id }).onConflictDoUpdate({ target: householdSetting.id, set: { planStartMonth: o.from.slice(0, 7), investmentIncomeCategoryId: feed.id } });

  const span = dayDiff(o.from, o.to);
  const middle = addDays(o.from, Math.floor(span / 2)).slice(0, 7);
  const goalRows = goals.map((c, i) => ({
    id: id(),
    name: c.name,
    categoryId: c.id,
    targetCents: 1_000_000n,
    linkedAccountId: accounts.savings,
    monthlyContributionCents: 10_000n,
    startMonth: i === 0 ? o.from.slice(0, 7) : middle,
  }));
  for (const g of goalRows) await db.insert(savingsGoal).values(g);

  const payees = Array.from({ length: 12 }, (_, i) => ({ id: id(), name: `R Payee ${i + 1}` }));
  await db.insert(payee).values(payees);
  const tags = ["r-trip", "r-kids", "r-work"].map((name) => ({ id: id(), name }));
  await db.insert(tag).values(tags);

  const txns: NewTransaction[] = [];
  const splits: Array<typeof split.$inferInsert> = [];
  const links: Array<typeof transactionTag.$inferInsert> = [];
  const add = (t: Omit<NewTransaction, "id" | "source" | "rawDescription">): NewTransaction => {
    const row: NewTransaction = { id: id(), source: "manual", rawDescription: "R ROW", ...t };
    txns.push(row);
    for (const g of tags) if (chance(0.15)) links.push({ transactionId: row.id, tagId: g.id });
    return row;
  };
  const outflows = [...bills, ...goals, ...spending];

  while (txns.length < o.rows) {
    const date = addDays(o.from, int(0, span));
    const accountId = chance(0.5) ? accounts.checking : accounts.card;
    const payeeId = chance(0.1) ? null : pick(payees).id;
    const pending = chance(0.05);
    const cents = BigInt(int(1, 60_000));
    const kind = next();
    if (kind < 0.08) add({ accountId: accounts.checking, date, amountCents: chance(0.95) ? cents * 10n : -cents, payeeId, categoryId: pick(income).id, pending });
    else if (kind < 0.16) add({ accountId, date, amountCents: chance(0.8) ? -cents : cents, payeeId, categoryId: null, pending });
    else if (kind < 0.24) {
      // A transfer with savings: a goal's money, in or out; the legs carry their own tags.
      const inward = chance(0.75);
      const pair = id();
      add({ accountId: accounts.checking, date, amountCents: inward ? -cents : cents, isTransfer: true, transferPairId: pair });
      add({ accountId: accounts.savings, date, amountCents: inward ? cents : -cents, isTransfer: true, transferPairId: pair });
    } else if (kind < 0.27) {
      const pair = id();
      add({ accountId: accounts.checking, date, amountCents: -cents, isTransfer: true, transferPairId: pair });
      add({ accountId: accounts.card, date, amountCents: cents, isTransfer: true, transferPairId: pair });
    } else if (kind < 0.33) add({ accountId: accounts.brokerage, date, amountCents: chance(0.5) ? cents : -cents, payeeId, categoryId: chance(0.4) ? feed.id : chance(0.5) ? pick(spending).id : null });
    else if (kind < 0.48) {
      // A split of 2 to 4 lines: at times one line has no category, at times one runs the other way.
      const where = chance(0.1) ? accounts.brokerage : accountId;
      const lines = Array.from({ length: int(2, 4) }, () => ({
        categoryId: chance(0.2) ? null : where === accounts.brokerage && chance(0.4) ? feed.id : pick(outflows).id,
        amountCents: BigInt(int(1, 20_000)) * (chance(0.1) ? 1n : -1n),
      }));
      const row = add({ accountId: where, date, amountCents: lines.reduce((s, l) => s + l.amountCents, 0n), payeeId, categoryId: null, categoryLocked: true, pending });
      for (const l of lines) splits.push({ transactionId: row.id, ...l });
    } else add({ accountId, date, amountCents: chance(0.92) ? -cents : cents, payeeId, categoryId: pick(outflows).id, pending });
  }
  const batches = async <T>(list: T[], write: (part: T[]) => Promise<unknown>) => {
    for (let i = 0; i < list.length; i += 1000) await write(list.slice(i, i + 1000));
  };
  await batches(txns, (part) => db.insert(transaction).values(part));
  await batches(splits, (part) => db.insert(split).values(part));
  await batches(links, (part) => db.insert(transactionTag).values(part));

  const snapshots: Array<typeof balanceSnapshot.$inferInsert> = [];
  for (const accountId of Object.values(accounts)) {
    for (let d = addDays(o.from, int(0, 90)); d <= o.to; d = addDays(d, int(5, 40))) snapshots.push({ accountId, date: d, balanceCents: BigInt(int(-50_000, 900_000)), source: "manual" });
  }
  await batches(snapshots, (part) => db.insert(balanceSnapshot).values(part));

  return { from: o.from, to: o.to, accountIds: Object.values(accounts), tagIds: tags.map((t) => t.id), payeeIds: payees.map((p) => p.id), goalIds: goalRows.map((g) => g.id), rows: txns.length };
}
