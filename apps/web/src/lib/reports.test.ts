import { describe, expect, it } from "vitest";
import type { SpendingReport, SpendingRow, TransactionView } from "@meridian/shared";
import { drillAmount, drillTotal } from "../components/plan/DrillPanel.js";
import { changeText, monthWithin, percentText, presetRange, readReportFilters, reportParams, sharedSearch, spendingDrill } from "./reports.js";

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TODAY = "2026-03-14";

describe("report filters in the URL", () => {
  it("presets are whole calendar periods", () => {
    expect(presetRange("this_month", TODAY)).toEqual({ from: "2026-03-01", to: "2026-03-31" });
    expect(presetRange("last_month", TODAY)).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(presetRange("last_month", "2026-01-31")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(presetRange("this_year", TODAY)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    // Twelve months ending with March 2026: April 2025 is the first.
    expect(presetRange("last_12_months", TODAY)).toEqual({ from: "2025-04-01", to: "2026-03-31" });
  });

  it("custom dates win over a preset; what is not a date or an id is dropped", () => {
    const read = (s: string) => readReportFilters(new URLSearchParams(s), TODAY, "this_month");
    expect(read("")).toEqual({ period: "this_month", from: "2026-03-01", to: "2026-03-31", accountIds: [], tagIds: [] });
    expect(read("period=this_year").period).toBe("this_year");
    expect(read("period=this_year&from=2026-01-05&to=2026-01-09")).toMatchObject({ period: "custom", from: "2026-01-05", to: "2026-01-09" });
    expect(read("from=2026-02-31&to=2026-03-09").period).toBe("this_month");
    expect(read("period=nonsense").period).toBe("this_month");
    expect(read(`accountIds=${U(1)},${U(2)}&tagIds=x`)).toMatchObject({ accountIds: [U(1), U(2)], tagIds: [] });
  });

  it("a tab keeps period, accounts and tags and leaves the report's own choices behind", () => {
    expect(sharedSearch(new URLSearchParams(`period=this_year&groupBy=payee&buckets=bills&tagIds=${U(3)}`))).toBe(`?period=this_year&tagIds=${U(3)}`);
    expect(sharedSearch(new URLSearchParams("groupBy=payee"))).toBe("");
  });

  it("the API gets dates and today, and no empty list", () => {
    const f = readReportFilters(new URLSearchParams(`accountIds=${U(1)}`), TODAY, "last_month");
    expect(reportParams(f, TODAY, { groupBy: "payee" })).toEqual({ from: "2026-02-01", to: "2026-02-28", accountIds: U(1), tagIds: undefined, today: TODAY, groupBy: "payee" });
  });
});

describe("a month of a report", () => {
  it("has only its days inside the period", () => {
    const r = { from: "2026-01-15", to: "2026-03-10" };
    expect(monthWithin("2026-01", r)).toEqual({ from: "2026-01-15", to: "2026-01-31" });
    expect(monthWithin("2026-02", r)).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(monthWithin("2026-03", r)).toEqual({ from: "2026-03-01", to: "2026-03-10" });
  });
});

describe("percentages", () => {
  it("rounds basis points to a tenth in integers", () => {
    expect(percentText(4729)).toBe("47.3%");
    expect(percentText(4724)).toBe("47.2%");
    expect(percentText(-1005)).toBe("-10.1%");
    expect(percentText(1005, true)).toBe("+10.1%");
    expect(percentText(-4)).toBe("0.0%");
    expect(percentText(1234567, true)).toBe("+12,345.7%");
    expect(percentText(null)).toBe("—");
  });

  it("says new when there was nothing before, and n/a when there is no base to divide by", () => {
    expect(changeText({ changeBp: 500, previousCents: "100", basisCents: "105" })).toBe("+5.0%");
    expect(changeText({ changeBp: null, previousCents: "0", basisCents: "105" })).toBe("new");
    expect(changeText({ changeBp: null, previousCents: "0", basisCents: "0" })).toBe("n/a");
    expect(changeText({ changeBp: null, previousCents: "-300", basisCents: "105" })).toBe("n/a");
  });
});

describe("the rows behind a figure", () => {
  const report = {
    meta: { from: "2026-03-01", to: "2026-03-31", accounts: [{ id: U(1), name: "Visa" }], tags: [{ id: U(2), name: "trip" }] },
    buckets: ["bills", "spending"],
  } as unknown as SpendingReport;
  const row = (r: Partial<SpendingRow>) => ({ id: null, goalId: null, ...r }) as SpendingRow;
  const base = { from: "2026-03-01", to: "2026-03-31", planScope: true, accountIds: U(1), tagIds: U(2) };
  const bucketOf = new Map([
    [U(10), "spending" as const],
    [U(11), "income" as const],
  ]);

  it("asks the register with the report's own filters", () => {
    expect(spendingDrill(report, row({ kind: "category", id: U(10) }), bucketOf).params).toEqual({ ...base, categoryId: U(10), transfers: "exclude" });
    expect(spendingDrill(report, row({ kind: "category", id: U(10), goalId: U(20) }), bucketOf).params).toEqual({ ...base, goalId: U(20) });
    expect(spendingDrill(report, row({ kind: "payee", id: U(30) }), bucketOf).params).toEqual({ ...base, payeeId: U(30), buckets: "bills,spending" });
    expect(spendingDrill(report, row({ kind: "no_payee" }), bucketOf).params).toEqual({ ...base, payeeId: "none", buckets: "bills,spending" });
    expect(spendingDrill(report, row({ kind: "goal_transfers" }), bucketOf).params).toEqual({ ...base, goalTransfers: true });
    expect(spendingDrill(report, "uncategorized", bucketOf).params).toEqual({ ...base, uncategorized: true });
  });

  it("counts only the lines of a split row the figure counts", () => {
    // $100.00 out: $60.00 groceries, $25.00 with no category, $15.00 in an income category.
    const line = (categoryId: string | null, amountCents: string) => ({ id: U(90), categoryId, categoryName: null, amountCents, memo: null });
    const t = { amountCents: "-10000", categoryId: null, isTransfer: false, splits: [line(U(10), "-6000"), line(null, "-2500"), line(U(11), "-1500")] } as unknown as TransactionView;
    expect(drillAmount(spendingDrill(report, row({ kind: "payee", id: U(30) }), bucketOf), t)).toBe(-6000n);
    expect(drillAmount(spendingDrill(report, row({ kind: "category", id: U(10) }), bucketOf), t)).toBe(-6000n);
    expect(drillAmount(spendingDrill(report, "uncategorized", bucketOf), t)).toBe(-2500n);
    expect(drillAmount({ kind: "uncategorized", month: "2026-03" }, t)).toBe(-2500n);
    // A goal's figure: $50.00 moved into its account and $60.00 spent in its category make 110.00.
    const leg = { amountCents: "5000", categoryId: null, isTransfer: true, splits: [] } as unknown as TransactionView;
    expect(drillTotal(spendingDrill(report, row({ kind: "category", id: U(10), goalId: U(20) }), bucketOf), [t, leg])).toBe(11000n);
    expect(drillTotal(spendingDrill(report, "uncategorized", bucketOf), [t])).toBe(-2500n);
    expect(drillAmount(spendingDrill(report, "uncategorized", bucketOf), { ...t, splits: [] })).toBe(-10000n);
  });
});
