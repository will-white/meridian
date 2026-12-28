import { describe, expect, it } from "vitest";
import { cashGapOf, cashGapText, gapReaches, gapUnknown, type CashGapInput } from "./cashGap.js";
import { parseFixed8 } from "./decimal.js";
import type { InvestmentTxnInput } from "./lots.js";
import { computePerformance, type PerformanceAccountInput, type PerformanceInput } from "./performance.js";

/**
 * Gate finding owner-01: a trade export without its deposits, then a statement.
 *
 *   2025-12-01  buy 100 VTI at 200.00   -20,000.00
 *   2026-03-02  buy 100 BND at  80.00    -8,000.00
 *   2026-06-01  dividend                   +300.00
 *   2026-09-01  sell 40 VTI at 250.00   +10,000.00     sum -17,700.00
 *   2026-10-13  statement: 60 VTI at 260.00 = 15,600.00, 100 BND at 82.00 = 8,200.00,
 *               cash 22,300.00, total 46,100.00
 *
 * Missing deposits = 22,300.00 + 17,700.00 = 40,000.00.
 */
const movements = [
  { date: "2025-12-01", cents: -2_000_000n },
  { date: "2026-03-02", cents: -800_000n },
  { date: "2026-06-01", cents: 30_000n },
  { date: "2026-09-01", cents: 1_000_000n },
];
const base: CashGapInput = { firstDate: "2025-12-01", movements, statement: { date: "2026-10-13", balanceCents: 4_610_000n, securitiesCents: 2_380_000n } };

describe("cashGapOf", () => {
  it("works the statement's cash back to the first day", () => {
    const gap = cashGapOf(base)!;
    expect(gap).toEqual({ from: "2025-12-01", openingCents: 4_000_000n, missingCents: 4_000_000n, statementDate: "2026-10-13" });
    expect(cashGapText(gap)).toContain("$40,000.00 of deposits are missing");
    expect(gapUnknown(gap)).toBe(false);
    expect(gapReaches(gap, "2026-10-12")).toBe(true);
    expect(gapReaches(gap, "2026-10-13")).toBe(false);
  });

  it("is null when the history adds up, is off by under 1 %, or starts at a statement", () => {
    const deposit = { date: "2025-12-01", cents: 4_000_000n };
    expect(cashGapOf({ ...base, movements: [deposit, ...movements] })).toBeNull();
    // 1 % of 46,100.00 is 461.00: 460.99 of interest that was not exported stays a difference on the statement's date.
    expect(cashGapOf({ ...base, movements: [{ ...deposit, cents: 4_000_000n - 46_099n }, ...movements] })).toBeNull();
    expect(cashGapOf({ ...base, movements: [{ ...deposit, cents: 4_000_000n - 46_100n }, ...movements] })).toMatchObject({ missingCents: 46_100n });
    expect(cashGapOf({ ...base, statement: { ...base.statement!, date: "2025-12-01" } })).toBeNull();
  });

  it("names the least that is missing when no statement tells the amount, and adds nothing", () => {
    // Lowest cash: -20,000.00 - 8,000.00 = -28,000.00 on 2026-03-02.
    const gap = cashGapOf({ ...base, statement: null })!;
    expect(gap).toEqual({ from: "2025-12-01", openingCents: 0n, missingCents: 2_800_000n, statementDate: null });
    expect(gapUnknown(gap)).toBe(true);
    expect(cashGapText(gap)).toContain("at least $28,000.00");
    expect(cashGapOf({ ...base, statement: { ...base.statement!, securitiesCents: null } })).toMatchObject({ openingCents: 0n, missingCents: 2_800_000n });
  });

  it("allows a deposit booked within a week of the purchase it paid for", () => {
    const buy = { date: "2026-01-05", cents: -100_000n };
    const on = (date: string) => cashGapOf({ firstDate: "2026-01-05", movements: [buy, { date, cents: 100_000n }], statement: null });
    expect(on("2026-01-12")).toBeNull(); // 7 days
    expect(on("2026-01-13")).toMatchObject({ missingCents: 100_000n }); // 8 days
  });

  it("reports too much cash without lowering the past", () => {
    // 50,000.00 deposited, 40,000.00 accounted for: 10,000.00 went out unseen.
    const gap = cashGapOf({ ...base, movements: [{ date: "2025-12-01", cents: 5_000_000n }, ...movements] })!;
    expect(gap).toMatchObject({ openingCents: 0n, missingCents: -1_000_000n });
    expect(cashGapText(gap)).toContain("$10,000.00 more cash");
  });
});

describe("the returns of a history without its deposits", () => {
  const f = parseFixed8;
  const txn = (id: string, date: string, type: InvestmentTxnInput["type"], securityId: string, quantity: string | null, price: string | null, amountCents: bigint): InvestmentTxnInput =>
    ({ id, date, sequence: 0, type, securityId, quantity: quantity === null ? null : f(quantity), price: price === null ? null : f(price), amountCents, feeCents: 0n, splitNum: null, splitDen: null, counterpartyAccountId: null, transferGroupId: null }) as InvestmentTxnInput;
  const acct = (over: Partial<PerformanceAccountInput>): PerformanceAccountInput => ({
    accountId: "B",
    name: "Brokerage",
    type: "brokerage",
    taxTreatment: "taxable",
    fidelity: "full_history",
    lotMethod: "fifo",
    txns: [
      txn("t1", "2025-12-01", "buy", "VTI", "100", "200", -2_000_000n),
      txn("t2", "2026-03-02", "buy", "BND", "100", "80", -800_000n),
      txn("t3", "2026-06-01", "dividend", "VTI", null, null, 30_000n),
      txn("t4", "2026-09-01", "sell", "VTI", "-40", "250", 1_000_000n),
    ],
    lotPicks: [],
    cashFlows: [],
    cashAnchors: [{ date: "2026-10-13", balanceCents: 4_610_000n }],
    valuations: [],
    latestHoldingSnapshot: null,
    ...over,
  });
  const run = (a: PerformanceAccountInput, over: Partial<PerformanceInput> = {}) =>
    computePerformance({
      from: "2025-11-30",
      to: "2026-10-13",
      asOf: "2026-10-13",
      accounts: [a],
      prices: [
        { securityId: "VTI", points: [{ date: "2025-12-01", close: f("200"), source: "provider" }, { date: "2026-10-13", close: f("260"), source: "provider" }] },
        { securityId: "BND", points: [{ date: "2026-03-02", close: f("80"), source: "provider" }, { date: "2026-10-13", close: f("82"), source: "provider" }] },
      ],
      benchmark: null,
      ...over,
    });

  it("counts the missing 40,000.00 as money put in, not as growth", () => {
    const r = run(acct({ cashGap: cashGapOf(base) }));
    // Growth = 46,100.00 - 40,000.00 = 6,100.00; time-weighted 46,100 / 40,000 - 1 = 15.25 %.
    expect(r.accounts[0]).toMatchObject({ method: "estimated_twr", startValueCents: 0n, endValueCents: 4_610_000n, growthCents: 610_000n, openingValue: { date: "2025-12-01", cents: 4_000_000n } });
    expect(r.accounts[0]!.twr.rate).toBeCloseTo(0.1525, 10);
    expect(r.total.method).toBe("estimated_twr");
    expect(r.accounts[0]!.warnings.map((w) => w.code)).toContain("deposits_missing");
    expect(r.accounts[0]!.warnings.map((w) => w.code)).not.toContain("statement_mismatch");
    expect(r.total.warnings.find((w) => w.code === "deposits_missing")?.detail).toContain("Brokerage: $40,000.00");
  });

  it("starts from the worked-back value inside the history", () => {
    // 2025-12-01: cash 40,000.00 - 20,000.00 + 100 VTI at 200.00 = 40,000.00.
    expect(run(acct({ cashGap: cashGapOf(base) }), { from: "2025-12-01" }).accounts[0]).toMatchObject({ startValueCents: 4_000_000n, growthCents: 610_000n, openingValue: null });
  });

  it("computes no return when nothing tells how much is missing, and leaves the account out of the total", () => {
    const r = run(acct({ cashAnchors: [], cashGap: cashGapOf({ ...base, statement: null }) }));
    expect(r.accounts[0]!.twr).toMatchObject({ rate: null, reason: "deposits_unknown" });
    expect(r.accounts[0]!.xirr).toMatchObject({ annualized: null, reason: "deposits_unknown" });
    expect(r.total.excludedAccountIds).toEqual(["B"]);
    expect(r.total.twr).toMatchObject({ rate: null, reason: "deposits_unknown" });
  });
});
