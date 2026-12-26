import type { Bucket, CashFlowReport, IncomeSpendingMonth, NetWorthBand, NetWorthPoint, SankeyNodeView } from "@meridian/shared";
import { NET_WORTH_BAND_NAMES, NET_WORTH_BANDS } from "@meridian/shared";
import { escapeHtml, money, shortDate } from "../../lib/format.js";
import { monthLabel } from "../../lib/plan.js";
import { axisMoney, centsToDollars, seriesColor } from "./chartOptions.js";
import type { ChartTheme, EChartOption } from "./EChart.js";

/**
 * Pure option builders for the reports (docs/design/phase-6/polish.md §1.10). As in chartOptions.ts,
 * cents stay strings for every label and the plotted numbers are a display conversion. Names come
 * from banks and files: they reach a tooltip, which is HTML, only through `escapeHtml`.
 */

/** A bucket's colour, the same in every report whatever else is shown. */
const BUCKET_SLOT: Record<Bucket, number> = { income: 0, bills: 1, savings: 2, spending: 3 };
export const bucketColor = (bucket: Bucket, theme: ChartTheme): string => seriesColor(BUCKET_SLOT[bucket], theme);
export const bandColor = (band: NetWorthBand, theme: ChartTheme): string => seriesColor(NET_WORTH_BANDS.indexOf(band), theme);

interface Series {
  name: string;
  color: string;
  cents: string[];
  /** Bars with the same stack stand on each other, the negative ones below zero. */
  stack?: string;
  line?: boolean;
}

interface TooltipParam {
  seriesIndex?: number;
  dataIndex?: number;
  marker?: string;
}
const isTooltipParam = (p: unknown): p is TooltipParam => typeof p === "object" && p !== null;

/** Bars (and lines) over a category axis; the tooltip lists every series that has an amount there. */
function barsOption(input: { labels: string[]; series: Series[]; theme: ChartTheme }): EChartOption {
  const { labels, series, theme } = input;
  const legend = series.length > 1;
  return {
    animation: false,
    textStyle: { color: theme.ink },
    grid: { left: 8, right: 16, top: 16, bottom: legend ? 48 : 8, containLabel: true },
    ...(legend ? { legend: { type: "scroll" as const, bottom: 0, textStyle: { color: theme.ink }, pageTextStyle: { color: theme.ink }, pageIconColor: theme.ink, pageIconInactiveColor: theme.muted, itemWidth: 14, itemHeight: 10 } } : {}),
    tooltip: {
      trigger: "axis",
      confine: true,
      backgroundColor: theme.panel,
      borderColor: theme.line,
      textStyle: { color: theme.ink },
      axisPointer: { type: "shadow" },
      formatter: (params: unknown): string => {
        const list = (Array.isArray(params) ? params : [params]).filter(isTooltipParam);
        const at = list[0]?.dataIndex;
        if (at === undefined) return "";
        const rows = list.flatMap((p) => {
          const s = p.seriesIndex === undefined ? undefined : series[p.seriesIndex];
          const cents = s?.cents[at];
          if (s === undefined || cents === undefined || (cents === "0" && series.length > 4)) return [];
          return [`${p.marker ?? ""}${escapeHtml(s.name)}: <strong>${money(cents)}</strong>`];
        });
        return [escapeHtml(labels[at] ?? ""), ...rows].join("<br/>");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      axisLine: { onZero: false, lineStyle: { color: theme.line } },
      axisTick: { show: false },
      axisLabel: { color: theme.muted, hideOverlap: true },
    },
    yAxis: { type: "value", minInterval: 1, axisLabel: { color: theme.muted, formatter: (value: number) => axisMoney(value) }, splitLine: { lineStyle: { color: theme.line } } },
    series: series.map((s) =>
      s.line
        ? { name: s.name, type: "line" as const, data: s.cents.map(centsToDollars), symbolSize: 6, showSymbol: labels.length <= 24, lineStyle: { width: 3, color: s.color }, itemStyle: { color: s.color }, z: 3 }
        : {
            name: s.name,
            type: "bar" as const,
            data: s.cents.map(centsToDollars),
            barMaxWidth: 28,
            ...(s.stack === undefined ? {} : { stack: s.stack }),
            // The gap between two fills is the surface showing through.
            itemStyle: { color: s.color, borderColor: theme.panel, borderWidth: s.stack === undefined ? 0 : 1 },
          },
    ),
  };
}

/** One amount per month: a report's total, or one of its rows. */
export function monthlyAmountOption(input: { months: string[]; cents: string[]; name: string; color: string; theme: ChartTheme }): EChartOption {
  return barsOption({ labels: input.months.map(monthLabel), series: [{ name: input.name, color: input.color, cents: input.cents }], theme: input.theme });
}

/** Income beside what was spent (bills and spending stacked), per month. The rate is a percentage: it is in the table, not on a second axis. */
export function incomeSpendingOption(months: readonly IncomeSpendingMonth[], theme: ChartTheme): EChartOption {
  return barsOption({
    labels: months.map((m) => `${monthLabel(m.month)}${m.partial ? " (part)" : ""}`),
    series: [
      { name: "Income", color: bucketColor("income", theme), cents: months.map((m) => m.incomeCents), stack: "in" },
      { name: "Bills", color: bucketColor("bills", theme), cents: months.map((m) => m.billsCents), stack: "out" },
      { name: "Spending", color: bucketColor("spending", theme), cents: months.map((m) => m.spendingCents), stack: "out" },
    ],
    theme,
  });
}

/** The bands stacked, what is owed below zero, and net worth as a line. A band that is zero throughout is left out; the others keep their colours. */
export function netWorthOption(points: readonly NetWorthPoint[], theme: ChartTheme): EChartOption {
  const bands = NET_WORTH_BANDS.map((band, i) => ({ band, cents: points.map((p) => p.bands[i]?.cents ?? "0") })).filter((b) => b.cents.some((c) => c !== "0"));
  return barsOption({
    labels: points.map((p) => (p.isToday ? `Today, ${shortDate(p.date)}` : shortDate(p.date))),
    series: [
      ...bands.map((b) => ({ name: NET_WORTH_BAND_NAMES[b.band], color: bandColor(b.band, theme), cents: b.cents, stack: "worth" })),
      { name: "Net worth", color: theme.ink, cents: points.map((p) => p.netWorthCents), line: true },
    ],
    theme,
  });
}

// ---- Sankey ----

function sankeyColor(n: Pick<SankeyNodeView, "bucket" | "kind">, theme: ChartTheme): string {
  if (n.bucket !== null) return bucketColor(n.bucket, theme);
  return n.kind === "hub" ? theme.accent : theme.muted;
}

/** The column of each node, counted from the left; `parent` is the node it is linked to on the hub's side. */
export function sankeyDepths(report: Pick<CashFlowReport, "nodes" | "links">): Map<string, number> {
  const toHub = new Set(report.links.filter((l) => l.target === "hub").map((l) => l.source));
  const fromHub = new Set(report.links.filter((l) => l.source === "hub").map((l) => l.target));
  const hub = report.nodes.some((n) => n.side === "in" && !toHub.has(n.id)) ? 2 : 1;
  return new Map(report.nodes.map((n) => [n.id, n.side === "hub" ? hub : n.side === "in" ? hub - (toHub.has(n.id) ? 1 : 2) : hub + (fromHub.has(n.id) ? 1 : 2)]));
}

/** Room for one label line per node in the fullest column. */
export function sankeyHeight(report: Pick<CashFlowReport, "nodes" | "links">): number {
  const perColumn = new Map<number, number>();
  for (const depth of sankeyDepths(report).values()) perColumn.set(depth, (perColumn.get(depth) ?? 0) + 1);
  return Math.min(1100, Math.max(320, Math.max(0, ...perColumn.values()) * 30 + 40));
}

export function sankeyOption(report: Pick<CashFlowReport, "nodes" | "links">, theme: ChartTheme): EChartOption {
  const byId = new Map(report.nodes.map((n) => [n.id, n]));
  const depths = sankeyDepths(report);
  const text = (n: SankeyNodeView): string => `${n.label}  ${money(n.cents)}${n.netCents === null ? "" : ` (net ${money(n.netCents)})`}`;
  return {
    animation: false,
    textStyle: { color: theme.ink },
    tooltip: {
      trigger: "item",
      confine: true,
      backgroundColor: theme.panel,
      borderColor: theme.line,
      textStyle: { color: theme.ink },
      formatter: (params: unknown): string => {
        const p = params as { dataType?: string; data?: { name?: string; source?: string; target?: string } };
        if (p.dataType === "edge") {
          const link = report.links.find((l) => l.source === p.data?.source && l.target === p.data?.target);
          if (!link) return "";
          return `${escapeHtml(byId.get(link.source)?.label ?? "")} → ${escapeHtml(byId.get(link.target)?.label ?? "")}: <strong>${money(link.cents)}</strong>`;
        }
        const n = byId.get(p.data?.name ?? "");
        if (!n) return "";
        return `${escapeHtml(n.label)}: <strong>${money(n.cents)}</strong>${n.netCents === null ? "" : `<br/>after refunds ${money(n.netCents)}, as on the plan page`}`;
      },
    },
    series: [
      {
        type: "sankey",
        // The nodes come sorted, group by group, so the links do not cross as they are.
        layoutIterations: 0,
        nodeAlign: "left",
        nodeWidth: 14,
        nodeGap: 16,
        left: 8,
        right: 230,
        top: 12,
        bottom: 12,
        draggable: false,
        emphasis: { focus: "adjacency" },
        label: {
          color: theme.ink,
          textBorderColor: theme.panel,
          textBorderWidth: 3,
          fontSize: 12,
          formatter: (p: { name?: string }) => {
            const n = byId.get(p.name ?? "");
            return n ? text(n) : "";
          },
        },
        lineStyle: { color: "source", opacity: theme.dark ? 0.35 : 0.25, curveness: 0.5 },
        data: report.nodes.map((n) => ({ name: n.id, depth: depths.get(n.id)!, itemStyle: { color: sankeyColor(n, theme), borderWidth: 0 } })),
        // A link takes the colour of its outer end: the bucket's, or the income's.
        links: report.links.map((l) => ({
          source: l.source,
          target: l.target,
          value: centsToDollars(l.cents),
          lineStyle: { color: sankeyColor(byId.get(l.source === "hub" ? l.target : l.source) ?? { bucket: null, kind: "other" }, theme) },
        })),
      },
    ],
  };
}
