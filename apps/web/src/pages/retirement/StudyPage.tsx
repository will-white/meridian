import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import type { StudyDetail, StudyResult } from "@meridian/shared";
import { useIsViewer } from "../../components/investments/queries.js";
import { forgetStudy, useNewestStudy, useRequestStudy, useScenario, useStudy } from "../../components/retirement/queries.js";
import { useRefreshWhenDone } from "../../components/retirement/runActions.js";
import { RetirementAnswer, SensitivityResult, SpendingAnswer } from "../../components/retirement/StudyAnswers.js";
import { ChoiceTable, ClaimingChoices, DependsOn, FreshCheck, TaxesCard, WhatToDo } from "../../components/retirement/StudyComparison.js";
import { SaveAsScenario, StudyProgress, useStudyNames } from "../../components/retirement/studyActions.js";
import { ErrorText } from "../../components/ui.js";
import { api } from "../../lib/api.js";
import { shortDate } from "../../lib/format.js";
import { countText, durationText, percentText } from "../../lib/retirementFormat.js";
import { isActiveStudy, noteTexts, planErrorLink, questionText, studyBlocked, studyDate, studyPageState, studyTitle, verdictText, type StudyNames } from "../../lib/retirementStudies.js";
import { useLocalToday } from "../../lib/useLocalToday.js";

/** One study (optimizers.md §12): the answer, what it rests on, and a way to keep it. */
export function StudyPage() {
  const { id } = useParams();
  const isViewer = useIsViewer();
  const today = useLocalToday();
  const study = useStudy(id!);
  const names = useStudyNames(today);
  const s = study.data;
  useRefreshWhenDone(s && { id: s.id, active: isActiveStudy(s) });
  const page = studyPageState(s, study.error);
  if (page.kind === "loading") return <p className="muted">Loading…</p>;
  if (s === undefined) {
    return (
      <>
        <ErrorText error={page.kind === "error" ? page.error : null} />
        <Link to="/retirement/decisions">All decisions</Link>
      </>
    );
  }
  const options = questionText(s.question, names);
  const back = `/retirement/decisions?scenario=${s.scenarioId}`;
  return (
    <>
      <div className="row space wrap ret-page-head">
        <div>
          <h2>{studyTitle(s.question.kind)}</h2>
          <span className="muted small">
            <Link to={`/retirement/scenarios/${s.scenarioId}`}>{s.scenarioName}</Link>
            {options && ` · ${options}`}
            {s.status === "done" && ` · ${studyDate(s)}`}
          </span>
        </div>
        <Link to={back} className="small">
          All decisions
        </Link>
      </div>
      {page.kind === "error" && <ErrorText error={page.error} />}
      {page.kind === "active" && (
        <section className="card" aria-label="Study progress">
          <StudyProgress study={s} isViewer={isViewer} />
        </section>
      )}
      {(page.kind === "failed" || page.kind === "cancelled") && (
        <section className="card" role="status">
          <p className={page.kind === "failed" ? "error" : ""}>{page.text}</p>
          {!isViewer && <RunAgain study={s} today={today} />}
        </section>
      )}
      {page.kind === "ready" && (
        <>
          {page.stale && (
            <section className="notice ret-warn" aria-label="Out of date">
              <p>
                {page.stale}. The answer below is for the plan of {studyDate(s)}.
              </p>
              {!isViewer && <RunAgain study={s} today={today} />}
            </section>
          )}
          <Answer result={page.result} names={names} />
          {!isViewer && <SaveAsScenario key={s.id} study={s} result={page.result} names={names} />}
          <StudyAssumptions study={s} result={page.result} isViewer={isViewer} />
        </>
      )}
      {!isViewer && !isActiveStudy(s) && <DeleteStudy study={s} back={back} />}
    </>
  );
}

function Answer({ result, names }: { result: StudyResult; names: StudyNames }) {
  const verdict = verdictText(result, names);
  const exact = result.notes.includes("no_sampling");
  const { answer } = result;
  return (
    <>
      <section className={`card ret-verdict ${verdict.tone}`} aria-label="The answer">
        <p className="ret-verdict-main">{verdict.headline}</p>
        {verdict.details.map((d) => (
          <p key={d}>{d}</p>
        ))}
      </section>
      {answer === undefined && (
        <>
          {result.kind === "combined" && <WhatToDo result={result} names={names} />}
          <FreshCheck result={result} names={names} />
          {result.kind === "claiming" ? <ClaimingChoices result={result} names={names} /> : <ChoiceTable result={result} names={names} />}
          {result.kind === "combined" && <DependsOn result={result} />}
          <TaxesCard result={result} names={names} />
        </>
      )}
      {answer?.kind === "safe_spending" && <SpendingAnswer answer={answer} exact={exact} />}
      {answer?.kind === "earliest_retirement" && <RetirementAnswer answer={answer} names={names} exact={exact} />}
      {answer?.kind === "sensitivity" && <SensitivityResult answer={answer} exact={exact} />}
    </>
  );
}

function RunAgain({ study, today }: { study: StudyDetail; today: string }) {
  const navigate = useNavigate();
  const scenario = useScenario(study.scenarioId, today);
  const newest = useNewestStudy();
  const request = useRequestStudy(study.scenarioId, today);
  const active = newest.data?.items.find(isActiveStudy) ?? null;
  const blocked = studyBlocked({ active, issues: scenario.data?.issues, pending: request.isPending });
  const broken = planErrorLink(scenario.data?.issues ?? [], study.scenarioId);
  return (
    <>
      <div className="row wrap">
        <button type="button" disabled={blocked !== null} onClick={() => request.mutate(study.question, { onSuccess: (r) => void navigate(`/retirement/decisions/${r.study.id}`) })}>
          Run again
        </button>
        {blocked !== null && !request.isPending && <span className="muted small">{blocked}</span>}
      </div>
      {broken && (
        <p className="error small">
          {broken.text} <Link to={broken.link.to}>{broken.link.label}</Link>
        </p>
      )}
      <ErrorText error={request.error ?? (scenario.data ? null : scenario.error)} />
    </>
  );
}

function StudyAssumptions({ study, result, isViewer }: { study: StudyDetail; result: StudyResult; isViewer: boolean }) {
  const fresh = result.confirm ?? (result.answer?.kind === "sensitivity" ? undefined : result.answer?.confirm);
  const failed = result.confirm?.failed?.map((f) => f.seed) ?? [];
  const rows: Array<[string, React.ReactNode]> = [
    ["Balances as of", shortDate(study.baselineAsOf)],
    ["Paths simulated", `${countText(study.pathsDone)} in all, ${durationText(study.durationMs)}`],
    ["Seeds", fresh === undefined ? String(study.seed) : `${study.seed} for the search, ${fresh.seed} for the fresh futures${failed.length === 0 ? "" : `, ${failed.join(" and ")} for the ${failed.length === 1 ? "choice" : "choices"} that did not hold`}`],
    ["Versions", `engine ${study.engineVersion ?? "—"}, data ${study.dataVersion}`],
  ];
  if (result.answer === undefined)
    rows.unshift([
      "Tax heirs would owe",
      <>
        {percentText(result.heirTaxBp)} of pre-tax and HSA money, nothing on the rest. This is an assumption. {!isViewer && <Link to={`/retirement/scenarios/${study.scenarioId}?tab=settings`}>Change it in the run settings</Link>}
      </>,
    ]);
  const notes = [
    ...noteTexts(result.notes),
    ...(result.kind === "combined" ? ["This study changes the claiming ages, the withdrawal order and the conversions, and holds the rest of the plan as it is: spending, retirement dates and investments."] : result.answer === undefined ? ["This study changes one thing and holds the rest of the plan as it is. To combine answers, save this one and study the next question from there."] : []),
  ];
  return (
    <section className="card" aria-label="Assumptions">
      <header className="card-head">
        <h2>Assumptions</h2>
      </header>
      <dl className="ret-assumptions">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="muted">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {notes.map((n) => (
        <p key={n} className="small">
          {n}
        </p>
      ))}
      {result.kind === "combined" && (
        <p className="small">
          It is a simulation of the plan and the rules as entered, not a forecast. <Link to="/retirement/rules">The rules and what they leave out</Link>
        </p>
      )}
      {result.kind === "earliest_retirement" && (
        <p className="small">
          <Link to={`/retirement/decisions?scenario=${study.scenarioId}#claiming`}>When should we claim?</Link> studies the claiming ages.
        </p>
      )}
    </section>
  );
}

function DeleteStudy({ study, back }: { study: StudyDetail; back: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const remove = useMutation({
    mutationFn: () => api(`/retirement/studies/${study.id}`, { method: "DELETE" }),
    onSuccess: async () => {
      await navigate(back);
      forgetStudy(qc, study.id);
    },
  });
  return (
    <>
      <button
        type="button"
        className="link small danger"
        disabled={remove.isPending}
        onClick={() => {
          if (window.confirm("Delete this study? This cannot be undone.")) remove.mutate();
        }}
      >
        Delete this study
      </button>
      <ErrorText error={remove.error} />
    </>
  );
}
