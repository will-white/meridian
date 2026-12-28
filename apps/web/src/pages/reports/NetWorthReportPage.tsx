import { useMemo } from "react";
import { NET_WORTH_BAND_NAMES, NET_WORTH_BANDS, type NetWorthReport } from "@meridian/shared";
import { netWorthOption } from "../../components/charts/reportOptions.js";
import { EChart, useChartTheme } from "../../components/charts/EChart.js";
import { ReportFilters, reportParams, useReport, useReportFilters } from "../../components/reports/ReportFilters.js";
import { ReportNotes, Stats } from "../../components/reports/ReportNotes.js";
import { Badge, Card, Empty, LoadErrors } from "../../components/ui.js";
import { money, shortDate } from "../../lib/format.js";

const NO_TAGS = "Net worth is made of balances, and a balance has no tags";

/** Net worth at each month end and today, by kind of account (§1.6). */
export function NetWorthReportPage() {
  const { filters, today, set } = useReportFilters("last_12_months");
  const params = reportParams({ ...filters, tagIds: [] }, today);
  const report = useReport<NetWorthReport>("net-worth", params);
  const theme = useChartTheme();
  const r = report.data;
  const option = useMemo(() => (r && r.points.length > 0 ? netWorthOption(r.points, theme) : null), [r, theme]);
  const first = r?.points[0];
  const last = r?.points[r.points.length - 1];
  const bands = NET_WORTH_BANDS.map((band, i) => ({ band, i })).filter(({ i }) => r?.points.some((p) => p.bands[i]?.cents !== "0"));
  return (
    <>
      <ReportFilters name="net-worth" filters={filters} params={params} set={set} tagsReason={NO_TAGS} />
      <LoadErrors of={[report]} />
      {report.isPending && <p className="muted">Loading the report…</p>}
      {r && (
        <Card>
          <ReportNotes meta={r.meta} ledger={false} />
          {filters.tagIds.length > 0 && <p className="muted small">{NO_TAGS}, so the tags you selected are not applied here.</p>}
          {!option || !first || !last ? (
            <Empty>The period has no month end up to today. Choose one that has.</Empty>
          ) : (
            <>
              <Stats
                items={[
                  { label: last.isToday ? "Today" : shortDate(last.date), value: money(last.netWorthCents) },
                  ...(r.changeCents === null ? [] : [{ label: "Change", value: money(r.changeCents), note: `since ${shortDate(first.date)}` }]),
                ]}
              />
              {bands.length === 0 ? <Empty>No account has a balance in this period.</Empty> : <EChart option={option} height={340} label="Net worth by month end, stacked by kind of account; the table below has the figures" />}
              <div className="scroll">
                <table className="table small report-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      {bands.map(({ band }) => (
                        <th key={band} className="num">
                          {NET_WORTH_BAND_NAMES[band]}
                        </th>
                      ))}
                      <th className="num">Net worth</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...r.points].reverse().map((p) => (
                      <tr key={p.date}>
                        <td>
                          <span className="nowrap">
                            {shortDate(p.date)}
                            {p.isToday && <Badge tone="info">today</Badge>}
                          </span>
                          {p.startedAccounts.length > 0 && <div className="muted">starts: {p.startedAccounts.map((a) => a.name).join(", ")}</div>}
                          {p.endedAccounts.length > 0 && <div className="muted">ends: {p.endedAccounts.map((a) => a.name).join(", ")}</div>}
                        </td>
                        {bands.map(({ band, i }) => (
                          <td key={band} className="num nowrap">
                            {money(p.bands[i]!.cents)}
                          </td>
                        ))}
                        <td className="num nowrap">
                          <strong>{money(p.netWorthCents)}</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted small">Each day uses an account&apos;s newest balance on or before it. An account that starts or ends in the period moves the total by its whole balance; the table names it. A closed account counts up to its last activity.</p>
            </>
          )}
        </Card>
      )}
    </>
  );
}
