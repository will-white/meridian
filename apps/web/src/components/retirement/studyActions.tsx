import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import type { ScenarioView, StudyDetail, StudyResult, StudyView } from "@meridian/shared";
import { api, ApiError } from "../../lib/api.js";
import { bracketRates } from "../../lib/retirementRules.js";
import { changeNames } from "../../lib/retirementScenario.js";
import { isActiveStudy, saveOptions, scenarioNameFor, studyProgressView, type StudyNames } from "../../lib/retirementStudies.js";
import { Card, ErrorText } from "../ui.js";
import { invalidateRetirement, useRetirementProfile, useRetirementRules, useScenarios } from "./queries.js";
import { ProgressBar, useNow } from "./runActions.js";
import { useUnsavedGuard } from "../../lib/unsavedGuard.js";

/** What a study's sentences can name: the people when there are two, and the published bracket rates. */
export function useStudyNames(today: string): StudyNames {
  const profile = useRetirementProfile(today);
  const rules = useRetirementRules(today);
  const { doc, baseline } = profile.data ?? {};
  return useMemo(() => ({ people: doc && baseline ? changeNames(doc, baseline).people : undefined, setting: { rates: bracketRates(rules.data) } }), [doc, baseline, rules.data]);
}

/** A queued or running study: what it is doing, how far it is, and Cancel for the owner (§12). */
export function StudyProgress({ study, isViewer }: { study: StudyView; isViewer: boolean }) {
  const qc = useQueryClient();
  const now = useNow(isActiveStudy(study));
  const p = studyProgressView(study, now, isViewer);
  const cancel = useMutation({
    mutationFn: () => api<StudyView>(`/retirement/studies/${study.id}/cancel`, { method: "POST" }),
    onSettled: () => invalidateRetirement(qc),
  });
  return (
    <div className="ret-study-progress">
      <div className="row space wrap">
        <strong role="status" className={study.stalled ? "error" : undefined}>
          {p.statusText}
        </strong>
        {p.canCancel && (
          <button type="button" className="secondary" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            {cancel.isPending ? "Cancelling…" : "Cancel"}
          </button>
        )}
      </div>
      <ProgressBar bp={p.progressBp} label="Paths simulated" />
      <p className="muted small">{p.detail}</p>
      <p className="muted small">Bank syncs go on meanwhile; other runs and studies wait until this finishes.</p>
      <ErrorText error={cancel.error} />
    </div>
  );
}

/** Route 30: one of the study's choices as a new scenario, then its editor, where it can be run (P9). */
export function SaveAsScenario({ study, result, names }: { study: StudyDetail; result: StudyResult; names: StudyNames }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const scenarios = useScenarios();
  const options = saveOptions(result, names);
  const [chosen, setChosen] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const apply = useMutation({
    mutationFn: (acceptStale: boolean) => api<ScenarioView>(`/retirement/studies/${study.id}/apply`, { method: "POST", body: { candidateKey: option!.key, name: name.trim(), ...(acceptStale ? { acceptStale } : {}) } }),
    onSuccess: (s) => {
      invalidateRetirement(qc);
      void navigate(`/retirement/scenarios/${s.id}`);
    },
  });
  const option = options.find((o) => o.key === chosen) ?? options[0];
  const suggested = option === undefined ? "" : scenarioNameFor(study.scenarioName, option.label, scenarios.data?.items.map((s) => s.name) ?? []);
  const name = typed ?? suggested;
  useUnsavedGuard(typed !== null && typed !== suggested);
  if (option === undefined) return null;
  const stale = apply.error instanceof ApiError && apply.error.code === "study_stale";
  return (
    <Card title="Save as a scenario">
      <p className="muted small">Your plan stays as it is: the choice goes into a new scenario, with everything else as {study.scenarioName} has it now.</p>
      <form
        className="ret-study-save"
        onSubmit={(e) => {
          e.preventDefault();
          if (!apply.isPending && name.trim() !== "") apply.mutate(false);
        }}
      >
        {options.length > 1 && (
          <label>
            Choice
            <select
              value={option.key}
              onChange={(e) => {
                setChosen(e.target.value);
                apply.reset();
              }}
            >
              {options.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Name
          <input value={name} maxLength={80} required autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
        </label>
        <button type="submit" disabled={apply.isPending || name.trim() === ""}>
          {apply.isPending ? "Saving…" : "Save"}
        </button>
      </form>
      {stale ? (
        <div className="notice ret-warn row wrap" role="alert">
          <span>{study.scenarioName} or your profile was changed since this study, so the choice may no longer be the best one for it.</span>
          <button type="button" className="secondary" disabled={apply.isPending} onClick={() => apply.mutate(true)}>
            Save it anyway
          </button>
        </div>
      ) : (
        <ErrorText error={apply.error} />
      )}
    </Card>
  );
}

/** "No plan yet", with the way to one for the owner. */
export function NoPlanLink({ isViewer }: { isViewer: boolean }) {
  return isViewer ? (
    <>No retirement plan has been set up yet.</>
  ) : (
    <>
      Set up your retirement profile to run a plan. <Link to="/retirement/profile">Set up your profile</Link>
    </>
  );
}
