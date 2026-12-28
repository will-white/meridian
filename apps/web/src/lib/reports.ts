import { addMonths, isInputDate, monthEnd, monthKey, monthStart, UuidList, type Bucket, type SpendingReport, type SpendingRow } from "@meridian/shared";
import type { ReportDrill } from "../components/plan/DrillPanel.js";
import { shortDate } from "./format.js";

/** Pure helpers of the report pages: the filters in the URL, their query, and the texts beside a figure. */

export const REPORT_PRESETS = [
  ["this_month", "This month"],
  ["last_month", "Last month"],
  ["this_year", "This year"],
  ["last_12_months", "Last 12 months"],
] as const;
export type ReportPreset = (typeof REPORT_PRESETS)[number][0];

/** The dates of a preset. The last 12 months are calendar months and end with this one. */
export function presetRange(preset: ReportPreset, today: string): { from: string; to: string } {
  const month = monthKey(today);
  switch (preset) {
    case "this_month":
      return { from: monthStart(month), to: monthEnd(month) };
    case "last_month":
      return { from: monthStart(addMonths(month, -1)), to: monthEnd(addMonths(month, -1)) };
    case "this_year":
      return { from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31` };
    case "last_12_months":
      return { from: monthStart(addMonths(month, -11)), to: monthEnd(month) };
  }
}

export interface ReportFilters {
  period: ReportPreset | "custom";
  from: string;
  to: string;
  accountIds: string[];
  tagIds: string[];
}

const ids = (raw: string | null): string[] => {
  const parsed = UuidList.safeParse(raw ?? "");
  return parsed.success ? parsed.data : [];
};

/**
 * The filters of the URL: `?period=` names a preset, `?from=&to=` is a custom range; without
 * either (or with something that is neither) the report's own preset applies. A preset is kept by
 * name, so a bookmark of "This month" follows the calendar.
 */
export function readReportFilters(params: URLSearchParams, today: string, fallback: ReportPreset): ReportFilters {
  const lists = { accountIds: ids(params.get("accountIds")), tagIds: ids(params.get("tagIds")) };
  const [from, to] = [params.get("from") ?? "", params.get("to") ?? ""];
  if (isInputDate(from) && isInputDate(to)) return { period: "custom", from, to, ...lists };
  const preset = REPORT_PRESETS.find(([key]) => key === params.get("period"))?.[0] ?? fallback;
  return { period: preset, ...presetRange(preset, today), ...lists };
}

/** The search of a tab's link: the shared filters go along, what belongs to one report stays behind. */
export function sharedSearch(params: URLSearchParams): string {
  const next = new URLSearchParams();
  for (const key of ["period", "from", "to", "accountIds", "tagIds"]) {
    const value = params.get(key);
    if (value) next.set(key, value);
  }
  const s = next.toString();
  return s ? `?${s}` : "";
}

export type ReportParams = Record<string, string | undefined>;

/** The API's query: dates, not a preset's name. The page and its CSV link send the same one. */
export function reportParams(f: ReportFilters, today: string, extra: ReportParams = {}): ReportParams {
  return { from: f.from, to: f.to, accountIds: f.accountIds.join(",") || undefined, tagIds: f.tagIds.join(",") || undefined, today, ...extra };
}

/** 4729 basis points → "47.3%"; "—" for null. Rounded half away from zero on the tenth, in integers. */
export function percentText(bp: number | null, signed = false): string {
  if (bp === null) return "—";
  const tenths = Math.floor((Math.abs(bp) + 5) / 10);
  const sign = bp < 0 && tenths > 0 ? "-" : signed && tenths > 0 ? "+" : "";
  return `${sign}${Math.floor(tenths / 10).toLocaleString("en-US")}.${tenths % 10}%`;
}

/** The change column: a percentage, or what stands for it when the period before had no amount to compare with. */
export function changeText(row: { changeBp: number | null; previousCents: string; basisCents: string }): string {
  if (row.changeBp !== null) return percentText(row.changeBp, true);
  return row.previousCents === "0" && BigInt(row.basisCents) > 0n ? "new" : "n/a";
}

export function rangeText(r: { from: string; to: string }): string {
  return r.from === r.to ? shortDate(r.from) : `${shortDate(r.from)} to ${shortDate(r.to)}`;
}

/** The days of a month a report counts: a month at the edge of the period has only those inside it. */
export function monthWithin(month: string, r: { from: string; to: string }): { from: string; to: string } {
  const [first, last] = [monthStart(month), monthEnd(month)];
  return { from: first < r.from ? r.from : first, to: last > r.to ? r.to : last };
}

/** The rows behind a spending figure: the register query with the report's own filters, in the plan's scope. */
export function spendingDrill(report: SpendingReport, row: SpendingRow | "uncategorized", categoryBuckets: ReadonlyMap<string, Bucket>): ReportDrill {
  const { meta, buckets } = report;
  const base: Record<string, string | boolean> = {
    from: meta.from,
    to: meta.to,
    planScope: true,
    ...(meta.accounts.length > 0 ? { accountIds: meta.accounts.map((a) => a.id).join(",") } : {}),
    ...(meta.tags.length > 0 ? { tagIds: meta.tags.map((t) => t.id).join(",") } : {}),
  };
  if (row === "uncategorized") return { kind: "report", params: { ...base, uncategorized: true }, counts: (c) => c === null, direction: "signed" };
  if (row.kind === "goal_transfers") return { kind: "report", params: { ...base, goalTransfers: true }, counts: () => true, direction: "outflow" };
  if (row.kind === "category") {
    const params = row.goalId !== null ? { ...base, goalId: row.goalId } : { ...base, categoryId: row.id!, transfers: "exclude" };
    return { kind: "report", params, counts: (c) => c === row.id, direction: "outflow" };
  }
  return {
    kind: "report",
    params: { ...base, payeeId: row.id ?? "none", buckets: buckets.join(",") },
    counts: (c) => c !== null && buckets.includes(categoryBuckets.get(c) ?? "income"),
    direction: "outflow",
  };
}
