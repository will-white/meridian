import { useEffect, useMemo, useState } from "react";
import { BUCKET_NAMES, type CashFlowReport } from "@meridian/shared";
import { sankeyHeight, sankeyOption } from "../../components/charts/reportOptions.js";
import { EChart, useChartTheme } from "../../components/charts/EChart.js";
import { ReportFilters, reportParams, useReport, useReportFilters } from "../../components/reports/ReportFilters.js";
import { ReportNotes, Stats } from "../../components/reports/ReportNotes.js";
import { Badge, Card, Empty, LoadErrors } from "../../components/ui.js";
import { money } from "../../lib/format.js";

const PHONE = "(max-width: 640px)";

/** Whether the window is a phone's: there the table comes first and the wide chart is asked for. */
function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && (window.matchMedia?.(PHONE).matches ?? false));
  useEffect(() => {
    const media = window.matchMedia?.(PHONE);
    if (!media) return;
    const onChange = () => setPhone(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return phone;
}

/** Where the money came from and where it went (§1.5): a Sankey that balances to the cent, and every category in the table under it. */
export function CashFlowReportPage() {
  const { filters, today, set } = useReportFilters("this_month");
  const params = reportParams(filters, today);
  const report = useReport<CashFlowReport>("cash-flow", params);
  const theme = useChartTheme();
  const phone = useIsPhone();
  const [asked, setAsked] = useState(false);
  const r = report.data;
  const option = useMemo(() => (r ? sankeyOption(r, theme) : null), [r, theme]);
  const total = (side: "in" | "out") => (r ? r.nodes.filter((n) => n.side === side && r.links.some((l) => (side === "in" ? l.source === n.id && l.target === "hub" : l.target === n.id && l.source === "hub")) && n.kind !== "left_over" && n.kind !== "from_balances").reduce((s, n) => s + BigInt(n.cents), 0n).toString() : "0");
  const short = r?.leftOverCents.startsWith("-") ?? false;
  return (
    <>
      <ReportFilters name="cash-flow" filters={filters} params={params} set={set} />
      <LoadErrors of={[report]} />
      {report.isPending && <p className="muted">Loading the report…</p>}
      {r && option && (
        <Card>
          <ReportNotes meta={r.meta} />
          <Stats
            items={[
              { label: "Came in", value: money(total("in")) },
              { label: "Went out", value: money(total("out")), note: "savings included" },
              { label: short ? "From balances" : "Left over", value: money(short ? r.leftOverCents.slice(1) : r.leftOverCents) },
            ]}
          />
          {r.links.length === 0 ? (
            <Empty>No money moved in this period.</Empty>
          ) : (
            <>
              {phone && (
                <button type="button" className="secondary" onClick={() => setAsked(!asked)} aria-expanded={asked}>
                  {asked ? "Hide the chart" : "Show the chart"}
                </button>
              )}
              {(!phone || asked) && (
                <div className="report-sankey-scroll">
                  <div className="report-sankey">
                    <EChart key={sankeyHeight(r)} option={option} height={sankeyHeight(r)} label="Money in by source, then out to bills, savings and spending and their categories; the table below has the figures" />
                  </div>
                </div>
              )}
              <div className="scroll">
                <table className="table small report-table">
                  <thead>
                    <tr>
                      <th>Category</th>
                      <th>Bucket</th>
                      <th className="num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.categories.map((c) => (
                      <tr key={c.categoryId}>
                        <td>
                          {c.name}
                          {c.hidden && <Badge>hidden</Badge>}
                        </td>
                        <td>{BUCKET_NAMES[c.bucket]}</td>
                        <td className="num nowrap">{money(c.cents)}</td>
                      </tr>
                    ))}
                    {r.uncategorized.count > 0 && (
                      <tr>
                        <td>
                          Uncategorized ({r.uncategorized.count}): {money(r.uncategorized.outflowCents)} out, {money(r.uncategorized.inflowCents)} in
                        </td>
                        <td>—</td>
                        <td className="num nowrap">{money(r.uncategorized.cents)}</td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={2}>{short ? "From balances" : "Left over"}</td>
                      <td className="num nowrap">{money(short ? r.leftOverCents.slice(1) : r.leftOverCents)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <p className="muted small">
                Money is not marked by where it came from, so every source flows into one place and out of it again. A category with more refunds than purchases is negative here and stands on the left of the chart. The chart draws the twelve largest categories of a bucket; the table has them all.
              </p>
            </>
          )}
        </Card>
      )}
    </>
  );
}
