import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";
import { jsonEqual, type ProfileResponse, type RetirementMeta, type RetirementProfileDoc, type RunSettings, type ScenarioView, type UpdateScenarioBody } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { shortDate } from "../../lib/format.js";
import { hintInputs, strategyHints } from "../../lib/retirement.js";
import { draftChanges, inlineIssues, parseRunSettingsForm, runSettingsForm, startScenarioDraft, type ScenarioDraft } from "../../lib/retirementForms.js";
import { formOf, hasEdits, serverFieldError } from "../../lib/retirementProfileForm.js";
import { bracketRates } from "../../lib/retirementRules.js";
import { changeNames, resetChange, settingsRows } from "../../lib/retirementScenario.js";
import { revisionConflictText, ruleSetOptions, runButtonState } from "../../lib/retirementStates.js";
import { useLocalToday } from "../../lib/useLocalToday.js";
import { useIsViewer } from "../../components/investments/queries.js";
import { useProfileForm } from "../../components/retirement/formContext.js";
import { ProfileForm } from "../../components/retirement/ProfileForm.js";
import { invalidateRetirement, profileKey, scenarioKey, useRetirementMeta, useRetirementProfile, useRetirementRules, useScenario } from "../../components/retirement/queries.js";
import { useStartRun } from "../../components/retirement/runActions.js";
import { RunSettingsForm, settingsFieldId } from "../../components/retirement/RunSettingsForm.js";
import { RenameScenarioDialog } from "../../components/retirement/ScenarioDialogs.js";
import { ScenarioHistory } from "../../components/retirement/ScenarioHistory.js";
import { Seg } from "../../components/retirement/Seg.js";
import { useUnsavedGuard } from "../../components/retirement/useUnsavedGuard.js";
import { Badge, Card, ErrorText, LoadErrors } from "../../components/ui.js";

type Tab = "changes" | "settings" | "history";
const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ["changes", "Changes"],
  ["settings", "Run settings"],
  ["history", "History"],
];
const isSettings = (i: { path: string }) => i.path.split(".")[0] === "settings";

/** One scenario (§5.3 and §5.4): what it changes in the profile, how it is run, and its history. */
export function ScenarioEditorPage() {
  const { id } = useParams();
  const today = useLocalToday();
  const scenario = useScenario(id, today);
  const profile = useRetirementProfile(today);
  const meta = useRetirementMeta();
  const error = (scenario.data === undefined ? scenario.error : null) ?? (profile.data === undefined ? profile.error : null) ?? (meta.data === undefined ? meta.error : null);
  if (error) return <ErrorText error={error} />;
  if (scenario.data === undefined || profile.data === undefined || meta.data === undefined || profile.data.doc === null) return <p className="muted">Loading…</p>;
  return <ScenarioEditor key={scenario.data.id} scenario={scenario.data} profile={{ ...profile.data, doc: profile.data.doc }} meta={meta.data} today={today} />;
}

type Profile = ProfileResponse & { doc: RetirementProfileDoc };

function ScenarioEditor({ scenario, profile, meta, today }: { scenario: ScenarioView; profile: Profile; meta: RetirementMeta; today: string }) {
  const qc = useQueryClient();
  const isViewer = useIsViewer();
  const rules = useRetirementRules(today);
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(([t]) => t === params.get("tab"))?.[0] ?? "changes";
  const openTab = (t: Tab) => setParams(t === "changes" ? {} : { tab: t }, { replace: true });

  /** What the edits started from; both forms are saved in one request, so they share its revisions. */
  const [base, setBase] = useState<ScenarioDraft & { settings: RunSettings }>(() => ({ ...startScenarioDraft(profile, scenario), settings: scenario.settings }));
  const [settings, setSettings] = useState(() => runSettingsForm(meta, scenario.settings));
  const parsed = useMemo(() => parseRunSettingsForm(settings, base.settings, meta), [settings, base.settings, meta]);
  const settingsEdited = !parsed.ok || !jsonEqual(parsed.settings, base.settings);

  const save = useMutation({
    mutationFn: (body: UpdateScenarioBody) => api<ScenarioView>(`/retirement/scenarios/${scenario.id}`, { method: "PATCH", body }),
    onSuccess: (saved) => adopt(profile, saved),
  });
  const revert = useMutation({
    mutationFn: (auditId: string) => api<ScenarioView>(`/retirement/scenarios/${scenario.id}/revert`, { method: "POST", body: { auditId, expectedRevision: base.scenarioRevision } }),
    onSuccess: (saved) => adopt(profile, saved),
  });
  const form = useProfileForm({
    initial: () => formOf(base.doc),
    baseline: profile.baseline,
    meta,
    today,
    readOnly: isViewer,
    serverIssues: scenario.issues,
    settings: parsed.ok ? parsed.settings : base.settings,
    profileDoc: base.profileDoc,
    refused: serverFieldError(save.error),
  });
  const { state, setState } = form;

  /** Both forms start again from a loaded or saved scenario. */
  const load = (p: Profile, s: ScenarioView) => {
    const draft = startScenarioDraft(p, s);
    setBase({ ...draft, settings: s.settings });
    setState(formOf(draft.doc));
    setSettings(runSettingsForm(meta, s.settings));
  };
  const adopt = (p: Profile, s: ScenarioView) => {
    load(p, s);
    qc.setQueryData(scenarioKey(s.id, today), s);
    invalidateRetirement(qc);
  };

  const unsaved = !isViewer && (hasEdits(state) || settingsEdited);
  useUnsavedGuard(unsaved);
  // Another window's save, or a changed profile: an unedited form follows it; an edited one keeps its revisions, so its save is refused.
  const moved = scenario.revision > base.scenarioRevision || profile.revision > base.profileRevision;
  useEffect(() => {
    if (moved && !unsaved) load(profile, scenario);
  });

  const reload = async () => {
    const [p, s] = await Promise.all([
      qc.fetchQuery({ queryKey: profileKey(today), queryFn: () => api<ProfileResponse>(`/retirement/profile${query({ today })}`), staleTime: 0 }),
      qc.fetchQuery({ queryKey: scenarioKey(scenario.id, today), queryFn: () => api<ScenarioView>(`/retirement/scenarios/${scenario.id}${query({ today })}`), staleTime: 0 }),
    ]);
    if (p.doc !== null) load({ ...p, doc: p.doc }, s);
    save.reset();
    revert.reset();
  };

  const names = changeNames(form.doc, profile.baseline);
  const changes = form.blocked.length > 0 && !isViewer ? null : draftChanges({ ...base, doc: form.doc }, names);
  const ruleSets = rules.data ? ruleSetOptions(rules.data) : meta.ruleSets.map((r) => ({ value: r.id, label: r.label, description: "" }));
  const settingsIssues = unsaved ? inlineIssues({ doc: form.doc, baseline: profile.baseline, settings: parsed.ok ? parsed.settings : base.settings }, meta, today).issues.filter(isSettings) : scenario.issues.filter(isSettings);
  const inputs = hintInputs(form.input, form.effective);
  const hints = inputs && strategyHints(inputs, parsed.ok ? parsed.settings : base.settings);

  const submit = (goTo?: (path: string) => void) => {
    const first = form.blocked[0];
    if (first) {
      openTab("changes");
      return goTo?.(first.path);
    }
    if (!parsed.ok) {
      openTab("settings");
      const field = parsed.errors[0]!.field;
      requestAnimationFrame(() => document.getElementById(settingsFieldId(field))?.focus());
      return;
    }
    save.mutate(
      { expectedRevision: base.scenarioRevision, doc: state.doc, profileRevision: base.profileRevision, settings: parsed.settings },
      {
        onError: (e) => {
          const at = serverFieldError(e);
          if (at && goTo) {
            openTab("changes");
            goTo(at.path);
          }
        },
      },
    );
  };
  const problems = form.blocked.length + (parsed.ok ? 0 : parsed.errors.length);
  const conflict = revisionConflictText(save.error ?? revert.error);
  const saveBar = (goTo?: (path: string) => void) => (
    <div className="ret-save">
      {conflict ? (
        <p className="notice row wrap" role="alert">
          {conflict}
          <button type="button" className="secondary" onClick={() => void reload()}>
            Reload
          </button>
        </p>
      ) : (
        <ErrorText error={save.error ?? revert.error} />
      )}
      <div className="row wrap">
        <button type="button" disabled={save.isPending || !(unsaved || base.overridesLost)} onClick={() => submit(goTo)}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
        {unsaved && (
          <button
            type="button"
            className="secondary"
            disabled={save.isPending}
            onClick={() => {
              if (!window.confirm("Discard your changes?")) return;
              save.reset();
              load(profile, scenario);
            }}
          >
            Discard
          </button>
        )}
        <span className="small" role="status">
          {problems > 0 ? (
            <span className="muted">
              {problems} {problems === 1 ? "field needs" : "fields need"} a value before this can be saved
            </span>
          ) : unsaved ? (
            <span className="muted">Unsaved changes</span>
          ) : save.isSuccess ? (
            "Saved."
          ) : null}
        </span>
      </div>
    </div>
  );

  return (
    <>
      <LoadErrors of={[rules]} />
      <ScenarioHead scenario={scenario} revision={base.scenarioRevision} isViewer={isViewer} onSaved={(s) => setBase((b) => ({ ...b, scenarioRevision: s.revision }))} />
      <RunPanel scenario={scenario} asOf={profile.baseline.asOf} today={today} isViewer={isViewer} unsaved={unsaved || base.overridesLost !== undefined} />
      {base.overridesLost && (
        <p className="notice ret-warn">
          This scenario's changes no longer fit the profile ({base.overridesLost.message}). The form shows the profile without them; saving replaces them.
        </p>
      )}
      <div className="ret-tabs">
        <Seg label="Parts of the scenario" options={TABS} value={tab} onChange={openTab} />
      </div>
      <div hidden={tab !== "changes"}>
        <Card title="What this scenario changes">
          {changes === null ? (
            <p className="muted">The list returns when every field has a value.</p>
          ) : changes.length === 0 ? (
            <p className="muted">Nothing: it is your profile as it stands. {!isViewer && "Change any value below; only the differences are kept."}</p>
          ) : (
            <>
              <ul className="ret-plain ret-chips">
                {changes.map((c) => (
                  <li key={c.path}>
                    <span>{c.label}</span>
                    {!isViewer && (
                      <button type="button" className="link small" aria-label={`Reset to profile: ${c.label}`} onClick={() => setState((s) => resetChange(s, base.profileDoc, c.path))}>
                        Reset
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {!isViewer && (
                <button type="button" className="secondary" onClick={() => setState((s) => ({ ...s, doc: base.profileDoc, drafts: {} }))}>
                  Reset everything to the profile
                </button>
              )}
            </>
          )}
        </Card>
        <ProfileForm form={form} settingsHref={`/retirement/scenarios/${scenario.id}?tab=settings`} footer={isViewer ? undefined : saveBar} />
      </div>
      {tab === "settings" &&
        (isViewer ? (
          <Card title="Run settings">
            <dl className="ret-assumptions">
              {settingsRows(scenario.settings, meta.ruleSets, { rates: bracketRates(rules.data) }).map((r) => (
                <div key={r.label}>
                  <dt className="muted">{r.label}</dt>
                  <dd>{r.value}</dd>
                </div>
              ))}
            </dl>
          </Card>
        ) : (
          <>
            <RunSettingsForm form={settings} onChange={setSettings} meta={meta} ruleSets={ruleSets} errors={parsed.ok ? [] : parsed.errors} issues={settingsIssues} rates={bracketRates(rules.data)} state={form.doc.state} hints={hints} threads={scenario.latestRun?.threads ?? null} />
            {saveBar()}
          </>
        ))}
      {tab === "history" && (
        <>
          {conflict ? <p className="notice">{conflict}</p> : <ErrorText error={revert.error} />}
          <ScenarioHistory
            id={scenario.id}
            doc={profile.doc}
            names={names}
            ruleSets={meta.ruleSets}
            pending={revert.isPending}
            onRevert={
              isViewer
                ? undefined
                : (auditId) => {
                    if (!window.confirm(unsaved ? "Revert, and discard your unsaved changes?" : "Put the scenario back to how it was before this change?")) return;
                    revert.mutate(auditId);
                  }
            }
          />
        </>
      )}
      <p className="small">
        <Link to="/retirement/scenarios">All scenarios</Link>
      </p>
    </>
  );
}

function ScenarioHead({ scenario, revision, isViewer, onSaved }: { scenario: ScenarioView; revision: number; isViewer: boolean; onSaved: (s: ScenarioView) => void }) {
  const [renaming, setRenaming] = useState(false);
  return (
    <>
      <div className="row space wrap ret-page-head">
        <div>
          <h2>
            {scenario.name} {scenario.isDefault && <Badge tone="info">default</Badge>} {scenario.archived && <Badge>archived</Badge>}
          </h2>
          {scenario.notes && <p className="muted small ret-note">{scenario.notes}</p>}
        </div>
        {!isViewer && (
          <button type="button" className="secondary" onClick={() => setRenaming(true)}>
            Name and notes
          </button>
        )}
      </div>
      {renaming && <RenameScenarioDialog scenario={scenario} revision={revision} onClose={() => setRenaming(false)} onSaved={onSaved} />}
    </>
  );
}

/** Run, on today's balances or the stored ones (§5.4), and the way to the latest result. */
function RunPanel({ scenario, asOf, today, isViewer, unsaved }: { scenario: ScenarioView; asOf: string; today: string; isViewer: boolean; unsaved: boolean }) {
  const [keep, setKeep] = useState(false);
  const start = useStartRun(scenario.id, today);
  const button = runButtonState({ isViewer, issues: scenario.issues, activeRunId: scenario.activeRunId, pending: start.isPending, unsaved });
  const run = scenario.latestRun;
  return (
    <section className="card ret-run" aria-label="Run">
      <div className="row wrap">
        {button.visible && (
          <>
            <button type="button" disabled={button.disabled} onClick={() => start.mutate({ keep })}>
              {start.isPending ? "Starting…" : "Run"}
            </button>
            <label className="inline ret-check small">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Keep the starting values of {shortDate(asOf)}
            </label>
          </>
        )}
        {scenario.activeRunId ? <Link to={`/retirement/runs/${scenario.activeRunId}`}>See the run in progress</Link> : run ? <Link to={`/retirement/runs/${run.id}`}>Latest run, {shortDate(run.finishedAt ?? run.createdAt)}</Link> : <span className="muted small">No run yet</span>}
      </div>
      {button.disabled && button.reason && !start.isPending && <p className="small muted">{button.reason}</p>}
      <ErrorText error={start.error} />
    </section>
  );
}
