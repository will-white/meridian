import { useMemo } from "react";
import { Link } from "react-router";
import type { IncomeSpendingReport } from "@meridian/shared";
import { incomeSpendingOption } from "../../components/charts/reportOptions.js";
import { EChart, useChartTheme } from "../../components/charts/EChart.js";
import { ReportFilters, reportParams, useReport, useReportFilters } from "../../components/reports/ReportFilters.js";
import { ReportNotes, Stats } from "../../components/reports/ReportNotes.js";
import { Badge, Card, Empty, LoadErrors } from "../../components/ui.js";
import { query } from "../../lib/api.js";
import { money } from "../../lib/format.js";
import { monthLabel } from "../../lib/plan.js";
import { monthWithin, percentText } from "../../lib/reports.js";

/** Income against spending and the savings rate, by month (§1.4). */
export function IncomeReportPage() {
  const { filters, today, set } = useReportFilters("last_12_months");
  const params = reportParams(filters, today);
  const report = useReport<IncomeSpendingReport>("income-spending", params);
  const theme = useChartTheme();
  const r = report.data;
  const option = useMemo(() => (r ? incomeSpendingOption(r.months, theme) : null), [r, theme]);
  const uncategorizedIn = (month: string) =>
    `/transactions${query({ ...monthWithin(month, filters), uncategorized: true, planScope: true, accountIds: params.accountIds, tagIds: params.tagIds })}`;
  return (
    <>
      <ReportFilters name="income-spending" filters={filters} params={params} set={set} />
      <LoadErrors of={[report]} />
      {report.isPending && <p className="muted">Loading the report…</p>}
      {r && option && (
        <Card>
          <ReportNotes meta={r.meta} />
          <Stats
            items={[
              { label: "Income", value: money(r.total.incomeCents) },
              { label: "Spent", value: money(r.total.spentCents), note: "bills and spending" },
              { label: "Kept", value: money(r.total.keptCents), note: `${money(r.total.goalsCents)} of it to goals` },
              { label: "Savings rate", value: percentText(r.total.rateBp), note: "of take-home income" },
            ]}
          />
          {r.months.every((m) => m.incomeCents === "0" && m.billsCents === "0" && m.spendingCents === "0") ? (
            <Empty>No income or spending in this period.</Empty>
          ) : (
            <EChart option={option} height={300} label="Income, bills and spending by month; the table below has the figures" />
          )}
          <div className="scroll">
            <table className="table small report-table">
              <thead>
                <tr>
                  <th>Month</th>
                  <th className="num">Income</th>
                  <th className="num">Bills</th>
                  <th className="num">Spending</th>
                  <th className="num">Kept</th>
                  <th className="num">Rate</th>
                  <th className="num">To goals</th>
                </tr>
              </thead>
              <tbody>
                {r.months.map((m) => (
                  <tr key={m.month}>
                    <td className="nowrap">
                      {monthLabel(m.month)}
                      {m.partial && <Badge>part</Badge>}
                      {m.uncategorized.count > 0 && (
                        <div>
                          <Link to={uncategorizedIn(m.month)}>{money(m.uncategorized.cents)} uncategorized</Link>
                        </div>
                      )}
                    </td>
                    <td className="num nowrap">{money(m.incomeCents)}</td>
                    <td className="num nowrap">{money(m.billsCents)}</td>
                    <td className="num nowrap">{money(m.spendingCents)}</td>
                    <td className="num nowrap">{money(m.keptCents)}</td>
                    <td className="num">{percentText(m.rateBp)}</td>
                    <td className="num nowrap">{money(m.goalsCents)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td className="num nowrap">{money(r.total.incomeCents)}</td>
                  <td className="num nowrap">{money(r.total.billsCents)}</td>
                  <td className="num nowrap">{money(r.total.spendingCents)}</td>
                  <td className="num nowrap">{money(r.total.keptCents)}</td>
                  <td className="num">{percentText(r.total.rateBp)}</td>
                  <td className="num nowrap">{money(r.total.goalsCents)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="muted small">
            Kept is income less bills and spending, whether it went to a goal or stayed in the account. The rate is of take-home income: what an employer takes out of a paycheck for a 401(k) never reaches the ledger. Uncategorized money is in neither side. The rate of the whole period comes from its sums, not from the months&apos; rates.
          </p>
        </Card>
      )}
    </>
  );
}
