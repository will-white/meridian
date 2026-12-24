import { useMemo, useState } from "react";
import type { FanSeries, SimInput, YearTable } from "@meridian/shared";
import { fanMarkers, numberMarkers } from "../../lib/retirement.js";
import type { ResultsQuery } from "../../lib/retirementStates.js";
import { fanLegend, fanTableRows } from "../../lib/retirementSummary.js";
import { EChart, useChartTheme } from "../charts/EChart.js";
import { fanChartInput, fanChartOption, type FanChartRequest } from "../charts/retirementOptions.js";
import { Card } from "../ui.js";
import { Seg } from "./Seg.js";

const VIEWS = [
  ["portfolio", "Portfolio"],
  ["spending", "Spending"],
] as const;
const AXES = [
  ["age", "By age"],
  ["year", "By year"],
] as const;

/** The range of simulated futures, the selected path over it, as a chart or a table (§5.5 item 3). */
export function FanChart({ fan, input, table, q, onChange }: { fan: FanSeries; input: SimInput | undefined; table: YearTable | undefined; q: ResultsQuery; onChange: (patch: Partial<ResultsQuery>) => void }) {
  const theme = useChartTheme();
  const [asTable, setAsTable] = useState(false);
  const axis = q.axis ?? "age";
  const markers = useMemo(() => (input === undefined ? [] : numberMarkers(fanMarkers(input, table))), [input, table]);
  const view = useMemo(() => {
    const request: FanChartRequest = { view: q.view, dollars: q.dollars, axis, theme, markers };
    if (table !== undefined) request.overlay = { name: "This path", table };
    return fanChartInput(fan, request);
  }, [fan, table, markers, q.view, q.dollars, axis, theme]);
  const option = useMemo(() => fanChartOption(view.chart), [view]);
  const marked = markers.filter((m) => view.chart.markers?.some((c) => c.label === m.label));
  const what = q.view === "spending" ? "Spending paid each year" : "Portfolio at the end of each year";
  const unit = view.unit === "today" ? "today's dollars" : "nominal dollars";
  return (
    <Card
      title={`${what}, ${unit}`}
      actions={
        <div className="row wrap">
          <Seg label="What is shown" options={VIEWS} value={q.view} onChange={(v) => onChange({ view: v })} />
          <Seg label="Horizontal axis" options={AXES} value={axis} onChange={(a) => onChange({ axis: a === "year" ? "year" : undefined })} />
          <button type="button" className="secondary" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>
            {asTable ? "Show as chart" : "Show as table"}
          </button>
        </div>
      }
    >
      {asTable ? (
        <div className="scroll ret-tall">
          <table className="table small ret-table">
            <thead>
              <tr>
                <th>Year</th>
                <th>Age</th>
                {["10th", "25th", "Median", "75th", "90th", "Still funded"].map((h) => (
                  <th key={h} className="num">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {fanTableRows(view.chart, input?.household.people).map((r) => (
                <tr key={r.year}>
                  <td>{r.year}</td>
                  <td className="nowrap">{r.ages}</td>
                  <td className="num">{r.p10}</td>
                  <td className="num">{r.p25}</td>
                  <td className="num">{r.p50}</td>
                  <td className="num">{r.p75}</td>
                  <td className="num">{r.p90}</td>
                  <td className="num">{r.funded}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <EChart option={option} height={340} label={`${what}: the range of simulated futures in ${unit}. "Show as table" lists the figures.`} />
          <ul className="ret-legend small">
            {fanLegend(view.chart.overlay !== undefined).map((l) => (
              <li key={l.key}>
                <span className={`ret-key ret-key-${l.key}`} aria-hidden="true" /> {l.label}
              </li>
            ))}
          </ul>
          {marked.length > 0 && (
            <ol className="ret-legend small" aria-label="Marked years">
              {marked.map((m) => (
                <li key={m.year}>
                  <strong>{m.label}</strong> {m.text}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {q.view === "spending" && q.dollars === "nominal" && <p className="muted small">The spending range is kept in today's dollars only.</p>}
      {view.truncatedNote && <p className="muted small">{view.truncatedNote}</p>}
    </Card>
  );
}
