import { describe, expect, it } from "vitest";
import type { CashFlowReport, IncomeSpendingMonth, NetWorthPoint } from "@meridian/shared";
import { NET_WORTH_BANDS } from "@meridian/shared";
import type { ChartTheme } from "./EChart.js";
import { bandColor, bucketColor, incomeSpendingOption, monthlyAmountOption, netWorthOption, sankeyDepths, sankeyHeight, sankeyOption } from "./reportOptions.js";

const theme: ChartTheme = { ink: "#111", muted: "#777", line: "#ddd", accent: "#06c", bad: "#c00", warn: "#a60", panel: "#fff", dark: false };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the option type is a union of every series
type Series = Record<string, any>;
type Loose = { series: Series[]; tooltip: { formatter: (p: unknown) => string }; xAxis: { data: string[] }; legend?: unknown };
const loose = (o: unknown) => o as Loose;

describe("bars", () => {
  it("one series has no legend, and its label comes from the cents, not from the plotted number", () => {
    // 2^53 + 1 cents: a number cannot hold it.
    const o = loose(monthlyAmountOption({ months: ["2026-01"], cents: ["9007199254740993"], name: "<b>Food</b>", color: "#123456", theme }));
    expect(o.legend).toBeUndefined();
    expect(o.tooltip.formatter([{ seriesIndex: 0, dataIndex: 0, marker: "" }])).toBe("Jan 2026<br/>&lt;b&gt;Food&lt;/b&gt;: <strong>$90,071,992,547,409.93</strong>");
  });

  it("income stands beside bills and spending, which are stacked; a part month says so", () => {
    const m = (month: string, partial: boolean) => ({ month, partial, incomeCents: "500000", billsCents: "200000", spendingCents: "100000" }) as IncomeSpendingMonth;
    const o = loose(incomeSpendingOption([m("2026-01", false), m("2026-02", true)], theme));
    expect(o.xAxis.data).toEqual(["Jan 2026", "Feb 2026 (part)"]);
    expect(o.series.map((s) => [s.name, s.stack, s.data])).toEqual([
      ["Income", "in", [5000, 5000]],
      ["Bills", "out", [2000, 2000]],
      ["Spending", "out", [1000, 1000]],
    ]);
    expect(o.legend).toBeDefined();
  });
});

describe("the axis of small amounts (Phase 6 review, REP-1)", () => {
  it("has no step under a dollar, so that no label comes twice", () => {
    // Without it a chart of 0 to 1 has ticks at 0, 0.2, 0.4, 0.6, 0.8 and 1: $0, $0, $0, $1, $1, $1.
    const o = monthlyAmountOption({ months: ["2026-01"], cents: ["100"], name: "x", color: "#123456", theme }) as unknown as { yAxis: { minInterval: number } };
    expect(o.yAxis.minInterval).toBe(1);
  });
});

describe("net worth", () => {
  it("leaves out a band that is zero throughout and keeps the others' colours", () => {
    // Cash 100.00, retirement 300.00, credit -50.00: 350.00.
    const cents = (band: string) => ({ [NET_WORTH_BANDS[0]]: "10000", [NET_WORTH_BANDS[2]]: "30000", [NET_WORTH_BANDS[NET_WORTH_BANDS.length - 1]!]: "-5000" })[band] ?? "0";
    const p = { date: "2026-01-31", isToday: false, bands: NET_WORTH_BANDS.map((band) => ({ band, cents: cents(band) })), netWorthCents: "35000", startedAccounts: [], endedAccounts: [] } as NetWorthPoint;
    const o = loose(netWorthOption([p], theme));
    expect(o.series.map((s) => [s.type, s.data])).toEqual([
      ["bar", [100]],
      ["bar", [300]],
      ["bar", [-50]],
      ["line", [350]],
    ]);
    expect(o.series.slice(0, 3).map((s) => s.itemStyle.color)).toEqual([NET_WORTH_BANDS[0], NET_WORTH_BANDS[2], NET_WORTH_BANDS[NET_WORTH_BANDS.length - 1]!].map((b) => bandColor(b, theme)));
  });

  it("every band has its own colour", () => {
    expect(new Set(NET_WORTH_BANDS.map((b) => bandColor(b, theme))).size).toBe(NET_WORTH_BANDS.length);
  });
});

describe("the Sankey", () => {
  const n = (id: string, side: "in" | "hub" | "out", over: Partial<CashFlowReport["nodes"][number]> = {}) => ({ id, kind: "category", label: id, bucket: null, categoryId: null, side, cents: "100", netCents: null, ...over }) as CashFlowReport["nodes"][number];
  // Two categories with the same name; refunds feed the hub through their group.
  const report: Pick<CashFlowReport, "nodes" | "links"> = {
    nodes: [n("refund:a", "in"), n("refunds", "in"), n("salary", "in", { label: "Pay <i>x</i>", bucket: "income" }), n("hub", "hub", { kind: "hub" }), n("bucket:spending", "out", { bucket: "spending", cents: "900", netCents: "800" }), n("cat:1", "out", { label: "Food" }), n("cat:2", "out", { label: "Food" })],
    links: [
      { source: "refund:a", target: "refunds", cents: "100" },
      { source: "refunds", target: "hub", cents: "100" },
      { source: "salary", target: "hub", cents: "800" },
      { source: "hub", target: "bucket:spending", cents: "900" },
      { source: "bucket:spending", target: "cat:1", cents: "450" },
      { source: "bucket:spending", target: "cat:2", cents: "450" },
    ],
  };

  it("puts what feeds the hub next to it, on either side", () => {
    expect(Object.fromEntries(sankeyDepths(report))).toEqual({ "refund:a": 0, refunds: 1, salary: 1, hub: 2, "bucket:spending": 3, "cat:1": 4, "cat:2": 4 });
    const simple = { nodes: report.nodes.slice(2), links: report.links.slice(2) };
    expect(sankeyDepths(simple).get("salary")).toBe(0);
    expect(sankeyDepths(simple).get("hub")).toBe(1);
  });

  it("nodes are keyed by id, so two categories of one name stay two", () => {
    const s = loose(sankeyOption(report, theme)).series[0]!;
    expect(s.data.map((d: { name: string }) => d.name)).toEqual(report.nodes.map((x) => x.id));
    expect(s.label.formatter({ name: "cat:2" })).toBe("Food  $1.00");
    expect(s.label.formatter({ name: "bucket:spending" })).toBe("bucket:spending  $9.00 (net $8.00)");
    expect(s.links[3]).toMatchObject({ value: 9, lineStyle: { color: bucketColor("spending", theme) } });
  });

  it("escapes names in tooltips and takes amounts from the cents", () => {
    const f = loose(sankeyOption(report, theme)).tooltip.formatter;
    expect(f({ dataType: "node", data: { name: "salary" } })).toBe("Pay &lt;i&gt;x&lt;/i&gt;: <strong>$1.00</strong>");
    expect(f({ dataType: "edge", data: { source: "salary", target: "hub" } })).toBe("Pay &lt;i&gt;x&lt;/i&gt; → hub: <strong>$8.00</strong>");
    expect(f({ dataType: "node", data: { name: "gone" } })).toBe("");
  });

  it("grows with its fullest column, within limits", () => {
    expect(sankeyHeight(report)).toBe(320);
    expect(sankeyHeight({ nodes: Array.from({ length: 20 }, (_, i) => n(`c${i}`, "out")), links: [] })).toBe(640);
    expect(sankeyHeight({ nodes: Array.from({ length: 99 }, (_, i) => n(`c${i}`, "out")), links: [] })).toBe(1100);
  });
});
