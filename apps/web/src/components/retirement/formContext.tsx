import { createContext, useCallback, useContext, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type { EffectiveInputsView, PlanIssue, RetirementBaseline, RetirementMeta, RetirementProfileDoc, RunSettings, SimInput } from "@meridian/shared";
import { inlineIssues, setAt, valueAt } from "../../lib/retirementForms.js";
import { changedPaths, draftErrors, formIssues, isDirty, isPathChanged, setValue, settle, startYearOf, typeValue, type Draft, type Parsed, type ProfileFormState } from "../../lib/retirementProfileForm.js";

/**
 * The profile form's shared state (strategies-outputs-web §5.2 and §5.3). `useProfileForm` holds
 * the document being edited and resolves it in the browser on every edit; the step components and
 * the fields read it through `ProfileFormContext`. The scenario editor uses the same form: it
 * passes the profile's document as `profileDoc`, and every changed field then shows the profile's
 * value and "Reset to profile".
 */
export interface ProfileFormApi {
  state: ProfileFormState;
  doc: RetirementProfileDoc;
  baseline: RetirementBaseline;
  meta: RetirementMeta;
  today: string;
  startYear: number;
  /** The viewer: values and hints, no controls. */
  readOnly: boolean;
  /** The draft's effective starting values and, when it resolves without an error, its frozen input. */
  effective: EffectiveInputsView | undefined;
  input: SimInput | undefined;
  /** Base and essential spending as live data gives them; null when the ledger is too short. */
  liveSpending: { baseCents: string; essentialCents: string } | null;
  issues: PlanIssue[];
  /** The fields that block the save. */
  blocked: Array<{ path: string; message: string }>;
  dirty: boolean;
  /** A transition of the state (`addIncome`, `removeSecondPerson`, …). */
  update: (fn: (state: ProfileFormState) => ProfileFormState) => void;
  set: (path: string, value: unknown) => void;
  type: (path: string, value: unknown, parsed: Parsed) => void;
  settle: (path: string) => void;
  draft: (path: string) => Draft | undefined;
  /** Why the field blocks the save, or what the server refused in it. */
  errorAt: (path: string) => string | undefined;
  issuesAt: (path: string) => PlanIssue[];
  /** Scenario editor only: whether the field differs from the profile, and the profile's value. */
  changed: (path: string) => boolean;
  profileValue: (path: string) => unknown;
  resetToProfile: (path: string) => void;
}

const Context = createContext<ProfileFormApi | null>(null);
export const ProfileFormProvider = Context.Provider;

export function useForm(): ProfileFormApi {
  const form = useContext(Context);
  if (form === null) throw new Error("a retirement form field needs a ProfileFormProvider");
  return form;
}

export interface ProfileFormOptions {
  initial: ProfileFormState | (() => ProfileFormState);
  baseline: RetirementBaseline;
  meta: RetirementMeta;
  today: string;
  readOnly: boolean;
  /** The server's issues for the document as loaded. */
  serverIssues: readonly PlanIssue[];
  /** The run settings the plan is resolved with; a new scenario's by default. */
  settings?: RunSettings | undefined;
  /** The scenario editor: the profile the scenario changes. */
  profileDoc?: RetirementProfileDoc | undefined;
  /** The field the server refused at the last save (`serverFieldError`). */
  refused?: { path: string; message: string } | null | undefined;
}

export function useProfileForm(o: ProfileFormOptions): ProfileFormApi & { setState: Dispatch<SetStateAction<ProfileFormState>> } {
  const { baseline, meta, today, readOnly, serverIssues, profileDoc } = o;
  const settings = o.settings ?? meta.defaultSettings;
  const [state, setState] = useState(o.initial);
  const doc = state.doc;

  const resolved = useMemo(() => inlineIssues({ doc, baseline, settings }, meta, today), [doc, baseline, settings, meta, today]);
  const liveSpending = useMemo(() => {
    if (baseline.window.monthsWithData < 3) return null;
    const live = setAt(setAt(doc, "spending.base", { mode: "live" }), "spending.essential", { mode: "live" });
    const effective = inlineIssues({ doc: live, baseline, settings }, meta, today).effective;
    return effective === undefined ? null : { baseCents: effective.baseSpendingCents, essentialCents: effective.essentialSpendingCents };
  }, [doc, baseline, settings, meta, today]);
  const issues = useMemo(() => formIssues({ state, server: serverIssues, inline: resolved.issues }), [state, serverIssues, resolved]);
  const changes = useMemo(() => (profileDoc === undefined ? [] : changedPaths(profileDoc, doc)), [profileDoc, doc]);

  const blocked = useMemo(() => draftErrors(state), [state]);

  const update = useCallback((fn: (s: ProfileFormState) => ProfileFormState) => setState(fn), []);
  const profileValue = (path: string) => (profileDoc === undefined ? undefined : valueAt(profileDoc, path));
  return {
    state,
    setState,
    doc,
    baseline,
    meta,
    today,
    startYear: startYearOf(baseline),
    readOnly,
    effective: resolved.effective,
    input: resolved.input,
    liveSpending,
    issues,
    blocked,
    dirty: isDirty(state),
    update,
    set: (path, value) => setState((s) => setValue(s, path, value)),
    type: (path, value, parsed) => setState((s) => typeValue(s, path, value, parsed)),
    settle: (path) => setState((s) => settle(s, path)),
    draft: (path) => state.drafts[path],
    errorAt: (path) => blocked.find((e) => e.path === path)?.message ?? (o.refused?.path === path ? o.refused.message : undefined),
    issuesAt: (path) => issues.filter((i) => i.path === path),
    changed: (path) => isPathChanged(changes, path),
    profileValue,
    resetToProfile: (path) => setState((s) => setValue(s, path, profileValue(path))),
  };
}
