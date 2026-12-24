import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { pathAndParents, stepCounts } from "../../lib/retirementProfileForm.js";
import { issueFieldId, issueLinks, PROFILE_STEPS, stepOfPath, type ProfileStepId } from "../../lib/retirementStates.js";
import { AccountsStep } from "./AccountsStep.js";
import { ProfileFormProvider, type ProfileFormApi } from "./formContext.js";
import { IncomeStep } from "./IncomeStep.js";
import { PeopleStep } from "./PeopleStep.js";
import { SavingsStep } from "./SavingsStep.js";
import { SocialSecurityStep } from "./SocialSecurityStep.js";
import { SpendingStep } from "./SpendingStep.js";
import "./retirement.css";

const STEPS: Record<ProfileStepId, () => ReactNode> = {
  people: PeopleStep,
  accounts: AccountsStep,
  income: IncomeStep,
  social_security: SocialSecurityStep,
  spending: SpendingStep,
  savings: SavingsStep,
};

/**
 * The profile document as a form in six steps (§5.2), one shown at a time, with everything wrong
 * with it listed above and linked to its field. The profile page and the scenario editor render it
 * with their own save rows in `footer`, which is given the way to a field by its path;
 * `settingsHref` is where the run settings' issues are fixed.
 */
export function ProfileForm({ form, footer, settingsHref, initialStep = "people" }: { form: ProfileFormApi; footer?: ((goTo: (path: string) => void) => ReactNode) | undefined; settingsHref?: string | undefined; initialStep?: ProfileStepId }) {
  const [step, setStep] = useState<ProfileStepId>(initialStep);
  const [target, setTarget] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const counts = stepCounts(form.issues, form.blocked);
  const index = PROFILE_STEPS.findIndex((s) => s.id === step);
  const Step = STEPS[step];

  // After the step is on the page: focus the issue's field, or the nearest part of the form that holds it.
  useEffect(() => {
    if (target === null) return;
    setTarget(null);
    const el = pathAndParents(target).map((p) => document.getElementById(issueFieldId(p))).find((e) => e !== null) ?? panel.current;
    if (!el) return;
    for (let d = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) d.open = true;
    el.scrollIntoView({ block: "center" });
    el.focus({ preventScroll: true });
  }, [target]);

  const go = (next: ProfileStepId) => {
    setStep(next);
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "start" });
  };
  const goTo = (path: string) => {
    const next = stepOfPath(path);
    if (next === "run_settings") return;
    setStep(next);
    setTarget(path);
  };

  return (
    <ProfileFormProvider value={form}>
      <IssueList form={form} onOpen={goTo} settingsHref={settingsHref} />
      <nav className="ret-steps" aria-label="Profile steps">
        <ol>
          {PROFILE_STEPS.map((s, i) => {
            const c = counts[s.id];
            const note = [c.errors > 0 && `${c.errors} to fix`, c.warnings > 0 && `${c.warnings} to check`].filter(Boolean).join(", ");
            return (
              <li key={s.id}>
                <button type="button" className={s.id === step ? "active" : ""} aria-current={s.id === step ? "step" : undefined} onClick={() => go(s.id)}>
                  <span>
                    {i + 1}. {s.label}
                  </span>
                  {note && <span className={`ret-step-note ${c.errors > 0 ? "bad" : "warn"}`}>{note}</span>}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
      <div className="stack ret-panel" ref={panel} tabIndex={-1} role="group" aria-label={PROFILE_STEPS[index]!.label}>
        <Step />
        <div className="row space">
          <button type="button" className="secondary" disabled={index === 0} onClick={() => go(PROFILE_STEPS[index - 1]!.id)}>
            Back
          </button>
          <button type="button" className="secondary" disabled={index === PROFILE_STEPS.length - 1} onClick={() => go(PROFILE_STEPS[index + 1]!.id)}>
            Next
          </button>
        </div>
      </div>
      {footer?.(goTo)}
    </ProfileFormProvider>
  );
}

/** Everything the plan says about the document, errors first, each linked to its field (§5.2). */
export function IssueList({ form, onOpen, settingsHref }: { form: ProfileFormApi; onOpen: (path: string) => void; settingsHref?: string | undefined }) {
  const links = issueLinks(form.issues);
  if (links.length === 0) return null;
  const label = (step: string) => (step === "run_settings" ? "Run settings" : (PROFILE_STEPS.find((s) => s.id === step)?.label ?? ""));
  const errors = links.filter((l) => l.severity === "error");
  const warnings = links.filter((l) => l.severity !== "error");
  const items = (list: typeof links) => (
    <ul className="ret-plain ret-issue-list">
      {list.map((l, i) => (
        <li key={i}>
          <span className={l.severity === "error" ? "error" : ""}>{l.message}</span>{" "}
          {l.step !== "run_settings" ? (
            <button type="button" className="link small" onClick={() => onOpen(l.path)}>
              {label(l.step)}
            </button>
          ) : settingsHref ? (
            <Link className="small" to={settingsHref}>
              {label(l.step)}
            </Link>
          ) : (
            <span className="muted small">{label(l.step)}</span>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <section className="card ret-issues" aria-label="Plan checks">
      {errors.length > 0 && (
        <>
          <h2>
            {errors.length} {errors.length === 1 ? "thing" : "things"} to fix before the plan can run
          </h2>
          {items(errors)}
        </>
      )}
      {warnings.length > 0 && (
        <details open={errors.length === 0 && warnings.length <= 4}>
          <summary>
            {warnings.length} {warnings.length === 1 ? "thing" : "things"} to check
          </summary>
          {items(warnings)}
        </details>
      )}
    </section>
  );
}
