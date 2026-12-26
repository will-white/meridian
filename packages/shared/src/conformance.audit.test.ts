import { describe, expect, it } from "vitest";
import { parseFixed8 } from "./decimal.js";
import { priceAcrossSplits, type InvestmentTxnInput } from "./lots.js";
import { modifiedDietz, priceLookup, securitiesFlows, trueTwr } from "./performance.js";
import { changeStanding, netChanges, type UndoableEntry } from "./planHistory.js";
import { dayChange, priceStatusOf, valueAccountOn, type ValuationInput, type ValuationSecurity } from "./valuation.js";

/**
 * Audit batch b9-conformance-plan-investments: the pure-engine findings
 * (docs/audit/phases-1-3/b9-conformance-plan-investments.md). Hand figures in the comments.
 */

const f = parseFixed8;
const A = "acct-brokerage";
const VTI = "sec-vti";
const BND = "sec-bnd";

const SECURITIES: ValuationSecurity[] = [
  { id: VTI, ticker: "VTI", name: "Vanguard Total Stock Market ETF", type: "etf", assetClass: "us_stock", priceMode: "provider" },
  { id: BND, ticker: "BND", name: "Vanguard Total Bond Market ETF", type: "etf", assetClass: "bonds", priceMode: "provider" },
];

describe("b9-08: no price provider means no price is 'behind'", () => {
  // A statement on Thu 2026-11-12 (VTI 10 @ 280.00, BND 20 @ 72.50 = 4,250.00, balance 4,250.00) and its implied
  // rows, viewed on Fri 11-13 with the expected close 11-13: one trading day after the statement.
  const input = (priceFeed?: boolean): ValuationInput => ({
    expectedThrough: "2026-11-13",
    ...(priceFeed === undefined ? {} : { priceFeed }),
    accounts: [{ id: A, name: "Brokerage", type: "brokerage", taxTreatment: "taxable", fidelity: "positions", cashInference: "auto" }],
    securities: SECURITIES,
    prices: [
      { securityId: VTI, date: "2026-11-12", close: f("280"), source: "implied" },
      { securityId: BND, date: "2026-11-12", close: f("72.5"), source: "implied" },
    ],
    snapshots: [
      { accountId: A, securityId: VTI, date: "2026-11-12", quantity: f("10"), price: f("280"), valueCents: 280_000n },
      { accountId: A, securityId: BND, date: "2026-11-12", quantity: f("20"), price: f("72.5"), valueCents: 145_000n },
    ],
    balances: [{ accountId: A, date: "2026-11-12", balanceCents: 425_000n, source: "csv" }],
    flows: [],
    tradePositions: [],
  });

  it("with a provider configured (the default), a statement price a day old is one trading day behind", () => {
    const v = valueAccountOn(input(), A, "2026-11-13");
    expect(v.valueCents).toBe(425_000n);
    expect(v.priceStatus).toBe("stale");
    expect(v.stalest).toMatchObject({ priceDate: "2026-11-12", tradingDaysBehind: 1 });
    expect(v.lines.find((l) => l.securityId === VTI)).toMatchObject({ priceStatus: "stale", tradingDaysBehind: 1 });
  });

  it("without one, the statement's price is the expected source: implied, not stale, and the value is unchanged", () => {
    const v = valueAccountOn(input(false), A, "2026-11-13");
    expect(v.valueCents).toBe(425_000n);
    expect(v.priceStatus).toBe("implied");
    expect(v.stalest).toBeNull();
    for (const id of [VTI, BND]) expect(v.lines.find((l) => l.securityId === id)).toMatchObject({ priceStatus: "implied", tradingDaysBehind: 0, priceDate: "2026-11-12" });
  });

  it("priceStatusOf: a provider-mode price behind the expected close without a feed reports its source; cash, missing and the other modes are unchanged", () => {
    const vti = SECURITIES[0]!;
    expect(priceStatusOf(vti, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, false)).toEqual({ priceStatus: "implied", tradingDaysBehind: 0 });
    expect(priceStatusOf(vti, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, false, "implied")).toEqual({ priceStatus: "implied", tradingDaysBehind: 0 });
    expect(priceStatusOf(vti, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, false, "txn")).toEqual({ priceStatus: "implied", tradingDaysBehind: 0 });
    expect(priceStatusOf(vti, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, false, "manual")).toEqual({ priceStatus: "manual", tradingDaysBehind: 0 });
    // A close on the expected date is current with or without a feed (an old feed's row, or a statement dated that day).
    expect(priceStatusOf(vti, "2026-11-13", "2026-11-13", "2026-11-13", "missing", undefined, false, "provider")).toEqual({ priceStatus: "current", tradingDaysBehind: 0 });
    expect(priceStatusOf(vti, "2026-11-13", "2026-11-13", "2026-11-13", "missing", undefined, false, "implied")).toEqual({ priceStatus: "current", tradingDaysBehind: 0 });
    expect(priceStatusOf(vti, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, true)).toEqual({ priceStatus: "stale", tradingDaysBehind: 1 });
    expect(priceStatusOf(vti, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, true, "implied")).toEqual({ priceStatus: "stale", tradingDaysBehind: 1 });
    expect(priceStatusOf(vti, null, "2026-11-13", "2026-11-13", "missing", undefined, false)).toEqual({ priceStatus: "missing", tradingDaysBehind: 0 });
    expect(priceStatusOf({ type: "cash", priceMode: "provider" }, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, false)).toEqual({ priceStatus: "cash", tradingDaysBehind: 0 });
    expect(priceStatusOf({ type: "fund", priceMode: "manual" }, "2026-11-12", "2026-11-13", "2026-11-13", "missing", undefined, false)).toEqual({ priceStatus: "manual", tradingDaysBehind: 0 });
  });
});

describe("b9-06: a return is annualized over the time the account was invested, not the request's range", () => {
  // A 1-year request (2025-11-13 to 2026-11-13). The Roth enters on 2026-10-13 at 8,850.00 (its opening value, a
  // contribution at the start of that day) and is worth 9,200.00 on 11-13: 9,200 / 8,850 − 1 = 0.039548…, held from
  // the 10-12 close: 32 days, under a year, so not annualized (D21).
  const from = "2025-11-13";
  const to = "2026-11-13";
  const entry = [{ date: "2026-10-13", amountCents: 885_000n }];
  const value = (d: string): bigint => (d < "2026-10-13" ? 0n : d < "2026-11-13" ? 885_000n : 920_000n);

  it("true TWR: an account that entered 32 days before `to` has a period rate and no annualized rate", () => {
    const r = trueTwr(from, to, entry, value);
    expect(r.rate).toBeCloseTo(920_000 / 885_000 - 1, 12);
    expect(r.annualized).toBeNull();
    expect(r.subPeriods.map((sp) => [sp.from, sp.to, sp.skipped])).toEqual([
      ["2025-11-13", "2026-10-12", true],
      ["2026-10-12", "2026-11-13", false],
    ]);
  });

  it("Modified Dietz (a positions or balance-only account): the same rule", () => {
    const r = modifiedDietz(from, to, entry, [
      { date: "2026-10-13", valueCents: 885_000n },
      { date: "2026-11-13", valueCents: 920_000n },
    ]);
    expect(r.rate).toBeCloseTo(920_000 / 885_000 - 1, 12);
    expect(r.annualized).toBeNull();
  });

  it("an account valued at `from` is annualized over the whole range, as before", () => {
    // 10,000.00 on 2025-11-13 to 11,020.00 on 2026-11-13, no flows: 365 days, the annualized rate is the rate itself.
    const r = trueTwr(from, to, [], (d) => (d < to ? 1_000_000n : 1_102_000n));
    expect(r.rate).toBeCloseTo(0.102, 12);
    expect(r.annualized).toBe(r.rate);
    const d = modifiedDietz(from, to, [], [
      { date: from, valueCents: 1_000_000n },
      { date: to, valueCents: 1_102_000n },
    ]);
    expect(d.annualized).toBe(d.rate);
  });

  it("an account that entered at the start of 2025-11-14 has held 365 days by the 2026-11-13 close: annualized", () => {
    const r = trueTwr("2025-11-01", to, [{ date: "2025-11-14", amountCents: 1_000_000n }], (d) => (d < "2025-11-14" ? 0n : d < to ? 1_000_000n : 1_050_000n));
    expect(r.rate).toBeCloseTo(0.05, 12);
    expect(r.annualized).toBe(r.rate);
    const longer = trueTwr("2025-11-01", to, [{ date: "2025-11-15", amountCents: 1_000_000n }], (d) => (d < "2025-11-15" ? 0n : d < to ? 1_000_000n : 1_050_000n));
    expect(longer.annualized).toBeNull();
  });
});

describe("b9-03: undoing a batch of the plan's history", () => {
  const CAT = "11111111-1111-4111-8111-111111111111";
  const GOAL = "22222222-2222-4222-8222-222222222222";
  const REC = "33333333-3333-4333-8333-333333333333";
  let n = 0;
  const entry = (over: Partial<UndoableEntry>): UndoableEntry => ({
    id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    at: `2026-11-13T10:00:${String(n).padStart(2, "0")}.000Z`,
    batchId: "b",
    entity: "month_plan",
    entityId: `2026-11:${CAT}`,
    action: "update",
    before: null,
    after: null,
    ...over,
  });
  const cell = (plannedCents: string | null, source: string | null, extra: Record<string, unknown> = {}) => ({ plannedCents, source, rolloverMode: null, carriedInOverrideCents: null, note: null, ...extra });

  it("a cell changed twice in one batch goes back to its state before the first change; a created cell was not there", () => {
    // Newest first, as GET /audit lists them.
    const entries = [
      entry({ at: "2026-11-13T10:00:03.000Z", entityId: `2026-12:${CAT}`, action: "create", before: null, after: cell("25000", "manual") }),
      entry({ at: "2026-11-13T10:00:02.000Z", action: "update", before: cell("30000", "manual", { note: "car" }), after: cell("25000", "manual", { note: "car" }) }),
      entry({ at: "2026-11-13T10:00:01.000Z", action: "update", before: cell("12000", "average", { note: "car" }), after: cell("30000", "manual", { note: "car" }) }),
    ];
    expect(netChanges(entries)).toEqual([
      { entity: "month_plan", entityId: `2026-12:${CAT}`, before: null, after: cell("25000", "manual"), fields: [] },
      { entity: "month_plan", entityId: `2026-11:${CAT}`, before: cell("12000", "average", { note: "car" }), after: cell("25000", "manual", { note: "car" }), fields: ["plannedCents", "source"] },
    ]);
  });

  it("an entity changed twice ends at its first before; one left as it was found is no change; the entity changed last comes first", () => {
    const goal = (at: string, before: unknown, after: unknown) => entry({ at, entity: "savings_goal", entityId: GOAL, before, after });
    const first = goal("2026-11-13T10:00:01.000Z", { name: "Fund", monthlyContributionCents: "10000" }, { name: "Fund", monthlyContributionCents: "20000" });
    const second = goal("2026-11-13T10:00:03.000Z", { name: "Fund", monthlyContributionCents: "20000" }, { name: "Fund", monthlyContributionCents: "30000" });
    const pause = entry({ at: "2026-11-13T10:00:02.000Z", entity: "recurring", entityId: REC, before: { status: "active" }, after: { status: "paused" } });
    expect(netChanges([second, pause, first]).map((c) => [c.entity, c.before, c.fields])).toEqual([
      ["savings_goal", { name: "Fund", monthlyContributionCents: "10000" }, ["monthlyContributionCents"]],
      ["recurring", { status: "active" }, ["status"]],
    ]);
    const back = goal("2026-11-13T10:00:04.000Z", { name: "Fund", monthlyContributionCents: "20000" }, { name: "Fund", monthlyContributionCents: "10000" });
    expect(netChanges([back, first])).toEqual([]);
  });

  it("standing: only the fields the change touched decide whether something changed since", () => {
    const edit = { before: { name: "Fund", targetCents: "100" }, after: { name: "Fund", targetCents: "200" }, fields: ["targetCents"] };
    expect(changeStanding(edit, { name: "Renamed since", targetCents: "200" })).toBe("applied");
    expect(changeStanding(edit, { name: "Fund", targetCents: "300" })).toBe("changed");
    expect(changeStanding(edit, { name: "Fund", targetCents: "100" })).toBe("undone");
    expect(changeStanding(edit, null)).toBe("changed");
    const created = { before: null, after: { name: "Coffee", position: 4 }, fields: [] };
    expect([changeStanding(created, { name: "Coffee", position: 1 }), changeStanding(created, { name: "Tea", position: 4 }), changeStanding(created, null)]).toEqual(["applied", "changed", "undone"]);
    const deleted = { before: { name: "Old" }, after: null, fields: [] };
    expect([changeStanding(deleted, null), changeStanding(deleted, { name: "Old" })]).toEqual(["applied", "undone"]);
  });
});

describe("b9 second round: a price from before a split is not the price after it", () => {
  // 20 VTI bought at 300.00 on 2026-10-01 (6,000.00); VTI splits 2:1 on Mon 2026-10-12: 40 shares, a share of
  // before being two of now, so the last price carried past the split is 150.00 and the position still 6,000.00.
  const SPLIT = "2026-10-12";
  const input = (over: Partial<ValuationInput> = {}): ValuationInput => ({
    expectedThrough: "2026-10-13",
    accounts: [{ id: A, name: "Brokerage", type: "brokerage", taxTreatment: "taxable", fidelity: "full_history", cashInference: "auto" }],
    securities: SECURITIES,
    prices: [],
    snapshots: [],
    balances: [],
    flows: [],
    tradePositions: [
      { accountId: A, date: "2026-10-01", quantityBySecurity: new Map([[VTI, f("20")]]) },
      { accountId: A, date: SPLIT, quantityBySecurity: new Map([[VTI, f("40")]]) },
    ],
    tradePrices: [{ accountId: A, securityId: VTI, date: "2026-10-01", price: f("300") }],
    splits: [{ accountId: A, securityId: VTI, date: SPLIT, num: 2, den: 1 }],
    ...over,
  });
  const txn = (over: Partial<InvestmentTxnInput>): InvestmentTxnInput => ({
    id: "t",
    accountId: A,
    securityId: VTI,
    date: "2026-10-01",
    sequence: 0,
    type: "buy",
    quantity: null,
    price: null,
    amountCents: 0n,
    feeCents: null,
    splitNum: null,
    splitDen: null,
    costBasisCents: null,
    acquiredDate: null,
    transferGroupId: null,
    counterpartyAccountId: null,
    ...over,
  });
  const buy = txn({ id: "b1", quantity: f("20"), price: f("300"), amountCents: -600_000n });
  const split = txn({ id: "sp", date: SPLIT, type: "split", splitNum: 2, splitDen: 1 });

  it("priceAcrossSplits: the splits after the price's date through the valued date, one rounding", () => {
    const s = (date: string, num: number, den: number) => ({ date, num, den });
    // 2:1 → 300 / 2 = 150; not before the split's day; a price of the split's own day is already the new share's.
    expect(priceAcrossSplits(f("300"), "2026-10-01", "2026-10-11", [s(SPLIT, 2, 1)])).toBe(f("300"));
    expect(priceAcrossSplits(f("300"), "2026-10-01", SPLIT, [s(SPLIT, 2, 1)])).toBe(f("150"));
    expect(priceAcrossSplits(f("151"), SPLIT, "2026-10-13", [s(SPLIT, 2, 1)])).toBe(f("151"));
    // A 1:10 reverse split: 3.00 → 30.00. 3:2: 100 × 2 / 3 = 66.666666666… → 66.66666667.
    expect(priceAcrossSplits(f("3"), "2026-10-01", "2026-10-13", [s(SPLIT, 1, 10)])).toBe(f("30"));
    expect(priceAcrossSplits(f("100"), "2026-10-01", "2026-10-13", [s(SPLIT, 3, 2)])).toBe(f("66.66666667"));
    // 3:1 then 1:3 cancel exactly: 100 × (1 × 3) / (3 × 1), rounded once (twice would give 99.99999999).
    expect(priceAcrossSplits(f("100"), "2026-10-01", "2026-10-13", [s("2026-10-05", 3, 1), s(SPLIT, 1, 3)])).toBe(f("100"));
  });

  it("the Portfolio's chain: the last trade price is carried across the split", () => {
    expect(valueAccountOn(input(), A, "2026-10-11").lines[0]).toMatchObject({ quantity: f("20"), price: f("300"), valueCents: 600_000n });
    // 40 × 150.00 = 6,000.00; it was 40 × 300.00 = 12,000.00.
    for (const d of [SPLIT, "2026-10-13"]) expect(valueAccountOn(input(), A, d).lines[0], d).toMatchObject({ quantity: f("40"), price: f("150"), priceDate: "2026-10-01", priceSource: "txn", valueCents: 600_000n });
  });

  it("the Portfolio's chain: so is the last close (a statement's price, or a feed that has not caught up); another account's split is not this one's", () => {
    // The statement's 310.00 of Fri 10-09 → 155.00: 40 × 155.00 = 6,200.00. A close of the split's day (152.00) is used as it is: 6,080.00.
    const prices = [{ securityId: VTI, date: "2026-10-09", close: f("310"), source: "implied" as const }];
    expect(valueAccountOn(input({ prices }), A, "2026-10-12").lines[0]).toMatchObject({ price: f("155"), priceDate: "2026-10-09", priceSource: "implied", valueCents: 620_000n });
    const later = [...prices, { securityId: VTI, date: SPLIT, close: f("152"), source: "provider" as const }];
    expect(valueAccountOn(input({ prices: later }), A, "2026-10-13").lines[0]).toMatchObject({ price: f("152"), valueCents: 608_000n });
    const others = input({ prices, splits: [{ accountId: "another", securityId: VTI, date: SPLIT, num: 2, den: 1 }], tradePositions: [{ accountId: A, date: "2026-10-01", quantityBySecurity: new Map([[VTI, f("20")]]) }] });
    expect(valueAccountOn(others, A, "2026-10-13").lines[0]).toMatchObject({ price: f("310"), valueCents: 620_000n });
  });

  it("the day change on the split's day is the market's move, not the halving of the price", () => {
    // Fri 10-09 close 310.00 = 155.00 a new share; Mon 10-12 close 152.00: 40 × (152 − 155) = −120.00. It was 40 × (152 − 310) = −6,320.00.
    const prices = [
      { securityId: VTI, date: "2026-10-09", close: f("310"), source: "provider" as const },
      { securityId: VTI, date: SPLIT, close: f("152"), source: "provider" as const },
    ];
    const dc = dayChange(input({ prices, expectedThrough: SPLIT }), [A], SPLIT);
    expect(dc).toMatchObject({ asOf: SPLIT, prior: "2026-10-09", cents: -12_000n });
    expect(dc.accounts[0]!.lines[0]).toMatchObject({ priorPrice: { date: "2026-10-09", close: f("155") }, asOfPrice: { close: f("152") } });
  });

  it("the performance engine's chain and its securities transfers use the same price", () => {
    const priceOn = priceLookup([], [buy, split]);
    expect(priceOn(VTI, "2026-10-11")).toEqual({ close: f("300"), date: "2026-10-01", source: "txn" });
    expect(priceOn(VTI, SPLIT)).toEqual({ close: f("150"), date: "2026-10-01", source: "txn" });
    const withClose = priceLookup([{ securityId: VTI, points: [{ date: "2026-10-09", close: f("310"), source: "implied" }] }], [buy, split]);
    expect(withClose(VTI, "2026-10-13")).toEqual({ close: f("155"), date: "2026-10-09", source: "implied" });
    // 10 of the new shares leave without a price of their own: 10 × 150.00 = −1,500.00.
    const out = txn({ id: "x", date: "2026-10-13", type: "transfer", quantity: -f("10") });
    expect(securitiesFlows({ accountId: A, txns: [buy, split, out] }, priceLookup([], [buy, split, out])).flows.map((x) => x.amountCents)).toEqual([-150_000n]);
  });
});
