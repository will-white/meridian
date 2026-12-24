import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { ProfileResponse, PutProfileBody, RetirementMeta } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { shortDate } from "../../lib/format.js";
import { adoptProfile, formOf, formOfProfile, hasEdits, serverFieldError } from "../../lib/retirementProfileForm.js";
import { profilePageState, revisionConflictText, type ProfilePageState } from "../../lib/retirementStates.js";
import { useLocalToday } from "../../lib/useLocalToday.js";
import { BaselineBanner } from "../../components/retirement/BaselineBanner.js";
import { useProfileForm } from "../../components/retirement/formContext.js";
import { ProfileForm } from "../../components/retirement/ProfileForm.js";
import { invalidateRetirement, profileKey, useRetirementMeta, useRetirementProfile } from "../../components/retirement/queries.js";
import { useUnsavedGuard } from "../../components/retirement/useUnsavedGuard.js";
import { useIsViewer } from "../../components/investments/queries.js";
import { Empty, ErrorText } from "../../components/ui.js";

/** The household's retirement profile: the setup wizard until it is saved, the same form afterwards (§5.2, inputs §5). */
export function ProfilePage() {
  const today = useLocalToday();
  const isViewer = useIsViewer();
  const profile = useRetirementProfile(today);
  const meta = useRetirementMeta();
  // A failed background refetch does not take the form away.
  const error = (profile.data === undefined ? profile.error : null) ?? (meta.data === undefined ? meta.error : null);
  const page = profilePageState({ isViewer, profile: profile.data, error });
  switch (page.kind) {
    case "loading":
      return <p className="muted">Loading…</p>;
    case "error":
      return <ErrorText error={page.error} />;
    case "empty":
      return <Empty>{page.text}</Empty>;
    case "form":
      return meta.data === undefined ? <p className="muted">Loading…</p> : <ProfileEditor page={page} profile={profile.data!} meta={meta.data} today={today} />;
  }
}

function ProfileEditor({ page, profile, meta, today }: { page: Extract<ProfilePageState, { kind: "form" }>; profile: ProfileResponse; meta: RetirementMeta; today: string }) {
  const qc = useQueryClient();
  const [revision, setRevision] = useState(profile.revision);
  const save = useMutation({
    mutationFn: (body: PutProfileBody) => api<ProfileResponse>("/retirement/profile", { method: "PUT", body }),
    onSuccess: (saved) => {
      setState(formOfProfile(saved));
      setRevision(saved.revision);
      qc.setQueryData(profileKey(today), saved);
      invalidateRetirement(qc);
    },
  });
  const form = useProfileForm({
    initial: () => formOfProfile(profile),
    baseline: profile.baseline,
    meta,
    today,
    readOnly: page.readOnly,
    serverIssues: profile.issues,
    refused: serverFieldError(save.error),
  });
  const { state, setState } = form;
  const unsaved = !page.readOnly && hasEdits(state);
  useUnsavedGuard(unsaved);

  useEffect(() => {
    const next = adoptProfile({ state, revision }, profile);
    if (next.revision === revision) return;
    setState(next.state);
    setRevision(next.revision);
  }, [profile, state, revision, setState]);

  const reload = async () => {
    const latest = await qc.fetchQuery({ queryKey: profileKey(today), queryFn: () => api<ProfileResponse>(`/retirement/profile${query({ today })}`), staleTime: 0 });
    setState(formOfProfile(latest));
    setRevision(latest.revision);
    save.reset();
  };
  const submit = (goTo: (path: string) => void) => {
    const first = form.blocked[0];
    if (first) return goTo(first.path);
    save.mutate(
      { doc: state.doc, expectedRevision: revision, today },
      {
        onError: (e) => {
          const at = serverFieldError(e);
          if (at) goTo(at.path);
        },
      },
    );
  };
  const conflict = revisionConflictText(save.error);

  return (
    <>
      <div className="row space wrap ret-page-head">
        <h2>{page.creating ? "Set up your retirement plan" : "Profile"}</h2>
        {!page.creating && profile.updatedAt && <span className="muted small">Saved {shortDate(profile.updatedAt)}</span>}
      </div>
      {page.banner && <p className="notice">{page.banner}</p>}
      <BaselineBanner profile={profile} today={today} isViewer={page.readOnly} />
      {page.notices.map((n) => (
        <p key={n.text} className="notice">
          {n.text}
          {n.link && (
            <>
              {" "}
              (<Link to={n.link.to}>{n.link.label}</Link>)
            </>
          )}
        </p>
      ))}
      <ProfileForm
        form={form}
        settingsHref={profile.defaultScenarioId === null ? undefined : `/retirement/scenarios/${profile.defaultScenarioId}?tab=settings`}
        footer={
          page.readOnly
            ? undefined
            : (goTo) => (
                <div className="ret-save">
                  {conflict ? (
                    <p className="notice row wrap" role="alert">
                      {conflict}
                      <button type="button" className="secondary" onClick={() => void reload()}>
                        Reload
                      </button>
                    </p>
                  ) : (
                    <ErrorText error={save.error} />
                  )}
                  <div className="row wrap">
                    <button type="button" disabled={save.isPending || !form.dirty} onClick={() => submit(goTo)}>
                      {save.isPending ? "Saving…" : page.creating ? "Save the plan" : "Save"}
                    </button>
                    {!page.creating && unsaved && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={save.isPending}
                        onClick={() => {
                          if (!window.confirm("Discard your changes?")) return;
                          save.reset();
                          setState(formOf(state.loaded));
                        }}
                      >
                        Discard
                      </button>
                    )}
                    <span className="small" role="status">
                      {form.blocked.length > 0 ? (
                        <span className="muted">
                          {form.blocked.length} {form.blocked.length === 1 ? "field needs" : "fields need"} a value before this can be saved
                        </span>
                      ) : save.isSuccess && !unsaved ? (
                        "Saved."
                      ) : unsaved ? (
                        <span className="muted">Unsaved changes</span>
                      ) : null}
                    </span>
                  </div>
                </div>
              )
        }
      />
      {profile.scenarioIssues.length > 0 && (
        <section className="card" aria-label="Scenarios to check">
          <h2>Scenarios with something to check</h2>
          <ul className="ret-plain">
            {profile.scenarioIssues.map((s) => (
              <li key={s.scenarioId}>
                <strong>{s.name}</strong>: {s.issues.map((i) => i.message).join(" ")}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
