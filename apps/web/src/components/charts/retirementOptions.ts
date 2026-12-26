import { deflateYearTable, type FanSeries, type PlanBucket, type YearTable } from "@meridian/shared";
import type { LineSeriesOption } from "echarts/charts";
import { escapeHtml, money } from "../../lib/format.js";
import { BUCKETS, ageLabel, agePhrase, aliveIn, bucketLabel, chartText, percentText, type AgedPerson } from "../../lib/retirementFormat.js";
import { axisMoney, centsToDollars, seriesColor } from "./chartOptions.js";
import type { ChartTheme, EChartOption } from "./EChart.js";

/** How strongly the fan's bands are filled: 10th to 90th percentile, and 25th to 75th. */
export const BAND_OPACITY = { outer: 0.15, inner: 0.3 } as const;

/**
 * Pure option builders for the retirement pages (strategies-outputs-web §5.7), built from what
 * EChart.tsx already registers (line series, grid, tooltip, mark lines): no new ECharts module.
 * Cents stay strings for every label and tooltip; the only numbers are the plotted y values, a
 * display conversion (`centsToDollars`) that is never fed back into money math. Band differences
 * are taken in cents with BigInt before that conversion. Every name in a tooltip goes through
 * `escapeHtml`; every name drawn on the canvas through `chartText`.
 *
 * The design has no gauge and no ending-wealth histogram: the success rate is a large stat
 * (`summaryView` in lib/retirementSummary.ts) and the first failures a bar list. The year table's
 * stacked areas (`yearAreaOption`) show the ending balances or the withdrawals by bucket.
 */

export interface FanBands {
  p10: string[];
  p25: string[];
  p50: string[];
  p75: string[];
  p90: string[];
}

export interface FanChartInput {
  /** x categories: ages ("67" or "67 / 65"), or years with `axis: "year"`. */
  labels: string[];
  years: number[];
  /** Cents, one per x category. */
  bands: FanBands;
  /** The selected path, cents. */
  overlay?: { name: string; points: string[] };
  markers?: Array<{ index: number; label: string }>;
  /** The share of all paths still funded at the end of each year, basis points. */
  fundedBp?: number[];
  /** What `labels` hold; ages by default (§5.5 item 3: "the x axis is the first person's age"). */
  axis?: "age" | "year";
  theme: ChartTheme;
}

interface TooltipParam {
  dataIndex?: number;
}

function isTooltipParam(p: unknown): p is TooltipParam {
  return typeof p === "object" && p !== null;
}

/** `b − a` in cents, never below 0 (a band whose order is broken is drawn flat; the tooltip keeps the true strings). */
function gap(a: string, b: string): number {
  const d = BigInt(b) - BigInt(a);
  return d > 0n ? centsToDollars(d.toString()) : 0;
}

const PERCENTILE_ROWS = [
  ["90th", "p90"],
  ["75th", "p75"],
  ["Median", "p50"],
  ["25th", "p25"],
  ["10th", "p10"],
] as const;

/** The fan's tooltip header: "Age 67 (2029)" by age, "2029 (age 67)" by year. */
function fanHeader(input: FanChartInput, i: number): string {
  const label = input.labels[i] ?? "";
  const year = input.years[i];
  if (input.axis === "year") return year === undefined ? label : `${year}`;
  return year === undefined ? agePhrase(label) : `${agePhrase(label)} (${year})`;
}

/**
 * The fan chart (§5.7): 10th to 90th and 25th to 75th percentile bands as stacked differences over
 * an invisible 10th-percentile base, the median line on top carrying the markers as vertical mark
 * lines, and the selected path as a thin dashed line. Series, in order: 0 base (`p10`, stacked,
 * invisible, silent); 1 `p25 − p10`; 2 `p50 − p25`; 3 `p75 − p50`; 4 `p90 − p75` (stacked areas in
 * the accent colour at 0.15, 0.30, 0.30, 0.15); 5 the median (unstacked, width 3); 6 the overlay.
 */
export function fanChartOption(input: FanChartInput): EChartOption {
  const { bands, theme } = input;
  const n = input.labels.length;
  const at = (series: readonly string[], i: number) => series[i] ?? "0";
  const diff = (lo: readonly string[], hi: readonly string[]) => Array.from({ length: n }, (_, i) => gap(at(lo, i), at(hi, i)));
  const band = (name: string, data: number[], opacity: number) => ({
    name,
    type: "line" as const,
    stack: "fan",
    data,
    showSymbol: false,
    silent: true,
    lineStyle: { width: 0, opacity: 0 },
    areaStyle: { color: theme.accent, opacity },
    emphasis: { disabled: true },
    z: 1,
  });
  const markers = (input.markers ?? []).filter((m) => Number.isInteger(m.index) && m.index >= 0 && m.index < n);
  const series: LineSeriesOption[] = [
    {
      name: "10th percentile",
      type: "line" as const,
      stack: "fan",
      data: Array.from({ length: n }, (_, i) => centsToDollars(at(bands.p10, i))),
      showSymbol: false,
      silent: true,
      lineStyle: { width: 0, opacity: 0 },
      emphasis: { disabled: true },
      z: 1,
    },
    band("10th to 25th", diff(bands.p10, bands.p25), BAND_OPACITY.outer),
    band("25th to median", diff(bands.p25, bands.p50), BAND_OPACITY.inner),
    band("median to 75th", diff(bands.p50, bands.p75), BAND_OPACITY.inner),
    band("75th to 90th", diff(bands.p75, bands.p90), BAND_OPACITY.outer),
    {
      name: "Median",
      type: "line" as const,
      data: Array.from({ length: n }, (_, i) => centsToDollars(at(bands.p50, i))),
      showSymbol: false,
      lineStyle: { width: 3, color: theme.accent },
      itemStyle: { color: theme.accent },
      z: 3,
      markLine: {
        silent: true,
        symbol: "none",
        lineStyle: { color: theme.muted, type: "dashed" as const, width: 1 },
        label: { show: true, position: "end" as const, color: theme.muted },
        // Every other label sits higher, so those of neighbouring years do not meet.
        data: markers.map((m, i) => ({ xAxis: m.index, name: chartText(m.label), label: { formatter: chartText(m.label), ...(i % 2 === 1 ? { distance: 18 } : {}) } })),
      },
    },
  ];
  const overlay = input.overlay;
  if (overlay !== undefined) {
    series.push({
      name: chartText(overlay.name),
      type: "line" as const,
      data: overlay.points.slice(0, n).map(centsToDollars),
      showSymbol: false,
      lineStyle: { width: 1.5, color: theme.ink, type: "dashed" as const },
      itemStyle: { color: theme.ink },
      z: 4,
    });
  }

  return {
    animation: false,
    textStyle: { color: theme.ink },
    grid: { left: 8, right: 16, top: markers.length > 1 ? 44 : 28, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      backgroundColor: theme.panel,
      borderColor: theme.line,
      textStyle: { color: theme.ink },
      axisPointer: { type: "line", lineStyle: { color: theme.muted } },
      formatter: (params: unknown): string => {
        const list = (Array.isArray(params) ? params : [params]).filter(isTooltipParam);
        const i = list[0]?.dataIndex;
        if (i === undefined || i < 0 || i >= n) return "";
        const lines = [escapeHtml(fanHeader(input, i))];
        for (const [label, key] of PERCENTILE_ROWS) lines.push(`${label}: ${money(bands[key][i] ?? null)}`);
        const point = overlay?.points[i];
        if (overlay !== undefined && point !== undefined) lines.push(`${escapeHtml(overlay.name)}: ${money(point)}`);
        const funded = input.fundedBp?.[i];
        if (funded !== undefined) lines.push(`${percentText(funded, 0)} of futures still funded ${input.axis === "year" ? "this year" : "at this age"}`);
        return lines.join("<br/>");
      },
    },
    xAxis: {
      type: "category",
      data: input.labels.map(chartText),
      boundaryGap: false,
      axisLine: { lineStyle: { color: theme.line } },
      axisTick: { show: false },
      axisLabel: { color: theme.muted, hideOverlap: true },
    },
    yAxis: {
      type: "value",
      min: 0,
      axisLabel: { color: theme.muted, formatter: (value: number) => axisMoney(value) },
      splitLine: { lineStyle: { color: theme.line } },
    },
    series,
  };
}

/** A marker of the fan by calendar year (`fanMarkers` in lib/retirement.ts). */
export interface YearMarker {
  year: number;
  label: string;
}

export interface FanChartRequest {
  view: "portfolio" | "spending";
  dollars: "today" | "nominal";
  axis?: "age" | "year";
  theme: ChartTheme;
  /** The selected path's stored or re-simulated table, drawn over the fan. */
  overlay?: { name: string; table: YearTable };
  markers?: readonly YearMarker[];
  /** The people as the run froze them, in the order of `FanSeries.ages`: an age after a person's last year is left out. */
  people?: readonly AgedPerson[];
}

export interface FanChartView {
  chart: FanChartInput;
  /** The unit the bands are in: the spending fan is stored in today's dollars only. */
  unit: "today" | "nominal";
  /** Set when later years were cut (`FanSeries.truncated`). */
  truncatedNote?: string;
}

/**
 * The chart input for a stored fan (§5.5 item 3): the portfolio bands in today's or nominal
 * dollars, or the funded-spending bands from the first drawdown year (today's dollars only); x by
 * the people's ages ("67 / 65") or by year; the funded share per year; markers placed by year
 * (several in one year are joined with " · "); and the selected path's ending totals (or its
 * funded spending, deflated with the shared bigint `deflateYearTable`) for the years both show.
 */
export function fanChartInput(fan: FanSeries, request: FanChartRequest): FanChartView {
  const from = request.view === "spending" ? fan.spendingFromIndex : 0;
  const years = fan.years.slice(from);
  const unit = request.view === "spending" ? "today" : request.dollars;
  const source = request.view === "spending" ? fan.spendingReal : unit === "today" ? fan.real : fan.nominal;
  const bands: FanBands = {
    p10: source.p10.slice(0, years.length),
    p25: source.p25.slice(0, years.length),
    p50: source.p50.slice(0, years.length),
    p75: source.p75.slice(0, years.length),
    p90: source.p90.slice(0, years.length),
  };
  const ages = years.map((year, i) =>
    ageLabel(
      fan.ages.map((person) => person[from + i] ?? 0),
      request.people?.map((p) => aliveIn(p, year)),
    ),
  );
  const axis = request.axis ?? "age";
  const chart: FanChartInput = {
    labels: axis === "year" ? years.map(String) : ages,
    years,
    bands,
    fundedBp: fan.fundedBp.slice(from, from + years.length),
    axis,
    theme: request.theme,
  };
  if (request.markers !== undefined) {
    const byIndex = new Map<number, string[]>();
    for (const m of request.markers) {
      const index = years.indexOf(m.year);
      if (index < 0) continue;
      const list = byIndex.get(index) ?? [];
      if (!list.includes(m.label)) list.push(m.label);
      byIndex.set(index, list);
    }
    chart.markers = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([index, labels]) => ({ index, label: labels.join(" · ") }));
  }
  if (request.overlay !== undefined) {
    const table = request.view === "spending" || unit === "today" ? deflateYearTable(request.overlay.table) : request.overlay.table;
    const byYear = new Map(table.rows.map((r) => [r.year, r]));
    const points: string[] = [];
    for (const year of years) {
      const row = byYear.get(year);
      if (row === undefined) break;
      points.push(request.view === "spending" ? row.spending.funded : unit === "today" ? row.ending.totalReal : row.ending.total);
    }
    chart.overlay = { name: request.overlay.name, points };
  }
  const view: FanChartView = { chart, unit };
  if (fan.truncated) view.truncatedNote = "Later ages are omitted: too few simulated lifetimes reach them.";
  return view;
}

export interface YearAreaRequest {
  table: YearTable;
  /** Ending balances by bucket, or the year's withdrawals by bucket. */
  measure: "balances" | "withdrawals";
  dollars: "today" | "nominal";
  theme: ChartTheme;
}

/**
 * The year table's stacked areas: one area per planner bucket (in `PlanBucket` order, a bucket that
 * is 0 in every year left out) over the table's calendar years, ending balances at each year's end
 * or the year's gross withdrawals (RMDs included), nominal or in today's dollars through the shared
 * bigint `deflateYearTable`. The tooltip lists each bucket and the total from the cents strings.
 */
export function yearAreaOption(request: YearAreaRequest): EChartOption {
  const { theme } = request;
  const table = request.dollars === "today" ? deflateYearTable(request.table) : request.table;
  const rows = table.rows;
  const years = rows.map((r) => r.year);
  const valueOf = (i: number, b: PlanBucket): string => {
    const row = rows[i]!;
    return request.measure === "balances" ? row.ending.byBucket[b] : row.withdrawals.byBucket[b];
  };
  const totalOf = (i: number): string => {
    const row = rows[i]!;
    if (request.measure === "withdrawals") return row.withdrawals.total;
    return request.dollars === "today" ? row.ending.totalReal : row.ending.total;
  };
  const shown = BUCKETS.filter((b) => rows.some((_, i) => BigInt(valueOf(i, b)) !== 0n));
  const series = shown.map((b, slot) => {
    const color = seriesColor(slot, theme);
    return {
      name: bucketLabel(b),
      type: "line" as const,
      stack: request.measure,
      data: rows.map((_, i) => centsToDollars(valueOf(i, b))),
      showSymbol: false,
      lineStyle: { width: 1, color },
      itemStyle: { color },
      areaStyle: { color, opacity: 0.55 },
      emphasis: { focus: "series" as const },
    };
  });
  return {
    animation: false,
    textStyle: { color: theme.ink },
    grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      backgroundColor: theme.panel,
      borderColor: theme.line,
      textStyle: { color: theme.ink },
      axisPointer: { type: "line", lineStyle: { color: theme.muted } },
      formatter: (params: unknown): string => {
        const list = (Array.isArray(params) ? params : [params]).filter(isTooltipParam);
        const i = list[0]?.dataIndex;
        if (i === undefined || i < 0 || i >= rows.length) return "";
        const row = rows[i]!;
        const head = `${row.year} (${agePhrase(ageLabel(row.ages, row.alive)).toLowerCase()})`;
        const lines = [escapeHtml(head)];
        for (const b of [...shown].reverse()) lines.push(`${escapeHtml(bucketLabel(b))}: ${money(valueOf(i, b))}`);
        lines.push(`${request.measure === "balances" ? "Total" : "Withdrawn"}: ${money(totalOf(i))}`);
        return lines.join("<br/>");
      },
    },
    xAxis: {
      type: "category",
      data: years.map(String),
      boundaryGap: false,
      axisLine: { lineStyle: { color: theme.line } },
      axisTick: { show: false },
      axisLabel: { color: theme.muted, hideOverlap: true },
    },
    yAxis: {
      type: "value",
      min: 0,
      axisLabel: { color: theme.muted, formatter: (value: number) => axisMoney(value) },
      splitLine: { lineStyle: { color: theme.line } },
    },
    series,
  };
}

export interface MedianLine {
  name: string;
  /** Position among the compared scenarios: a scenario keeps its colour when another has no run. */
  slot: number;
  /** The stored fan; its medians in today's dollars are drawn. */
  fan: Pick<FanSeries, "years" | "real">;
}

/** The calendar years any of the lines covers, ascending. */
export const medianYears = (lines: readonly MedianLine[]): number[] => [...new Set(lines.flatMap((l) => l.fan.years))].sort((a, b) => a - b);

/** A line's median in a year, or undefined where its fan has none. */
export function medianAt(line: MedianLine, year: number): string | undefined {
  const i = line.fan.years.indexOf(year);
  return i < 0 ? undefined : line.fan.real.p50[i];
}

/** The first earlier line with the same medians in the same years: one of the two then hides the other. */
export function sameLineAs(lines: readonly MedianLine[], at: number): MedianLine | undefined {
  const text = (l: MedianLine) => JSON.stringify([l.fan.years, l.fan.real.p50]);
  const own = text(lines[at]!);
  return lines.slice(0, at).find((l) => text(l) === own);
}

/**
 * The compared scenarios' median portfolios over the calendar years (optimizers.md §12), one line
 * each in the fixed categorical order, today's dollars. No bands: four fans on top of each other
 * would hide the medians, and each scenario's own page has its fan.
 */
export function medianLinesOption(lines: readonly MedianLine[], theme: ChartTheme): EChartOption {
  const years = medianYears(lines);
  return {
    animation: false,
    textStyle: { color: theme.ink },
    grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      backgroundColor: theme.panel,
      borderColor: theme.line,
      textStyle: { color: theme.ink },
      axisPointer: { type: "line", lineStyle: { color: theme.muted } },
      formatter: (params: unknown): string => {
        const i = (Array.isArray(params) ? params : [params]).find(isTooltipParam)?.dataIndex;
        const year = i === undefined ? undefined : years[i];
        if (year === undefined) return "";
        const rows = lines.flatMap((l) => {
          const cents = medianAt(l, year);
          return cents === undefined ? [] : [`<span style="color:${seriesColor(l.slot, theme)}">●</span> ${escapeHtml(l.name)}: ${money(cents)}`];
        });
        return [String(year), ...rows].join("<br/>");
      },
    },
    xAxis: { type: "category", data: years.map(String), boundaryGap: false, axisLine: { lineStyle: { color: theme.line } }, axisTick: { show: false }, axisLabel: { color: theme.muted, hideOverlap: true } },
    yAxis: { type: "value", min: 0, axisLabel: { color: theme.muted, formatter: (value: number) => axisMoney(value) }, splitLine: { lineStyle: { color: theme.line } } },
    series: lines.map((l) => ({
      name: chartText(l.name),
      type: "line" as const,
      data: years.map((y) => {
        const cents = medianAt(l, y);
        return cents === undefined ? null : centsToDollars(cents);
      }),
      showSymbol: false,
      lineStyle: { width: 2, color: seriesColor(l.slot, theme) },
      itemStyle: { color: seriesColor(l.slot, theme) },
      emphasis: { disabled: true },
    })),
  };
}

// ---- Studies (Phase 5 optimizers.md §12) ----

const percentAxis = (theme: ChartTheme) => ({
  type: "value" as const,
  scale: true,
  max: (v: { max: number }) => Math.min(100, Math.ceil(v.max + 1)),
  axisLabel: { color: theme.muted, formatter: (value: number) => `${Number(value.toFixed(1))}%` },
  splitLine: { lineStyle: { color: theme.line } },
});
const tooltipStyle = (theme: ChartTheme) => ({ backgroundColor: theme.panel, borderColor: theme.line, textStyle: { color: theme.ink } });

/** One value a solver tried: `x` and the percentages are for the axes only, the texts are what the tooltip says. */
export interface SolverPoint {
  x: number;
  label: string;
  successPct: number;
  success: string;
  /** How many futures it was tried on, when that differs along the curve. */
  paths?: string;
  ci?: [number, number];
}

export interface SolverCurveRequest {
  points: readonly SolverPoint[];
  targetPct: number;
  /** Values on a dollar axis, or one place per label. */
  axis: "dollars" | "labels";
  answer?: number | undefined;
  /** The plan's own amount, a second upright line. */
  plan?: number | undefined;
  band?: readonly [number, number] | undefined;
  theme: ChartTheme;
}

/** The futures funded at each value tried, with the target, the answer and what the paths cannot tell apart (§5.4, §5.5). */
export function solverCurveOption({ points, targetPct, axis, answer, plan, band, theme }: SolverCurveRequest): EChartOption {
  const color = seriesColor(0, theme);
  const at = (x: number) => (axis === "dollars" ? x : points.findIndex((p) => p.x === x));
  const upright = (x: number, line: { color: string; type: "solid" | "dashed" }) => ({ xAxis: at(x), label: { show: false }, lineStyle: { ...line, width: 1.5 } });
  const inside = points.map((p) => p.x).concat(answer ?? [], plan ?? [], band ?? []);
  const pad = Math.max(1, (Math.max(...inside) - Math.min(...inside)) * 0.04);
  // The target is always in view, on round percentages.
  const heights = points.flatMap((p) => [p.successPct, ...(p.ci ?? [])]).concat(targetPct);
  const [low, high] = [Math.min(...heights), Math.max(...heights)];
  const step = high - low <= 5 ? 1 : high - low <= 12 ? 2 : 5;
  const [floor, ceiling] = [Math.floor(low / step) * step, Math.min(100, Math.ceil(high / step) * step)];
  const ends = points.every((p) => p.ci !== undefined) ? ([0, 1] as const) : [];
  return {
    animation: false,
    textStyle: { color: theme.ink },
    grid: { left: 8, right: 16, top: 24, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      ...tooltipStyle(theme),
      axisPointer: { type: "line", lineStyle: { color: theme.muted } },
      formatter: (params: unknown): string => {
        const i = (Array.isArray(params) ? params : [params]).find(isTooltipParam)?.dataIndex;
        const p = i === undefined ? undefined : points[i];
        if (p === undefined) return "";
        return axis === "dollars" ? `${escapeHtml(p.label)} a year<br/><strong>${escapeHtml(p.success)}</strong> funded${p.paths === undefined ? "" : ` (${p.paths} paths)`}` : `<strong>${escapeHtml(p.success)}</strong> funded`;
      },
    },
    xAxis:
      axis === "dollars"
        ? { type: "value", min: Math.max(0, Math.min(...inside) - pad), max: Math.max(...inside) + pad, axisLine: { lineStyle: { color: theme.line } }, axisTick: { show: false }, splitLine: { show: false }, axisLabel: { color: theme.muted, showMinLabel: false, showMaxLabel: false, hideOverlap: true, formatter: (v: number) => axisMoney(v) } }
        : { type: "category", data: points.map((p) => chartText(p.label)), axisLine: { lineStyle: { color: theme.line } }, axisTick: { show: false }, axisLabel: { color: theme.muted, hideOverlap: true } },
    yAxis: { ...percentAxis(theme), min: floor, max: ceiling },
    series: [
      ...ends.map((end) => ({
        name: end === 0 ? "low" : "high",
        type: "line" as const,
        data: points.map((p) => (axis === "dollars" ? [p.x, p.ci![end]] : p.ci![end])),
        showSymbol: false,
        lineStyle: { width: 1, color: theme.muted, type: "dotted" as const },
        itemStyle: { color: theme.muted },
        emphasis: { disabled: true },
      })),
      {
        name: "funded",
        type: "line" as const,
        data: points.map((p) => (axis === "dollars" ? [p.x, p.successPct] : p.successPct)),
        symbol: "circle",
        symbolSize: 8,
        lineStyle: { width: 2, color },
        itemStyle: { color, borderColor: theme.panel, borderWidth: 1 },
        emphasis: { disabled: true },
        markLine: {
          silent: true,
          symbol: "none",
          data: [
            { yAxis: targetPct, label: { show: true, position: plan !== undefined && answer !== undefined && plan > answer ? ("insideStartTop" as const) : ("insideEndTop" as const), color: theme.ink, formatter: `target ${Number(targetPct.toFixed(1))}%` }, lineStyle: { color: theme.muted, type: "dashed" as const, width: 1.5 } },
            ...(plan === undefined || at(plan) < 0 ? [] : [upright(plan, { color: theme.muted, type: "dashed" })]),
            ...(answer === undefined || at(answer) < 0 ? [] : [upright(answer, { color: theme.ink, type: "solid" })]),
          ],
        },
        ...(band === undefined ? {} : { markArea: { silent: true, itemStyle: { color, opacity: BAND_OPACITY.outer }, data: [[{ xAxis: band[0] }, { xAxis: band[1] }]] as [[{ xAxis: number }, { xAxis: number }]] } }),
      },
    ],
  };
}

export interface ChangeBar {
  label: string;
  /** Points of success against the plan. */
  points: number;
  change: string;
  success: string;
}

/** One bar per change, to the left when fewer futures are funded than under the plan, largest first (§5.6). */
export function changeBarsOption(bars: readonly ChangeBar[], theme: ChartTheme): EChartOption {
  // The category axis counts from the bottom.
  const list = [...bars].reverse();
  // Each side is as long as it needs, with room for its labels.
  const [down, up] = [Math.max(0, ...list.map((b) => -b.points)), Math.max(0, ...list.map((b) => b.points))];
  const room = Math.max(0.5, (down + up) * 0.2);
  return {
    animation: false,
    textStyle: { color: theme.ink },
    grid: { left: 8, right: 16, top: 8, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      ...tooltipStyle(theme),
      axisPointer: { type: "none" },
      formatter: (params: unknown): string => {
        const i = (Array.isArray(params) ? params : [params]).find(isTooltipParam)?.dataIndex;
        const b = i === undefined ? undefined : list[i];
        return b === undefined ? "" : `${escapeHtml(b.label)}<br/><strong>${escapeHtml(b.success)}</strong> funded (${escapeHtml(b.change)})`;
      },
    },
    xAxis: { type: "value", min: -(down + room), max: up + room, axisLabel: { show: false }, splitLine: { show: false } },
    yAxis: { type: "category", data: list.map((b) => chartText(b.label)), axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: theme.ink, width: 110, overflow: "break" } },
    series: [
      {
        type: "bar",
        barWidth: 14,
        data: list.map((b) => ({
          value: b.points,
          itemStyle: { color: seriesColor(b.points < 0 ? 1 : 0, theme), borderRadius: b.points < 0 ? ([4, 0, 0, 4] as [number, number, number, number]) : ([0, 4, 4, 0] as [number, number, number, number]) },
          label: { show: true, position: b.points < 0 ? ("left" as const) : ("right" as const), color: theme.ink, formatter: () => chartText(b.change.replace(/ points?$/, "")) },
        })),
        emphasis: { disabled: true },
        markLine: { silent: true, symbol: "none", label: { show: false }, lineStyle: { color: theme.muted, type: "solid", width: 1 }, data: [{ xAxis: 0 }] },
      },
    ],
  };
}
