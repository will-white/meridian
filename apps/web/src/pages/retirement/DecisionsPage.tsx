import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { PlanIssue, StudyQuestion, StudyView } from "@meridian/shared";
import { useIsViewer } from "../../components/investments/queries.js";
import { useNewestStudy, useRequestStudy, useScenario, useScenarios, useScenarioStudies } from "../../components/retirement/queries.js";
import { useRefreshWhenDone } from "../../components/retirement/runActions.js";
import { ScenarioPicker } from "../../components/retirement/ScenarioPicker.js";
import { NoPlanLink, StudyProgress, useStudyNames } from "../../components/retirement/studyActions.js";
import { Empty, ErrorText, LoadErrors } from "../../components/ui.js";
import { parseSignedPercent, percentInputValue } from "../../lib/retirementFormat.js";
import { pickScenario } from "../../lib/retirementScenario.js";
import { baselineChangeLines } from "../../lib/retirementStates.js";
import { answerLine, isActiveStudy, OBJECTIVE_LABELS, planErrorLink, questionText, STALE_TEXT, startQuestion, studyBlocked, studyCards, studyDate, type StudyCard, type StudyNames, type StudyPeople } from "../../lib/retirementStudies.js";
import { useLocalToday } from "../../lib/useLocalToday.js";

/** Seven questions about one scenario, each with its latest answer (optimizers.md §12). */
export function DecisionsPage() {
  const isViewer = useIsViewer();
  const today = useLocalToday();
  const [search, setSearch] = useSearchParams();
  const scenarios = useScenarios();
  const items = scenarios.data?.items;
  const chosen = pickScenario(items ?? [], search.get("scenario") ?? undefined);
  const scenario = useScenario(chosen?.id, today);
  const studies = useScenarioStudies(chosen?.id);
  const newest = useNewestStudy();
  const names = useStudyNames(today);
  // The one that runs can belong to another scenario; the scenario's own list says it sooner when it is this one's.
  const active = studies.data?.items.find(isActiveStudy) ?? newest.data?.items.find(isActiveStudy) ?? null;
  const last = newest.data?.items[0];
  useRefreshWhenDone(last && { id: last.id, active: isActiveStudy(last) });

  if (items === undefined) return scenarios.error ? <ErrorText error={scenarios.error} /> : <p className="muted">Loading…</p>;
  if (chosen === undefined) {
    return (
      <Empty>
        <NoPlanLink isViewer={isViewer} />
      </Empty>
    );
  }
  // A scenario can add or leave out a person of the profile: its own plan says who can be asked about.
  const planned = scenario.data?.doc?.people;
  const people = planned && { p1: planned.p1.name, p2: planned.p2?.name };
  const broken = planErrorLink(scenario.data?.issues ?? [], chosen.id);
  return (
    <>
      <div className="row space wrap ret-page-head">
        <h2>Decisions for {chosen.name}</h2>
        <ScenarioPicker items={items} selected={chosen.id} onSelect={(id) => setSearch({ scenario: id }, { replace: true })} />
      </div>
      <p className="muted">Each question is answered with many simulations of this scenario on the same futures. An answer changes nothing in your plan until you save it as a scenario.</p>
      {broken && (
        <section className="notice ret-warn" role="alert">
          <strong>This plan cannot be simulated yet.</strong> {broken.text} <Link to={broken.link.to}>{broken.link.label}</Link>
        </section>
      )}
      <LoadErrors of={[scenario, studies, newest]} />
      {active !== null && active.scenarioId !== chosen.id && (
        <div className="notice" role="status">
          A study of {active.scenarioName} is running. <Link to={`/retirement/decisions/${active.id}`}>Open it</Link>
        </div>
      )}
      {studies.data === undefined ? (
        !studies.error && <p className="muted">Loading…</p>
      ) : (
        <div className="ret-decisions">
          {studyCards(studies.data.items).map((card) => (
            <DecisionCard key={`${chosen.id}-${card.kind}`} card={card} scenarioId={chosen.id} active={active} issues={scenario.data?.issues} names={names} people={people} isViewer={isViewer} today={today} />
          ))}
        </div>
      )}
    </>
  );
}

function DecisionCard({ card, scenarioId, active, issues, names, people, isViewer, today }: { card: StudyCard; scenarioId: string; active: StudyView | null; issues: readonly PlanIssue[] | undefined; names: StudyNames; people: StudyPeople | undefined; isViewer: boolean; today: string }) {
  const [asked, setAsked] = useState<StudyQuestion | null>(null);
  const [targetOk, setTargetOk] = useState(true);
  const request = useRequestStudy(scenarioId, today);
  // The options start as the latest study had them.
  const question = startQuestion(card.kind, asked, card.latest?.question, people);
  const blocked = studyBlocked({ active, issues, pending: request.isPending });
  const { latest } = card;
  const reused = request.data?.reused === true && request.data.study.status === "done" ? request.data.study : null;
  const changes = request.data === undefined ? [] : baselineChangeLines(request.data.baselineChanges);
  const options = latest === null ? null : questionText(latest.question, names);
  return (
    <section className="card ret-decision" id={card.kind} aria-labelledby={`study-${card.kind}`}>
      <h3 id={`study-${card.kind}`}>{card.question}</h3>
      <p className="muted small">{card.about}</p>
      {latest === null ? (
        card.active === null && <p>No answer yet.</p>
      ) : (
        <div className="ret-decision-answer">
          <p>{answerLine(latest, names)}</p>
          <p className="muted small">
            {studyDate(latest)}
            {options && ` · ${options}`}
          </p>
          {!latest.current && <p className="small ret-stale">{STALE_TEXT}.</p>}
          <Link to={`/retirement/decisions/${latest.id}`} aria-label={`See the answer: ${card.question}`}>
            See the answer
          </Link>
        </div>
      )}
      {card.active !== null ? (
        <StudyProgress study={card.active} isViewer={isViewer} />
      ) : (
        <>
          {card.ended && (
            <p className={`small ${card.ended.study.status === "failed" ? "error" : "muted"}`}>
              {studyDate(card.ended.study)}: {card.ended.text}
            </p>
          )}
          {!isViewer && (
            <form
              className="ret-decision-run"
              onSubmit={(e) => {
                e.preventDefault();
                if (blocked === null && targetOk) request.mutate(question);
              }}
            >
              <QuestionOptions question={question} people={people} onChange={setAsked} onTarget={setTargetOk} />
              <div className="row wrap">
                <button type="submit" disabled={blocked !== null || !targetOk} aria-label={`${latest === null ? "Run" : "Run again"}: ${card.question}`}>
                  {latest === null ? "Run" : "Run again"}
                </button>
                {blocked !== null && <span className="muted small">{blocked}</span>}
              </div>
            </form>
          )}
        </>
      )}
      {reused && (
        <p className="notice small" role="status">
          Nothing changed since: this is still the answer of {studyDate(reused)}. <Link to={`/retirement/decisions/${reused.id}`}>See it</Link>
        </p>
      )}
      {changes.length > 0 && (
        <details className="ret-details small">
          <summary>
            The starting balances were refreshed: {changes.length} {changes.length === 1 ? "change" : "changes"}
          </summary>
          <ul className="ret-plain">
            {changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </details>
      )}
      <ErrorText error={request.error} />
      {card.earlier.length > 0 && (
        <details className="ret-details small">
          <summary>Earlier answers ({card.earlier.length})</summary>
          <ul className="ret-plain">
            {card.earlier.map((s) => (
              <li key={s.id}>
                <Link to={`/retirement/decisions/${s.id}`}>{studyDate(s)}</Link> {answerLine(s, names)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function QuestionOptions({ question: q, people, onChange, onTarget }: { question: StudyQuestion; people: StudyPeople | undefined; onChange: (q: StudyQuestion) => void; onTarget: (ok: boolean) => void }) {
  switch (q.kind) {
    case "withdrawal_order":
    case "sensitivity":
      return null;
    case "roth_conversion":
      return (
        <label>
          Look for
          <select value={q.params.objective} onChange={(e) => onChange({ kind: q.kind, params: { objective: e.target.value as typeof q.params.objective } })}>
            {(["after_tax_wealth", "success"] as const).map((o) => (
              <option key={o} value={o}>
                {OBJECTIVE_LABELS[o]}
              </option>
            ))}
          </select>
        </label>
      );
    case "claiming":
      return (
        <label>
          Look for
          <select value={q.params.objective} onChange={(e) => onChange({ kind: q.kind, params: { objective: e.target.value as typeof q.params.objective } })}>
            {(["success", "lifetime_income"] as const).map((o) => (
              <option key={o} value={o}>
                {OBJECTIVE_LABELS[o]}
              </option>
            ))}
          </select>
        </label>
      );
    case "combined":
      return (
        <label>
          Look for
          <select value={q.params.objective} onChange={(e) => onChange({ kind: q.kind, params: { objective: e.target.value as typeof q.params.objective } })}>
            {(["after_tax_wealth", "lifetime_income", "success"] as const).map((o) => (
              <option key={o} value={o}>
                {OBJECTIVE_LABELS[o]}
              </option>
            ))}
          </select>
        </label>
      );
    case "safe_spending":
      return <Target kind={q.kind} bp={q.params.targetBp} onChange={(targetBp) => onChange({ kind: q.kind, params: { targetBp } })} onTarget={onTarget} />;
    case "earliest_retirement":
      return (
        <>
          {people?.p2 !== undefined && (
            <label>
              Who retires earlier
              <select value={q.params.who} onChange={(e) => onChange({ kind: q.kind, params: { ...q.params, who: e.target.value as typeof q.params.who } })}>
                <option value="together">Both, by the same number of years</option>
                <option value="p1">{people.p1}</option>
                <option value="p2">{people.p2}</option>
              </select>
            </label>
          )}
          <Target kind={q.kind} bp={q.params.targetBp} onChange={(targetBp) => onChange({ kind: q.kind, params: { ...q.params, targetBp } })} onTarget={onTarget} />
        </>
      );
  }
}

const [MIN_TARGET_BP, MAX_TARGET_BP] = [5000, 9900];

function Target({ kind, bp, onChange, onTarget }: { kind: string; bp: number; onChange: (bp: number) => void; onTarget: (ok: boolean) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const bad = typed !== null && parseSignedPercent(typed, MIN_TARGET_BP, MAX_TARGET_BP) === null;
  const id = `target-${kind}`;
  return (
    <div className="ret-field">
      <label htmlFor={id}>Futures that must be funded (%)</label>
      <input
        id={id}
        className="ret-short"
        inputMode="decimal"
        autoComplete="off"
        value={typed ?? percentInputValue(bp)}
        aria-invalid={bad}
        aria-describedby={bad ? `${id}-error` : undefined}
        onChange={(e) => {
          setTyped(e.target.value);
          const next = parseSignedPercent(e.target.value, MIN_TARGET_BP, MAX_TARGET_BP);
          onTarget(next !== null);
          if (next !== null) onChange(next);
        }}
      />
      {bad && (
        <span id={`${id}-error`} className="error small">
          A percentage from 50 to 99
        </span>
      )}
    </div>
  );
}
