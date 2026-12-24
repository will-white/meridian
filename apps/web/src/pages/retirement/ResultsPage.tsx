import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { pathStory, type ScenarioSummary, type SimRunDetail } from "@meridian/shared";
import { pickScenario } from "../../lib/retirementScenario.js";
import { parseResultsQuery, resultsPageState, resultsSearch, runButtonState, staleTablesNote, type ResultsQuery } from "../../lib/retirementStates.js";
import { pathStoryText, runHeaderText, runStaleText } from "../../lib/retirementSummary.js";
import { useLocalToday } from "../../lib/useLocalToday.js";
import { useIsViewer } from "../../components/investments/queries.js";
import { AssumptionsPanel } from "../../components/retirement/AssumptionsPanel.js";
import { FanChart } from "../../components/retirement/FanChart.js";
import { PercentilePicker } from "../../components/retirement/PercentilePicker.js";
import { invalidateRetirement, isActiveRun, useRetirementMeta, useRetirementRules, useRun, useRunInput, useRunPath, useScenario, useScenarioRuns, useScenarios } from "../../components/retirement/queries.js";
import { runNoticeOf, RunProgress, useStartRun } from "../../components/retirement/runActions.js";
import { RunSummaryStrip } from "../../components/retirement/RunSummaryStrip.js";
import { Seg } from "../../components/retirement/Seg.js";
import { YearTable } from "../../components/retirement/YearTable.js";
import { Card, Empty, ErrorText, LoadErrors } from "../../components/ui.js";

const DOLLARS = [
  ["today", "Today's dollars"],
  ["nominal", "Nominal"],
] as const;

/**
 * A run's results (§5.5): the newest run of the chosen scenario, or the one in the path. The
 * scenario, percentile, unit and chart choices live in the URL. While the run is active, failed or
 * cancelled, the scenario's newest finished run stays below it.
 */
export function ResultsPage() {
  const { id } = useParams();
  const { search, state: routerState } = useLocation();
  const navigate = useNavigate();
  const isViewer = useIsViewer();
  const today = useLocalToday();
  const q = parseResultsQuery(search);

  const scenarios = useScenarios();
  const byId = useRun(id);
  const chosen = id === undefined ? pickScenario(scenarios.data?.items ?? [], q.scenario)?.id : byId.data?.scenarioId;
  const runs = useScenarioRuns(chosen);
  const newest = useRun(id === undefined ? runs.data?.items[0]?.id : undefined);
  const run = id === undefined ? newest.data : byId.data;
  const none = id === undefined && (scenarios.data?.items.length === 0 || runs.data?.items.length === 0);
  const previous = run === undefined || run.status === "done" ? undefined : runs.data?.items.find((r) => r.status === "done" && r.id !== run.id);
  useRefreshWhenFinished(run);

  const error = (scenarios.data ? null : scenarios.error) ?? (run === undefined && !none ? (byId.error ?? runs.error ?? newest.error) : null);
  const page = resultsPageState({ isViewer, profileExists: scenarios.data && scenarios.data.items.length > 0, scenarioId: chosen, run: none ? null : run, previousDone: previous, error, nowMs: 0 });
  const setQ = useCallback(
    (patch: Partial<ResultsQuery>) => void navigate({ search: resultsSearch({ ...parseResultsQuery(search), ...patch }) }, { replace: true, state: routerState }),
    [navigate, search, routerState],
  );
  const notice = runNoticeOf(routerState);
  const shownId = page.kind === "ready" ? page.runId : "previousRunId" in page ? page.previousRunId : undefined;

  if (page.kind === "loading") return <p className="muted">Loading…</p>;
  if (page.kind === "error") return <ErrorText error={page.error} />;
  if (page.kind === "no_profile") {
    return (
      <Empty>
        {page.text}. {page.link && <Link to={page.link.to}>{page.link.label}</Link>}
      </Empty>
    );
  }
  const scenario = scenarios.data!.items.find((s) => s.id === chosen);
  return (
    <>
      <div className="row space wrap ret-page-head">
        <div>
          <h2>{scenario?.name ?? run?.scenarioName}</h2>
          {run?.status === "done" && <span className="muted small">{runHeaderText(run)}</span>}
        </div>
        <div className="row wrap">
          <ScenarioPicker items={scenarios.data!.items} selected={chosen} onSelect={(s) => void navigate(`/retirement${resultsSearch({ ...q, scenario: s })}`)} />
          {shownId !== undefined && <Seg label="Dollars" options={DOLLARS} value={q.dollars} onChange={(dollars) => setQ({ dollars })} />}
          {chosen !== undefined && (
            <Link to={`/retirement/scenarios/${chosen}`} className="small">
              {isViewer ? "View scenario" : "Edit scenario"}
            </Link>
          )}
          {chosen !== undefined && !none && !isViewer && <RunAgain scenarioId={chosen} today={today} active={isActiveRun(run)} />}
        </div>
      </div>
      {notice?.reusedText && <p className="notice">{notice.reusedText}.</p>}
      {notice && notice.changes.length > 0 && (
        <details className="notice ret-notice">
          <summary>
            The starting balances were refreshed: {notice.changes.length} {notice.changes.length === 1 ? "change" : "changes"}
          </summary>
          <ul className="ret-plain">
            {notice.changes.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </details>
      )}
      {page.kind === "no_run" && (
        <Card>
          <Empty>
            {page.text}. {page.link && <Link to={`${page.link.to}?tab=settings`}>{page.link.label}</Link>}
          </Empty>
        </Card>
      )}
      {page.kind === "active" && <RunProgress run={run!} isViewer={isViewer} />}
      {(page.kind === "failed" || page.kind === "cancelled") && (
        <section className="card" role="status">
          <p className={page.kind === "failed" ? "error" : ""}>{page.kind === "failed" ? page.text : `${page.text}.`}</p>
        </section>
      )}
      {shownId !== undefined && <RunResults key={shownId} runId={shownId} q={q} setQ={setQ} today={today} previous={page.kind !== "ready"} running={page.kind === "active"} />}
    </>
  );
}

/** Once an active run ends, every list, the scenario and the dashboard's card are read again. */
function useRefreshWhenFinished(run: SimRunDetail | undefined): void {
  const qc = useQueryClient();
  const active = useRef<string | null>(null);
  useEffect(() => {
    if (run === undefined) return;
    if (isActiveRun(run)) active.current = run.id;
    else if (active.current === run.id) {
      active.current = null;
      invalidateRetirement(qc);
    }
  }, [run, qc]);
}

function ScenarioPicker({ items, selected, onSelect }: { items: readonly ScenarioSummary[]; selected: string | undefined; onSelect: (id: string) => void }) {
  const shown = items.filter((s) => !s.archived || s.id === selected);
  if (shown.length < 2) return null;
  return (
    <select aria-label="Scenario" value={selected ?? ""} onChange={(e) => onSelect(e.target.value)}>
      {shown.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  );
}

function RunAgain({ scenarioId, today, active }: { scenarioId: string; today: string; active: boolean }) {
  const scenario = useScenario(scenarioId, today);
  const start = useStartRun(scenarioId, today);
  const button = runButtonState({ isViewer: false, issues: scenario.data?.issues ?? [], activeRunId: active ? "active" : (scenario.data?.activeRunId ?? null), pending: start.isPending });
  return (
    <>
      <button type="button" disabled={button.disabled} title={button.reason} onClick={() => start.mutate({})}>
        Run again
      </button>
      {button.disabled && !active && !start.isPending && <span className="small error">{button.reason}</span>}
      <ErrorText error={start.error} />
    </>
  );
}

function RunResults({ runId, q, setQ, today, previous, running }: { runId: string; q: ResultsQuery; setQ: (patch: Partial<ResultsQuery>) => void; today: string; previous: boolean; running: boolean }) {
  const run = useRun(runId);
  const input = useRunInput(runId);
  const path = useRunPath(runId, q.percentile);
  const median = useRunPath(runId, 50);
  const meta = useRetirementMeta();
  const rules = useRetirementRules(today);
  const setPercentile = useCallback((percentile: number) => setQ({ percentile }), [setQ]);
  const r = run.data;
  if (r === undefined) return run.error ? <ErrorText error={run.error} /> : <p className="muted">Loading…</p>;
  if (r.summary === null || r.fan === null) return <ErrorText error="This run has no stored result." />;
  const people = input.data?.household.people;
  const names = people?.map((p) => p.name);
  const strategy = input.data?.settings.strategy;
  const table = path.data?.table;
  const stale = runStaleText(r, meta.data);
  const tables = rules.data ? staleTablesNote(rules.data) : null;
  return (
    <section aria-label={previous ? "Previous run" : "Results"}>
      {previous && (
        <h3 className="ret-previous">
          Previous run <span className="muted small">{runHeaderText(r)}</span>
        </h3>
      )}
      {stale && (
        <p className="notice ret-warn">
          {stale}.{!running && " Run the plan again to bring it up to date."}
        </p>
      )}
      {tables && <p className="notice ret-warn">{tables}</p>}
      <RunSummaryStrip summary={r.summary} people={people} />
      <FanChart fan={r.fan} input={input.data} table={table} q={q} onChange={setQ} />
      <PercentilePicker summary={r.summary} percentile={q.percentile} path={path.data} loading={path.isPending || path.isPlaceholderData} error={path.error} onChange={setPercentile} />
      {table && path.data && (
        <>
          <Card title={path.isPlaceholderData ? "What happened on the last path" : "What happened on this path"}>
            <ul className="ret-story">
              {pathStoryText(pathStory(table, path.data.percentile === 50 ? undefined : median.data?.table), strategy?.kind).map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </Card>
          <YearTable table={table} scenario={r.scenarioName} percentile={path.data.percentile} dollars={q.dollars} people={names} strategy={strategy} modelled={r.summary.charges} />
        </>
      )}
      <LoadErrors of={q.percentile === 50 ? [input, meta, rules] : [input, meta, rules, median]} />
      {input.data && <AssumptionsPanel run={r} input={input.data} meta={meta.data} rules={rules.data} />}
    </section>
  );
}
