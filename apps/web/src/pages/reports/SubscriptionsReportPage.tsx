import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { CategoryView, SubscriptionsReport } from "@meridian/shared";
import { bucketColor, monthlyAmountOption } from "../../components/charts/reportOptions.js";
import { EChart, useChartTheme } from "../../components/charts/EChart.js";
import { ReportFilters, reportParams, useReport, useReportFilters } from "../../components/reports/ReportFilters.js";
import { MonthTable } from "../../components/reports/MonthTable.js";
import { ReportNotes, Stats } from "../../components/reports/ReportNotes.js";
import { Badge, Card, CurrentOption, Empty, LoadErrors } from "../../components/ui.js";
import { api, query } from "../../lib/api.js";
import { money, shortDate, titleCase } from "../../lib/format.js";
import { percentText, rangeText } from "../../lib/reports.js";

/** What subscriptions cost: the run rate now, and what was paid in the period (§1.7). */
export function SubscriptionsReportPage() {
  const { filters, today, params: url, set } = useReportFilters("last_12_months");
  const categoryId = /^[0-9a-f-]{36}$/i.test(url.get("categoryIds") ?? "") ? url.get("categoryIds")! : "";
  const params = reportParams(filters, today, { categoryIds: categoryId || undefined });
  const report = useReport<SubscriptionsReport>("subscriptions", params);
  const categories = useQuery({ queryKey: ["categories"], queryFn: () => api<CategoryView[]>("/categories") });
  const theme = useChartTheme();
  const r = report.data;
  const option = useMemo(
    () => (r && r.months.length > 1 ? monthlyAmountOption({ months: r.months.map((m) => m.month), cents: r.months.map((m) => m.cents), name: "Paid", color: bucketColor("bills", theme), theme }) : null),
    [r, theme],
  );
  // The register's rows behind an item's "Paid": its linked charges under the same dates, accounts and tags.
  const chargesUrl = (recurringId: string) => `/transactions${query({ recurringId, from: r?.meta.from, to: r?.meta.to, transfers: "exclude", accountIds: params.accountIds, tagIds: params.tagIds })}`;
  return (
    <>
      <ReportFilters name="subscriptions" filters={filters} params={params} set={set} />
      <div className="row wrap filters">
        <select value={categoryId} onChange={(e) => set({ categoryIds: e.target.value })} aria-label="Category">
          <option value="">All categories</option>
          {(categories.data ?? [])
            .filter((c) => c.bucket !== "income" && (!c.hidden || c.id === categoryId))
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          <CurrentOption value={categoryId} options={categories.data ?? []} label="(selected category)" />
        </select>
      </div>
      <LoadErrors of={[report, categories]} />
      {report.isPending && <p className="muted">Loading the report…</p>}
      {r && (
        <Card>
          <ReportNotes meta={r.meta} ledger={false} />
          <Stats
            items={[
              { label: "Costs now, a year", value: money(r.runRate.yearlyCents), note: `${money(r.runRate.monthlyCents)} a month` },
              { label: "Paid in the period", value: money(r.paidCents) },
              r.trend === null
                ? { label: "Trend", value: "—", note: "not enough history: 24 months of charges are needed" }
                : { label: "Trend", value: r.trend.changeBp === null ? money(r.trend.changeCents) : percentText(r.trend.changeBp, true), note: `${money(r.trend.cents)} paid ${rangeText(r.trend)}, ${money(r.trend.previousCents)} in the 12 months before` },
            ]}
          />
          {r.runRate.tagsIgnored && <p className="muted small">Tags narrow what was paid. The cost now is of the subscriptions themselves, which have no tags.</p>}
          {r.rows.length === 0 ? (
            <Empty>No subscription matches, and none was paid in this period.</Empty>
          ) : (
            <>
              {option && (
                <>
                  <h2>Paid by month</h2>
                  <EChart option={option} height={220} label="Subscriptions paid by month; the figures are in the table under it" />
                  <MonthTable label="Paid" months={r.months.map((m) => m.month)} cents={r.months.map((m) => m.cents)} />
                </>
              )}
              <div className="scroll">
                <table className="table small report-table">
                  <thead>
                    <tr>
                      <th>Subscription</th>
                      <th className="num">A year now</th>
                      <th className="num">Paid</th>
                      {r.years.length > 1 &&
                        r.years.map((y) => (
                          <th key={y.year} className="num">
                            {y.year}
                            {y.partial && " (part)"}
                          </th>
                        ))}
                      <th className="num">First charge</th>
                      <th className="num">Last charge</th>
                      <th className="num">Price change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.rows.map((x) => (
                      <tr key={x.recurringId}>
                        <td>
                          {x.count > 0 ? <Link to={chargesUrl(x.recurringId)}>{x.name}</Link> : x.name}
                          {x.status !== "active" && <Badge>{x.status}</Badge>}
                          <div className="muted">
                            {titleCase(x.cadence)}
                            {x.categoryName !== null && ` · ${x.categoryName}`}
                          </div>
                        </td>
                        <td className="num nowrap">{money(x.yearlyCents)}</td>
                        <td className="num nowrap">{money(x.paidCents)}</td>
                        {r.years.length > 1 &&
                          x.yearCents.map((c, i) => (
                            <td key={r.years[i]!.year} className="num nowrap">
                              {money(c)}
                            </td>
                          ))}
                        {[x.firstCharge, x.lastCharge].map((c, i) => (
                          <td key={i} className="num nowrap">
                            {c === null ? "—" : money(c.cents)}
                            {c !== null && <div className="muted">{shortDate(c.date)}</div>}
                          </td>
                        ))}
                        <td className="num nowrap">{money(x.priceChangeCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>Total</td>
                      <td className="num nowrap">{money(r.runRate.yearlyCents)}</td>
                      <td className="num nowrap">{money(r.paidCents)}</td>
                      {r.years.length > 1 &&
                        r.years.map((y) => (
                          <td key={y.year} className="num nowrap">
                            {money(y.cents)}
                          </td>
                        ))}
                      <td colSpan={3} />
                    </tr>
                  </tfoot>
                </table>
              </div>
              <p className="muted small">The cost now is the Subscriptions page&apos;s figure: the active items at their present price, rent and insurance included. Paid is what the linked charges add up to; the two answer different questions.</p>
            </>
          )}
        </Card>
      )}
    </>
  );
}
