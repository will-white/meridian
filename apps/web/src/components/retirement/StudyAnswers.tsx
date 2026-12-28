import { useMemo, useState, type ReactNode } from "react";
import type { EarliestRetirementAnswer, SafeSpendingAnswer, SensitivityAnswer } from "@meridian/shared";
import { percentText, wholeDollars } from "../../lib/retirementFormat.js";
import type { StudyNames } from "../../lib/retirementStudies.js";
import { ageCurve, ageRows, probeRows, sensitivityRows, spendingCurve } from "../../lib/retirementStudyViews.js";
import { EChart, useChartTheme } from "../charts/EChart.js";
import { changeBarsOption, solverCurveOption } from "../charts/retirementOptions.js";
import { Card } from "../ui.js";

function ChartOrTable({ title, chart, table }: { title: string; chart: ReactNode | null; table: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  const showTable = asTable || chart === null;
  return (
    <Card
      title={title}
      actions={
        chart === null ? undefined : (
          <button type="button" className="secondary ret-nowrap" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>
            {asTable ? "Show as chart" : "Show as table"}
          </button>
        )
      }
    >
      {showTable ? table : chart}
    </Card>
  );
}

const Key = ({ kind }: { kind: "answer" | "plan" | "band" | "range" }) => <span className={`ret-line-key ${kind}`} aria-hidden="true" />;

/** The amounts tried and how many futures could pay them, with the target, the answer and its band. */
export function SpendingAnswer({ answer, exact }: { answer: SafeSpendingAnswer; exact: boolean }) {
  const theme = useChartTheme();
  const points = useMemo(() => spendingCurve(answer), [answer]);
  const dollars = (cents: string | undefined) => (cents === undefined ? undefined : Number(cents) / 100);
  const option = useMemo(
    () =>
      solverCurveOption({
        points,
        targetPct: answer.targetBp / 100,
        axis: "dollars",
        answer: dollars(answer.annualCents),
        plan: answer.planAnnualCents === answer.annualCents ? undefined : dollars(answer.planAnnualCents),
        band: answer.band === undefined ? undefined : [dollars(answer.band.lowCents)!, dollars(answer.band.highCents)!],
        theme,
      }),
    [answer, points, theme],
  );
  if (answer.probes.length === 0) return null;
  const chart =
    points.length < 2 ? null : (
      <>
        <EChart option={option} height={300} label={`The share of futures funded at each yearly spending tried, against the target of ${percentText(answer.targetBp)}. "Show as table" lists the figures.`} />
        <ul className="ret-legend small">
          {answer.annualCents !== undefined && (
            <li>
              <Key kind="answer" /> The answer, {wholeDollars(answer.annualCents)}
            </li>
          )}
          {answer.planAnnualCents !== answer.annualCents && (
            <li>
              <Key kind="plan" /> Your plan, {wholeDollars(answer.planAnnualCents)}
            </li>
          )}
          {answer.band !== undefined && (
            <li>
              <Key kind="band" /> What this many paths cannot tell apart
            </li>
          )}
        </ul>
      </>
    );
  return (
    <ChartOrTable
      title="Base spending a year and futures funded, today's dollars"
      chart={chart}
      table={
        <table className="table small ret-table">
          <thead>
            <tr>
              <th scope="col">A year</th>
              <th scope="col" className="num">
                Funded
              </th>
              <th scope="col" className="num">
                Paths
              </th>
            </tr>
          </thead>
          <tbody>
            {probeRows(answer, exact).map((r) => (
              <tr key={r.amount} className={r.note === "the answer" ? "ret-row-strong" : ""}>
                <td>
                  {r.amount}
                  {r.note && <span className="muted"> ({r.note})</span>}
                </td>
                <td className="num">{r.success}</td>
                <td className="num">{r.paths}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    />
  );
}

/** The ages tried, youngest first. */
export function RetirementAnswer({ answer, names, exact }: { answer: EarliestRetirementAnswer; names: StudyNames; exact: boolean }) {
  const theme = useChartTheme();
  const points = useMemo(() => ageCurve(answer, names), [answer, names]);
  const at = answer.options.findIndex((o) => o.key === answer.answerKey);
  const option = useMemo(() => solverCurveOption({ points, targetPct: answer.targetBp / 100, axis: "labels", answer: at < 0 ? undefined : at, theme }), [answer, points, at, theme]);
  const rows = ageRows(answer, names, exact);
  if (rows.length === 0) return null;
  const chart =
    points.length < 2 ? null : (
      <>
        <EChart option={option} height={300} label={`The share of futures funded at each retirement age tried, against the target of ${percentText(answer.targetBp)}. "Show as table" lists the figures.`} />
        <ul className="ret-legend small">
          {at >= 0 && (
            <li>
              <Key kind="answer" /> The earliest that meets the target
            </li>
          )}
          {points.every((p) => p.ci !== undefined) && (
            <li>
              <Key kind="range" /> 95% range
            </li>
          )}
        </ul>
      </>
    );
  return (
    <ChartOrTable
      title="Retirement age and futures funded"
      chart={chart}
      table={
        <div className="scroll">
          <table className="table small ret-table ret-stacked">
            <thead>
              <tr>
                <th scope="col">Retiring</th>
                <th scope="col" className="num">
                  Funded
                </th>
                <th scope="col" className="num">
                  95% range
                </th>
                <th scope="col" className="num">
                  Fresh paths
                </th>
                <th scope="col">Note</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className={r.answer ? "ret-row-strong" : ""}>
                  <th scope="row">{r.age}</th>
                  <td className="num" data-label="Funded">
                    {r.success}
                  </td>
                  <td className="num" data-label="95% range">
                    {r.range}
                  </td>
                  <td className="num" data-label="Fresh paths">
                    {r.fresh}
                  </td>
                  <td data-label="Note">{r.note || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      }
    />
  );
}

/** One bar per change around the plan's own success, and the table under it (§5.6). */
export function SensitivityResult({ answer, exact }: { answer: SensitivityAnswer; exact: boolean }) {
  const theme = useChartTheme();
  const rows = useMemo(() => sensitivityRows(answer, exact), [answer, exact]);
  const bars = useMemo(() => rows.flatMap((r) => (r.changePct === undefined ? [] : [{ label: r.label, points: r.changePct, change: r.change, success: r.success }])), [rows]);
  const option = useMemo(() => changeBarsOption(bars, theme), [bars, theme]);
  return (
    <Card title="What each change does to the futures funded, in points">
      {bars.length > 0 && <EChart option={option} height={40 * bars.length + 24} label="The change in futures funded for each change to the plan, largest first. The table below lists the figures." />}
      <div className="scroll">
        <table className="table small ret-table ret-stacked">
          <thead>
            <tr>
              <th scope="col">Change</th>
              <th scope="col" className="num">
                Funded
              </th>
              <th scope="col" className="num">
                Against your plan
              </th>
              <th scope="col" className="num">
                Futures
              </th>
              <th scope="col" className="num">
                Median ending
              </th>
              <th scope="col" className="num">
                10th percentile
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) =>
              r.note === undefined ? (
                <tr key={r.key} className={r.key === "plan" ? "ret-row-strong" : ""}>
                  <th scope="row">{r.label}</th>
                  <td className="num" data-label="Funded">
                    {r.success}
                  </td>
                  <td className="num" data-label="Against your plan">
                    {r.change}
                  </td>
                  <td className="num" data-label="Futures">
                    {r.futures}
                  </td>
                  <td className="num" data-label="Median ending">
                    {r.median}
                  </td>
                  <td className="num" data-label="10th percentile">
                    {r.low}
                  </td>
                </tr>
              ) : (
                <tr key={r.key}>
                  <th scope="row">{r.label}</th>
                  <td colSpan={5} className="muted">
                    {r.note}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      <p className="muted small">Returns move for stocks, bonds and bills together, with inflation unchanged. Every row was run on the same futures. Ending money is in today's dollars.</p>
    </Card>
  );
}
