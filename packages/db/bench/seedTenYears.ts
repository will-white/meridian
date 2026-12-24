import { addDays, addMonths, dayDiff, monthRange, type IsoDate } from "@meridian/shared";
import type { Db } from "../src/index.js";
import { account, balanceSnapshot, category, categoryGroup, householdSetting, monthPlan, payee, recurring, split, tag, transaction, transactionTag } from "../src/schema/index.js";
import { seededRandom } from "../src/test/randomLedger.js";

/**
 * Ten years of one household for the performance measurements (docs/design/phase-6/polish.md §5):
 * 12 accounts, 100 categories, about 63,000 transactions, 3,700 split lines, 12,000 plan cells, a
 * balance a day for every account and 43 monthly recurring items with all their charges. The same
 * seed gives the same rows, ids included.
 */

export const TEN_YEARS_FROM: IsoDate = "2017-01-01";
export const TEN_YEARS_TODAY: IsoDate = "2026-12-15";
const FIRST_MONTH = TEN_YEARS_FROM.slice(0, 7);
const LAST_MONTH = TEN_YEARS_TODAY.slice(0, 7);

export interface TenYears {
  accountIds: string[];
  checkingId: string;
  tagIds: string[];
  /** Spending categories, for a drill-down. */
  spendingIds: string[];
  counts: { transactions: number; splitLines: number; planCells: number; snapshots: number; recurringCharges: number };
}

export async function seedTenYears(db: Db, seed = 2026): Promise<TenYears> {
  const next = seededRandom(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
  const chance = (p: number): boolean => next() < p;
  const id = (): string => {
    const hex = Array.from({ length: 4 }, () => Math.floor(next() * 0x1_0000_0000).toString(16).padStart(8, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
  };
  const write = async <T>(rows: T[], insert: (part: T[]) => Promise<unknown>) => {
    for (let i = 0; i < rows.length; i += 2000) await insert(rows.slice(i, i + 2000));
  };

  const checkingId = id();
  const accounts: Array<typeof account.$inferInsert & { id: string }> = [
    { id: checkingId, name: "B Checking", type: "checking", taxTreatment: "none", balanceCents: 812_345n },
    { id: id(), name: "B Joint", type: "checking", taxTreatment: "none", balanceCents: 312_345n },
    { id: id(), name: "B Savings", type: "savings", taxTreatment: "none", balanceCents: 2_512_345n },
    { id: id(), name: "B Card 1", type: "credit", taxTreatment: "none", balanceCents: -112_345n, paymentDay: 20, statementDay: 25, paymentFromAccountId: checkingId },
    { id: id(), name: "B Card 2", type: "credit", taxTreatment: "none", balanceCents: -52_345n, paymentDay: 5, statementDay: 10, paymentFromAccountId: checkingId },
    { id: id(), name: "B Brokerage", type: "brokerage", taxTreatment: "taxable", onBudget: false, balanceCents: 9_000_000n },
    { id: id(), name: "B 401k", type: "401k", taxTreatment: "pre_tax", onBudget: false, balanceCents: 30_000_000n },
    { id: id(), name: "B Roth", type: "roth", taxTreatment: "roth", onBudget: false, balanceCents: 6_000_000n },
    { id: id(), name: "B HSA", type: "hsa", taxTreatment: "hsa", onBudget: false, balanceCents: 1_500_000n },
    { id: id(), name: "B 529", type: "529", taxTreatment: "none", onBudget: false, balanceCents: 2_000_000n },
    { id: id(), name: "B Mortgage", type: "loan", taxTreatment: "none", onBudget: false, balanceCents: -28_000_000n },
    { id: id(), name: "B House", type: "asset", taxTreatment: "none", onBudget: false, balanceCents: 52_000_000n },
  ];
  await db.insert(account).values(accounts.map((a) => ({ ...a, balanceDate: TEN_YEARS_TODAY })));
  const daily = accounts.slice(0, 5).filter((a) => a.type !== "savings").map((a) => a.id);
  const savingsId = accounts[2]!.id;

  const groups = Array.from({ length: 6 }, (_, i) => ({ id: id(), name: `B Group ${i + 1}`, bucket: "spending" as const, position: i }));
  await db.insert(categoryGroup).values(groups);
  const make = (bucket: "income" | "bills" | "savings" | "spending", count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: id(),
      name: `B ${bucket} ${String(i + 1).padStart(2, "0")}`,
      bucket,
      position: i,
      groupId: bucket === "spending" ? groups[i % groups.length]!.id : null,
      rolloverMode: bucket === "spending" && i % 3 === 0 ? ("surplus" as const) : ("none" as const),
    }));
  const income = make("income", 4);
  const bills = make("bills", 26);
  const savings = make("savings", 5);
  const spending = make("spending", 65);
  const categories = [...income, ...bills, ...savings, ...spending];
  await db.insert(category).values(categories);
  const setting = { planStartMonth: FIRST_MONTH, primaryAccountId: checkingId };
  await db.insert(householdSetting).values({ id: 1, ...setting }).onConflictDoUpdate({ target: householdSetting.id, set: setting });

  const payees = Array.from({ length: 300 }, (_, i) => ({ id: id(), name: `B Payee ${i + 1}` }));
  await db.insert(payee).values(payees);
  const tags = Array.from({ length: 8 }, (_, i) => ({ id: id(), name: `b-tag-${i + 1}` }));
  await db.insert(tag).values(tags);

  const months = monthRange(FIRST_MONTH, LAST_MONTH);
  const txns: Array<typeof transaction.$inferInsert & { id: string }> = [];
  const splits: Array<typeof split.$inferInsert> = [];
  const links: Array<typeof transactionTag.$inferInsert> = [];

  // Two pay cheques and 41 bills and subscriptions, each with a charge in every month so far.
  const items = Array.from({ length: 43 }, (_, i) => {
    const cents = i < 2 ? BigInt(int(200_000, 400_000)) : BigInt(-int(500, 60_000));
    return { id: id(), payeeId: payees[i]!.id, categoryId: i < 2 ? income[i]!.id : i < 28 ? bills[i - 2]!.id : spending[i]!.id, name: `B Item ${i + 1}`, day: int(1, 28), cents };
  });
  let recurringCharges = 0;
  const lastCharge = new Map<string, IsoDate>();
  const charges: Array<{ recurringId: string; date: IsoDate; accountId: string; payeeId: string; categoryId: string; amountCents: bigint }> = [];
  for (const item of items) {
    for (const month of months) {
      const date = `${month}-${String(item.day).padStart(2, "0")}`;
      if (date > TEN_YEARS_TODAY) continue;
      charges.push({ recurringId: item.id, date, accountId: checkingId, payeeId: item.payeeId, categoryId: item.categoryId, amountCents: item.cents });
      lastCharge.set(item.id, date);
      recurringCharges++;
    }
  }
  await db.insert(recurring).values(
    items.map((item) => {
      const last = lastCharge.get(item.id)!;
      return {
        id: item.id,
        payeeId: item.payeeId,
        categoryId: item.categoryId,
        accountId: checkingId,
        name: item.name,
        cadence: "monthly" as const,
        anchorDay: item.day,
        expectedCents: item.cents,
        firstChargeDate: `${FIRST_MONTH}-${String(item.day).padStart(2, "0")}`,
        lastChargeDate: last,
        nextDueDate: `${addMonths(last.slice(0, 7), 1)}-${String(item.day).padStart(2, "0")}`,
        chargeCount: months.length,
        source: "manual" as const,
        status: "active" as const,
      };
    }),
  );
  const base = { source: "simplefin" as const };
  for (const c of charges) txns.push({ id: id(), ...base, ...c, rawDescription: "B RECURRING" });

  // About sixteen rows a day: purchases, refunds, splits, card payments, transfers to savings.
  const days = dayDiff(TEN_YEARS_FROM, TEN_YEARS_TODAY) + 1;
  for (let d = 0; d < days; d++) {
    const date = addDays(TEN_YEARS_FROM, d);
    const recent = d > days - 4;
    for (let n = int(13, 19); n > 0; n--) {
      const row = { id: id(), ...base, accountId: pick(daily), date, payeeId: pick(payees).id, rawDescription: `B PURCHASE ${int(1000, 9999)}`, pending: recent && chance(0.3) };
      const kind = next();
      if (kind < 0.03) {
        const pair = id();
        const amountCents = BigInt(int(1_000, 90_000));
        const to = chance(0.5) ? savingsId : accounts[3]!.id;
        txns.push({ ...row, accountId: checkingId, amountCents: -amountCents, isTransfer: true, transferPairId: pair, pending: false });
        txns.push({ ...row, id: id(), accountId: to, amountCents, isTransfer: true, transferPairId: pair, pending: false });
        continue;
      }
      if (kind < 0.058) {
        const lines = Array.from({ length: chance(0.25) ? 3 : 2 }, () => ({ transactionId: row.id, categoryId: pick(spending).id, amountCents: BigInt(-int(100, 9_000)) }));
        txns.push({ ...row, amountCents: lines.reduce((sum, l) => sum + l.amountCents, 0n) });
        splits.push(...lines);
      } else {
        const cents = BigInt(int(200, 15_000));
        txns.push({ ...row, amountCents: chance(0.03) ? cents : -cents, categoryId: chance(0.01) ? null : pick(spending).id });
      }
      if (chance(0.05)) links.push({ transactionId: row.id, tagId: pick(tags).id });
    }
  }
  await write(txns, (part) => db.insert(transaction).values(part));
  await write(splits, (part) => db.insert(split).values(part));
  await write(links, (part) => db.insert(transactionTag).values(part));

  const cells = months.flatMap((month) => categories.map((c) => ({ id: id(), categoryId: c.id, month, plannedCents: BigInt(int(1, 600) * 100), plannedSource: "manual" as const })));
  await write(cells, (part) => db.insert(monthPlan).values(part));

  const snapshots = accounts.flatMap((a) => {
    let cents = (a.balanceCents ?? 0n) / 3n;
    return Array.from({ length: days }, (_, d) => {
      cents += BigInt(int(-20_000, 24_000));
      return { id: id(), accountId: a.id, date: addDays(TEN_YEARS_FROM, d), balanceCents: cents, source: "simplefin" as const };
    });
  });
  await write(snapshots, (part) => db.insert(balanceSnapshot).values(part));

  return {
    accountIds: accounts.map((a) => a.id),
    checkingId,
    tagIds: tags.map((t) => t.id),
    spendingIds: spending.map((c) => c.id),
    counts: { transactions: txns.length, splitLines: splits.length, planCells: cells.length, snapshots: snapshots.length, recurringCharges },
  };
}
