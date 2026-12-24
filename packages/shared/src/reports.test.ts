import { describe, expect, it } from "vitest";
import type { Bucket } from "./enums.js";
import { assertBalanced, buildSankey, changeBp, comparisonWindows, HUB_ID, incomeSpending, reportRangeTooLong, sharesBp, type Sankey, type SankeyCategory } from "./reports.js";

/** docs/design/phase-6/polish.md §1.2 to §1.5; the tables there are the cases here. */

describe("comparisonWindows", () => {
  it.each([
    // name, today, from, to, basis end, previous, year ago
    ["month in progress", "2026-10-13", "2026-10-01", "2026-10-31", "2026-10-13", "2026-09-01..2026-09-13", "2025-10-01..2025-10-13"],
    ["complete month", "2026-10-13", "2026-09-01", "2026-09-30", "2026-09-30", "2026-08-01..2026-08-31", "2025-09-01..2025-09-30"],
    ["clamp", "2026-03-30", "2026-03-01", "2026-03-31", "2026-03-30", "2026-02-01..2026-02-28", "2025-03-01..2025-03-30"],
    ["leap year", "2024-06-01", "2024-02-01", "2024-02-29", "2024-02-29", "2024-01-01..2024-01-31", "2023-02-01..2023-02-28"],
    ["odd range", "2026-10-13", "2026-10-04", "2026-10-10", "2026-10-10", "2026-09-27..2026-10-03", "2025-10-04..2025-10-10"],
    // A year to date: ten whole months, the last in progress; ten months before January is March 2025.
    ["year in progress, by month", "2026-10-13", "2026-01-01", "2026-10-31", "2026-10-13", "2025-03-01..2025-12-13", "2025-01-01..2025-10-13"],
    // Today is the range's last day: complete.
    ["today is the end", "2026-10-31", "2026-10-01", "2026-10-31", "2026-10-31", "2026-09-01..2026-09-30", "2025-10-01..2025-10-31"],
    // Wholly ahead of today: compared in full.
    ["future month", "2026-10-13", "2026-12-01", "2026-12-31", "2026-12-31", "2026-11-01..2026-11-30", "2025-12-01..2025-12-31"],
    // An odd range in progress compares its 10 days to date: Oct 4 to 13 with Sep 24 to Oct 3.
    ["odd range in progress", "2026-10-13", "2026-10-04", "2026-10-20", "2026-10-13", "2026-09-24..2026-10-03", "2025-10-04..2025-10-13"],
    // A February 29 in a range that is not whole months has no twin a year ago.
    ["leap day in an odd range", "2024-06-01", "2024-02-10", "2024-02-29", "2024-02-29", "2024-01-21..2024-02-09", "2023-02-10..2023-02-28"],
  ])("%s", (_name, today, from, to, end, previous, yearAgo) => {
    const w = comparisonWindows(from, to, today);
    const show = (r: { from: string; to: string }) => `${r.from}..${r.to}`;
    expect(show(w.basis)).toBe(`${from}..${end}`);
    expect(show(w.previous)).toBe(previous);
    expect(show(w.yearAgo)).toBe(yearAgo);
    expect(w.partial).toBe(end < to);
  });

  it("allows 132 months and no more", () => {
    expect(reportRangeTooLong("2016-01-01", "2026-12-31")).toBe(false);
    expect(reportRangeTooLong("2016-01-01", "2027-01-01")).toBe(true);
  });
});

describe("changes and shares", () => {
  it("truncates toward zero and has no percentage of nothing", () => {
    // [seed] Groceries 54500 against 30000: 24500 ÷ 30000 = 81.666 %.
    expect(changeBp(54500n, 30000n)).toBe(8166);
    expect(changeBp(20000n, 25000n)).toBe(-2000);
    expect(changeBp(1649n, 1549n)).toBe(645);
    expect(changeBp(0n, 2000n)).toBe(-10000);
    expect(changeBp(5500n, 0n)).toBeNull();
    expect(changeBp(100n, -50n)).toBeNull();
  });

  it("shares only the positive amounts", () => {
    // 300 and 100 of 400; the refund takes no share and gives none away.
    expect(sharesBp([300n, 100n, -50n, 0n])).toEqual([7500, 2500, 0, 0]);
    expect(sharesBp([-50n])).toEqual([null]);
    expect(sharesBp([])).toEqual([]);
  });
});

describe("incomeSpending", () => {
  it("matches the design's table and never averages rates", () => {
    expect(incomeSpending(0n, 7000n)).toEqual({ incomeCents: 0n, spentCents: 7000n, keptCents: -7000n, rateBp: null });
    expect(incomeSpending(500000n, 263548n)).toMatchObject({ keptCents: 236452n, rateBp: 4729 });
    expect(incomeSpending(250000n, 261649n)).toMatchObject({ keptCents: -11649n, rateBp: -465 });
    // The mean of the two rates is 2132.
    expect(incomeSpending(750000n, 525197n)).toMatchObject({ keptCents: 224803n, rateBp: 2997 });
  });
});

const cat = (id: string, bucket: Bucket): SankeyCategory => ({ id, name: id, bucket });
const node = (s: Sankey, id: string) => s.nodes.find((n) => n.id === id);
const inflow = (s: Sankey, id: string) => s.links.filter((l) => l.target === id).reduce((sum, l) => sum + l.cents, 0n);
const outflow = (s: Sankey, id: string) => s.links.filter((l) => l.source === id).reduce((sum, l) => sum + l.cents, 0n);

describe("buildSankey", () => {
  const seed = [cat("Paycheck", "income"), cat("Rent", "bills"), cat("Netflix", "bills"), cat("Internet", "bills"), cat("Fund", "savings"), cat("Groceries", "spending"), cat("Dining", "spending"), cat("Fuel", "spending"), cat("Hobby", "spending")];
  const amounts = (o: Record<string, bigint>) => Object.entries(o).map(([categoryId, cents]) => ({ categoryId, cents }));

  it("[seed] October: 46149 came from balances", () => {
    const s = buildSankey(amounts({ Paycheck: 250000n, Rent: 180000n, Netflix: 1649n, Fund: 30000n, Groceries: 54500n, Dining: 20000n, Fuel: 5500n, Hobby: 0n }), -4500n, seed);
    expect(s.throughCents).toBe(296149n);
    expect(node(s, "from_balances")!.cents).toBe(46149n);
    expect(node(s, "left_over")).toBeUndefined();
    expect(["bucket:bills", "bucket:savings", "bucket:spending", "uncategorized"].map((id) => node(s, id)!.cents)).toEqual([181649n, 30000n, 80000n, 4500n]);
    expect(node(s, "category:Hobby")).toBeUndefined();
    expect(node(s, "bucket:spending")!.netCents).toBeNull();
  });

  it("[seed] September: 186452 left over", () => {
    const s = buildSankey(amounts({ Paycheck: 500000n, Rent: 180000n, Netflix: 1549n, Internet: 7999n, Fund: 50000n, Groceries: 40000n, Dining: 26000n, Fuel: 6000n, Hobby: 2000n }), 0n, seed);
    expect(node(s, "left_over")!.cents).toBe(186452n);
    expect(s.throughCents).toBe(500000n);
    expect(node(s, "uncategorized")).toBeUndefined();
  });

  it("puts a refund on the other side and keeps the bucket's net in its node", () => {
    // Income 1000; Groceries 300; Clothing −50: 1000 + 50 = 300 + 750.
    const s = buildSankey(amounts({ Pay: 1000n, Groceries: 300n, Clothing: -50n }), 0n, [cat("Pay", "income"), cat("Groceries", "spending"), cat("Clothing", "spending")]);
    expect(s.throughCents).toBe(1050n);
    expect(node(s, "left_over")!.cents).toBe(750n);
    expect(node(s, "bucket:spending")).toMatchObject({ cents: 300n, netCents: 250n });
    expect(node(s, "category:Clothing")).toMatchObject({ side: "in", label: "Clothing (refund)", cents: 50n });
    expect(inflow(s, "refunds")).toBe(50n);
  });

  it("draws reversed income, withdrawn savings and uncategorized income", () => {
    // In: 100 withdrawn + 40 uncategorized = 140. Out: 25 reversed; 115 left over.
    const s = buildSankey(amounts({ Pay: -25n, Fund: -100n }), 40n, [cat("Pay", "income"), cat("Fund", "savings")]);
    expect(node(s, "from_savings")!.cents).toBe(100n);
    expect(node(s, "uncategorized")).toMatchObject({ side: "in", label: "Uncategorized income", cents: 40n });
    expect(node(s, "income_reversals")!.cents).toBe(25n);
    expect(node(s, "left_over")!.cents).toBe(115n);
    expect(node(s, "bucket:savings")).toBeUndefined();
  });

  it("keeps the largest twelve of a bucket and sums the rest exactly", () => {
    // 15 categories of 100, 200 … 1500: the smallest three are 100 + 200 + 300.
    const cats = Array.from({ length: 15 }, (_, i) => cat(`S${String(i + 1).padStart(2, "0")}`, "spending"));
    const s = buildSankey(cats.map((c, i) => ({ categoryId: c.id, cents: BigInt((i + 1) * 100) })), 0n, cats);
    expect(node(s, "other:spending")).toMatchObject({ label: "Other (3)", cents: 600n, bucket: "spending" });
    expect(s.nodes.filter((n) => n.kind === "category")).toHaveLength(12);
    expect(node(s, "bucket:spending")!.cents).toBe(12000n);
    expect(node(s, "from_balances")!.cents).toBe(12000n);
  });

  it("is empty for an empty period", () => {
    expect(buildSankey([], 0n, [])).toEqual({ nodes: [], links: [], throughCents: 0n });
  });

  it("balances to the cent on random input, and loses no category", () => {
    let a = 7;
    const rnd = () => (a = (a * 48271) % 2147483647) / 2147483647;
    const buckets: Bucket[] = ["income", "bills", "savings", "spending"];
    for (let round = 0; round < 300; round++) {
      const cats = Array.from({ length: Math.floor(rnd() * 60) }, (_, i) => cat(`C${i}`, buckets[Math.floor(rnd() * 4)]!));
      const list = cats.map((c) => ({ categoryId: c.id, cents: BigInt(Math.floor((rnd() - 0.25) * 1e9)) }));
      const uncategorized = rnd() < 0.2 ? 0n : BigInt(Math.floor((rnd() - 0.5) * 1e8));
      const s = buildSankey(list, uncategorized, cats);
      // Worked out here on its own: money in is positive income and the negatives of the other buckets.
      let moneyIn = uncategorized > 0n ? uncategorized : 0n;
      let moneyOut = uncategorized < 0n ? -uncategorized : 0n;
      for (const [i, c] of cats.entries()) {
        const natural = c.bucket === "income" ? list[i]!.cents : -list[i]!.cents;
        if (natural > 0n) moneyIn += natural;
        else moneyOut -= natural;
      }
      const through = moneyIn > moneyOut ? moneyIn : moneyOut;
      expect(s.throughCents).toBe(through);
      expect(inflow(s, HUB_ID)).toBe(through);
      expect(outflow(s, HUB_ID)).toBe(through);
      expect((node(s, "left_over")?.cents ?? 0n) - (node(s, "from_balances")?.cents ?? 0n)).toBe(moneyIn - moneyOut);
      for (const b of ["bills", "savings", "spending"] as const) {
        const positive = cats.reduce((sum, c, i) => (c.bucket === b && list[i]!.cents > 0n ? sum + list[i]!.cents : sum), 0n);
        const net = cats.reduce((sum, c, i) => (c.bucket === b ? sum + list[i]!.cents : sum), 0n);
        const n = node(s, `bucket:${b}`);
        expect(n?.cents ?? 0n).toBe(positive);
        expect(outflow(s, `bucket:${b}`)).toBe(positive);
        if (n) expect(n.netCents ?? n.cents).toBe(net);
      }
    }
  });

  it("refuses a chart that does not balance, and a category it does not know", () => {
    const s = buildSankey(amounts({ Paycheck: 100n, Rent: 60n }), 0n, seed);
    expect(() => assertBalanced({ ...s, links: s.links.map((l) => (l.target === "category:Rent" ? { ...l, cents: 59n } : l)) })).toThrow(/does not balance/);
    expect(() => buildSankey([{ categoryId: "nope", cents: 1n }], 0n, seed)).toThrow(/no category/);
  });
});
