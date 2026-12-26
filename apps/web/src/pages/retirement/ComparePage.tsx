import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { MAX_COMPARED_SCENARIOS, MIN_COMPARED_SCENARIOS, type ComparisonResponse, type ScenarioSummary, type SimRunDetail } from "@meridian/shared";
import { EChart, useChartTheme } from "../../components/charts/EChart.js";
import { seriesColor } from "../../components/charts/chartOptions.js";
import { medianAt, medianLinesOption, medianYears, sameLineAs, type MedianLine } from "../../components/charts/retirementOptions.js";
import { useIsViewer } from "../../components/investments/queries.js";
import { RETIREMENT_STALE_MS, runKey, useComparison, useRetirementMeta, useRetirementProfile, useRetirementRules, useRunAll, useScenarios } from "../../components/retirement/queries.js";
import { Card, Empty, ErrorText } from "../../components/ui.js";
import { api } from "../../lib/api.js";
import { shortDate } from "../../lib/format.js";
import { changesView, compareChoices, comparisonFigures, measureAgainst, outdatedText, pairingNotice, parseCompareIds, runAllWarnings, toggleCompared, type FigureRow } from "../../lib/retirementCompare.js";
import { wholeDollars } from "../../lib/retirementFormat.js";
import { bracketRates } from "../../lib/retirementRules.js";
import { changeNames } from "../../lib/retirementScenario.js";
import { resultsPageState } from "../../lib/retirementStates.js";
import { useLocalToday } from "../../lib/useLocalToday.js";

/** Two to four scenarios side by side, each measured against the first one (optimizers.md §11 and §12). */
export function ComparePage() {
  const isViewer = useIsViewer();
  const today = useLocalToday();
  const [search, setSearch] = useSearchParams();
  const scenarios = useScenarios();
  const items = scenarios.data?.items;
  const asked = parseCompareIds(search);
  const ids = asked.length > 0 || items === undefined ? asked : items.filter((s) => s.isDefault).map((s) => s.id);
  const comparison = useComparison(ids, today);

  if (items === undefined) return scenarios.error ? <ErrorText error={scenarios.error} /> : <p className="muted">Loading…</p>;
  if (items.length === 0) {
    const none = resultsPageState({ isViewer, profileExists: false, run: null, nowMs: 0 });
    return none.kind === "no_profile" ? (
      <Empty>
        {none.text}. {none.link && <Link to={none.link.to}>{none.link.label}</Link>}
      </Empty>
    ) : null;
  }
  const choose = (next: readonly string[]) => setSearch(next.length === 0 ? {} : { scenarios: next.join(",") }, { replace: true });
  const enough = ids.length >= MIN_COMPARED_SCENARIOS;
  return (
    <>
      <Chooser items={compareChoices(items, ids)} ids={ids} onChange={choose} />
      {!enough ? (
        <p className="muted">{compareChoices(items, ids).length < MIN_COMPARED_SCENARIOS ? "There is one scenario. Make a second one under Scenarios to compare them." : `Choose ${MIN_COMPARED_SCENARIOS} to ${MAX_COMPARED_SCENARIOS} scenarios to compare.`}</p>
      ) : (
        <>
          <ErrorText error={comparison.error} />
          {comparison.data === undefined ? !comparison.error && <p className="muted">Loading…</p> : <Comparison c={comparison.data} ids={ids} today={today} isViewer={isViewer} />}
        </>
      )}
    </>
  );
}

function Chooser({ items, ids, onChange }: { items: ScenarioSummary[]; ids: readonly string[]; onChange: (ids: string[]) => void }) {
  const chosen = ids.flatMap((id) => items.filter((s) => s.id === id));
  return (
    <Card title="Compare scenarios" actions={<Link to="/retirement/scenarios">All scenarios</Link>}>
      <fieldset className="ret-compare-choice">
        <legend className="small muted">Up to {MAX_COMPARED_SCENARIOS} scenarios</legend>
        <div className="row wrap">
          {items.map((s) => (
            <label key={s.id} className="inline ret-check">
              <input type="checkbox" checked={ids.includes(s.id)} disabled={!ids.includes(s.id) && ids.length >= MAX_COMPARED_SCENARIOS} onChange={() => onChange(toggleCompared(ids, s.id))} /> {s.name}
            </label>
          ))}
        </div>
      </fieldset>
      {chosen.length >= MIN_COMPARED_SCENARIOS && (
        <label className="ret-compare-first">
          Measured against
          <select value={ids[0]} onChange={(e) => onChange(measureAgainst(ids, e.target.value))}>
            {chosen.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </Card>
  );
}

function Comparison({ c, ids, today, isViewer }: { c: ComparisonResponse; ids: readonly string[]; today: string; isViewer: boolean }) {
  const meta = useRetirementMeta();
  const rules = useRetirementRules(today);
  const profile = useRetirementProfile(today);
  const runAll = useRunAll(ids, today);
  const { doc, baseline } = profile.data ?? {};
  const changes = changesView(c, {
    change: doc && baseline ? changeNames(doc, baseline) : undefined,
    setting: { rates: bracketRates(rules.data), ruleSets: meta.data?.ruleSets },
  });
  const notice = pairingNotice(c);
  const outdated = outdatedText(c);
  const warnings = runAllWarnings(c, runAll.data?.warnings);
  const active = c.scenarios.filter((s) => s.scenario.activeRunId !== null).map((s) => s.scenario.name);
  const first = c.scenarios[0]!.scenario;
  const canRun = !isViewer && (notice?.runHelps === true || outdated !== null);
  return (
    <>
      {active.length > 0 && (
        <div className="notice" role="status">
          Running: {active.join(", ")}. The figures below are of the runs before.
        </div>
      )}
      {warnings.length > 0 && (
        <div className="notice" role="status">
          {warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
      {(notice || outdated) && (
        <section className="card ret-warn" aria-label="Before you compare">
          {notice && (
            <>
              <p>{notice.text}</p>
              <ul>
                {notice.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {notice.settingsText && <p>{notice.settingsText}</p>}
            </>
          )}
          {outdated && <p>{outdated}</p>}
          {canRun && (
            <button type="button" disabled={runAll.isPending || active.length > 0} onClick={() => runAll.mutate()}>
              Run all on the same balances
            </button>
          )}
          <ErrorText error={runAll.error} />
        </section>
      )}
      <Card title="What changed">
        <div className="ret-pair ret-compare-changes">
          {changes.map((v) => (
            <section key={v.id} aria-label={`${v.name} against ${first.name}`}>
              <h3>
                {v.name} <span className="muted small">against {first.name}</span>
              </h3>
              {v.inputs.length > 0 && (
                <ul>
                  {v.inputs.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              )}
              {v.note && <p className="muted small">{v.note}</p>}
              {v.outcomes.map((t) => (
                <p key={t}>{t}</p>
              ))}
            </section>
          ))}
        </div>
      </Card>
      <Figures c={c} />
      <Medians c={c} />
    </>
  );
}

function ColumnHead({ s }: { s: ComparisonResponse["scenarios"][number] }) {
  return (
    <>
      <Link to={s.run === null ? `/retirement/scenarios/${s.scenario.id}` : `/retirement/runs/${s.run.id}`}>{s.scenario.name}</Link>
      <br />
      <span className="muted small">{s.run?.finishedAt ? `run ${shortDate(s.run.finishedAt)}` : "not run"}</span>
    </>
  );
}

function Figures({ c }: { c: ComparisonResponse }) {
  const rows = comparisonFigures(c.scenarios);
  const [first, ...others] = c.scenarios;
  return (
    <Card title="Side by side, today's dollars">
      <div className="scroll ret-compare-wide">
        <table className="table ret-table ret-compare-table">
          <thead>
            <tr>
              <td />
              {c.scenarios.map((s) => (
                <th key={s.scenario.id} scope="col" className="num">
                  <ColumnHead s={s} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <th scope="row">{r.label}</th>
                {r.cells.map((cell, i) => (
                  <td key={i} className="num">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="ret-compare-narrow">
        {others.map((s, i) => (
          <NarrowTable key={s.scenario.id} rows={rows} at={i + 1} first={first!} other={s} />
        ))}
      </div>
      <p className="muted small">Each figure is the median of its own measure, so the parts of the taxes need not add up, and the difference of two medians is not the average difference.</p>
    </Card>
  );
}

/** On a phone: one scenario beside the first, three columns. */
function NarrowTable({ rows, at, first, other }: { rows: FigureRow[]; at: number; first: ComparisonResponse["scenarios"][number]; other: ComparisonResponse["scenarios"][number] }) {
  return (
    <table className="table small ret-table ret-compare-table">
      <thead>
        <tr>
          <td />
          <th scope="col" className="num">
            <ColumnHead s={other} />
          </th>
          <th scope="col" className="num">
            <ColumnHead s={first} />
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.label}>
            <th scope="row">{r.label}</th>
            <td className="num">{r.cells[at]}</td>
            <td className="num muted">{r.cells[0]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The median portfolio of each scenario by year, as lines or a table. */
function Medians({ c }: { c: ComparisonResponse }) {
  const theme = useChartTheme();
  const [asTable, setAsTable] = useState(false);
  const runs = useQueries({
    queries: c.scenarios.map((s) => ({ queryKey: runKey(s.run?.id ?? ""), queryFn: () => api<SimRunDetail>(`/retirement/runs/${s.run!.id}`), enabled: s.run !== null, staleTime: RETIREMENT_STALE_MS })),
  });
  const lines: MedianLine[] = c.scenarios.flatMap((s, slot) => {
    const fan = runs[slot]?.data?.fan;
    return fan ? [{ name: s.scenario.name, slot, fan }] : [];
  });
  // The lines are new objects on every render; the runs they come from are not.
  const key = [...c.scenarios.map((s) => s.scenario.name), ...runs.map((r) => r.dataUpdatedAt)].join("|");
  const option = useMemo(() => medianLinesOption(lines, theme), [key, theme]);
  const error = runs.find((r) => r.error)?.error;
  if (lines.length === 0) return error ? <ErrorText error={error} /> : null;
  return (
    <Card
      title="Median portfolio at the end of each year, today's dollars"
      actions={
        <button type="button" className="secondary ret-nowrap" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>
          {asTable ? "Show as chart" : "Show as table"}
        </button>
      }
    >
      <ErrorText error={error} />
      {asTable ? (
        <div className="scroll ret-tall">
          <table className="table small ret-table">
            <thead>
              <tr>
                <th scope="col">Year</th>
                {lines.map((l) => (
                  <th key={l.slot} scope="col" className="num">
                    {l.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {medianYears(lines).map((year) => (
                <tr key={year}>
                  <td>{year}</td>
                  {lines.map((l) => {
                    const cents = medianAt(l, year);
                    return (
                      <td key={l.slot} className="num">
                        {cents === undefined ? "—" : wholeDollars(cents)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <EChart option={option} height={320} label={`The median portfolio of ${lines.map((l) => l.name).join(", ")} by year. "Show as table" lists the figures.`} />
          <ul className="ret-legend small">
            {lines.map((l, i) => {
              const same = sameLineAs(lines, i);
              return (
                <li key={l.slot}>
                  <span className="ret-swatch" style={{ background: seriesColor(l.slot, theme) }} aria-hidden="true" /> {l.name}
                  {same && <span className="muted"> (the same line as {same.name})</span>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Card>
  );
}
