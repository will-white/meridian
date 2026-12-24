import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BUCKET_NAMES, type Bucket, type CategoryView, type SpendingReport, type SpendingRow } from "@meridian/shared";
import { bucketColor, monthlyAmountOption } from "../../components/charts/reportOptions.js";
import { EChart, useChartTheme } from "../../components/charts/EChart.js";
import { DrillPanel } from "../../components/plan/DrillPanel.js";
import { ReportFilters, reportParams, useReport, useReportFilters } from "../../components/reports/ReportFilters.js";
import { MonthTable } from "../../components/reports/MonthTable.js";
import { ReportNotes, Stats } from "../../components/reports/ReportNotes.js";
import { Badge, Card, Empty, LoadErrors } from "../../components/ui.js";
import { api } from "../../lib/api.js";
import { money } from "../../lib/format.js";
import { changeText, percentText, rangeText, spendingDrill } from "../../lib/reports.js";

const CHOICES = ["bills", "spending", "savings"] as const satisfies readonly Bucket[];
const keyOf = (r: SpendingRow): string => r.id ?? r.kind;

/** Spending by category or payee (§1.3): against the period before and a year ago; a row opens the transactions behind it. */
export function SpendingReportPage() {
  const { filters, today, params: url, set } = useReportFilters("this_month");
  const groupBy = url.get("groupBy") === "payee" ? "payee" : "category";
  const asked = (url.get("buckets") ?? "").split(",");
  const chosen = CHOICES.filter((b) => asked.includes(b));
  const buckets: readonly Bucket[] = chosen.length > 0 ? chosen : ["bills", "spending"];
  const params = reportParams(filters, today, { groupBy, buckets: buckets.join(",") });
  const report = useReport<SpendingReport>("spending", params);
  const categories = useQuery({ queryKey: ["categories"], queryFn: () => api<CategoryView[]>("/categories") });
  const bucketOf = useMemo(() => new Map((categories.data ?? []).map((c) => [c.id, c.bucket])), [categories.data]);
  const [open, setOpen] = useState<string | null>(null);
  // The list opens under a table that can be longer than the window.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open !== null) panel.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const theme = useChartTheme();
  const r = report.data;

  const selected = open === "uncategorized" ? "uncategorized" : (r?.rows.find((x) => keyOf(x) === open) ?? null);
  const selectedRow = selected === "uncategorized" ? null : selected;
  const color = selectedRow?.bucket ? bucketColor(selectedRow.bucket, theme) : theme.accent;
  const title = selectedRow?.name ?? "Total";
  const option = useMemo(
    () => (r && r.months.length > 1 ? monthlyAmountOption({ months: r.months, cents: (selectedRow ?? r.total).monthCents, name: title, color, theme }) : null),
    [r, selectedRow, title, color, theme],
  );
  const largest = r?.rows.reduce((max, x) => (BigInt(x.amountCents) > max ? BigInt(x.amountCents) : max), 0n) ?? 0n;
  const toggleBucket = (b: Bucket, on: boolean) => {
    const next = CHOICES.filter((x) => (x === b ? on : buckets.includes(x)));
    if (next.length > 0) set({ buckets: next.join(",") });
  };
  const toggle = (key: string) => setOpen(open === key ? null : key);

  return (
    <>
      <ReportFilters name="spending" filters={filters} params={params} set={set} />
      <div className="row wrap filters">
        <select value={groupBy} onChange={(e) => (setOpen(null), set({ groupBy: e.target.value === "payee" ? "payee" : null }))} aria-label="Group by">
          <option value="category">By category</option>
          <option value="payee">By payee</option>
        </select>
        {CHOICES.map((b) => (
          <label key={b} className="inline">
            <input type="checkbox" checked={buckets.includes(b)} disabled={buckets.length === 1 && buckets.includes(b)} onChange={(e) => toggleBucket(b, e.target.checked)} /> {BUCKET_NAMES[b]}
          </label>
        ))}
      </div>
      <LoadErrors of={[report, categories]} />
      {report.isPending && <p className="muted">Loading the report…</p>}
      {r && (
        <Card>
          <ReportNotes meta={r.meta} />
          <Stats
            items={[
              { label: "Total", value: money(r.total.amountCents) },
              { label: "Change", value: changeText(r.total), note: `${money(r.total.changeCents)} against ${rangeText(r.meta.windows.previous)}` },
              { label: "On the year before", value: changeText({ changeBp: r.total.yearAgoChangeBp, previousCents: r.total.yearAgoCents, basisCents: r.total.basisCents }), note: `${money(r.total.yearAgoChangeCents)} against ${rangeText(r.meta.windows.yearAgo)}` },
            ]}
          />
          {r.meta.windows.partial && <p className="muted small">The period is not over: the changes compare {rangeText(r.meta.windows.basis)} only.</p>}
          {option && (
            <>
              <h2>{title} by month</h2>
              <EChart option={option} height={220} label={`${title} by month; the figures are in the table under it`} />
              <MonthTable label={title} months={r.months} cents={(selectedRow ?? r.total).monthCents} />
            </>
          )}
          {r.rows.length === 0 && r.uncategorized.count === 0 ? (
            <Empty>Nothing was spent in this period.</Empty>
          ) : (
            <div className="scroll">
              <table className="table small report-table">
                <thead>
                  <tr>
                    <th>{groupBy === "payee" ? "Payee" : "Category"}</th>
                    <th className="report-bar-cell" aria-hidden="true" />
                    <th className="num">Amount</th>
                    <th className="num">Share</th>
                    <th className="num">Before</th>
                    <th className="num">Change</th>
                    <th className="num">Year ago</th>
                    <th className="num">Change</th>
                  </tr>
                </thead>
                <tbody>
                  {r.rows.map((x) => (
                    <tr key={keyOf(x)} className={open === keyOf(x) ? "selected" : ""}>
                      <td>
                        <button type="button" className="link" onClick={() => toggle(keyOf(x))} aria-expanded={open === keyOf(x)}>
                          {x.name}
                        </button>
                        {x.hidden && <Badge>hidden</Badge>}
                        {x.groupName !== null && <div className="muted">{x.groupName}</div>}
                      </td>
                      <td className="report-bar-cell" aria-hidden="true">
                        {largest > 0n && BigInt(x.amountCents) > 0n && <span className="report-bar" style={{ width: `${Number((BigInt(x.amountCents) * 1000n) / largest) / 10}%`, background: x.bucket ? bucketColor(x.bucket, theme) : theme.accent }} />}
                      </td>
                      <td className="num nowrap">{money(x.amountCents)}</td>
                      <td className="num">{percentText(x.shareBp)}</td>
                      <td className="num nowrap">{money(x.previousCents)}</td>
                      <td className="num nowrap" title={money(x.changeCents)}>
                        {changeText(x)}
                      </td>
                      <td className="num nowrap">{money(x.yearAgoCents)}</td>
                      <td className="num nowrap" title={money(x.yearAgoChangeCents)}>
                        {changeText({ changeBp: x.yearAgoChangeBp, previousCents: x.yearAgoCents, basisCents: x.basisCents })}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Total</td>
                    <td className="report-bar-cell" aria-hidden="true" />
                    <td className="num nowrap">{money(r.total.amountCents)}</td>
                    <td />
                    <td className="num nowrap">{money(r.total.previousCents)}</td>
                    <td className="num nowrap">{changeText(r.total)}</td>
                    <td className="num nowrap">{money(r.total.yearAgoCents)}</td>
                    <td className="num nowrap">{changeText({ changeBp: r.total.yearAgoChangeBp, previousCents: r.total.yearAgoCents, basisCents: r.total.basisCents })}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
          {r.uncategorized.count > 0 && (
            <p className="small">
              Not in the total:{" "}
              <button type="button" className="link" onClick={() => toggle("uncategorized")} aria-expanded={open === "uncategorized"}>
                {r.uncategorized.count} uncategorized transaction{r.uncategorized.count === 1 ? "" : "s"}
              </button>{" "}
              ({money(r.uncategorized.outflowCents)} out, {money(r.uncategorized.inflowCents)} in).
            </p>
          )}
        </Card>
      )}
      {r && selected !== null && (
        <div ref={panel} className="report-drill">
          <DrillPanel target={spendingDrill(r, selected, bucketOf)} title={`${selected === "uncategorized" ? "Uncategorized" : selected.name} · ${rangeText(r.meta)}`} categories={[]} canEdit={false} onClose={() => setOpen(null)} />
        </div>
      )}
    </>
  );
}
