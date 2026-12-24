import type { ReactNode } from "react";
import type { PlanIssue, RetirementMeta, StrategyKind } from "@meridian/shared";
import type { StrategyHint } from "../../lib/retirement.js";
import { COHORT_CHOICES, pathsField, presetChoices, RETURN_MODEL_CHOICES, type FieldError, type ParametricForm, type RunSettingsForm as SettingsForm, type StrategyFields } from "../../lib/retirementForms.js";
import { ruleSetOptions, STRATEGY_CARDS } from "../../lib/retirementStates.js";
import { Card } from "../ui.js";

export interface RunSettingsFormProps {
  form: SettingsForm;
  onChange: (next: SettingsForm) => void;
  meta: RetirementMeta;
  ruleSets: ReturnType<typeof ruleSetOptions>;
  errors: readonly FieldError[];
  /** The plan's issues about the run settings. */
  issues: readonly PlanIssue[];
  hints: Record<StrategyKind, StrategyHint> | null;
  /** What the scenario's latest run used. */
  threads: number | null;
}

/** The element id of a run-settings field, for the save's jump to the first problem. */
export const settingsFieldId = (field: string) => `ret-set-${field.replaceAll(".", "-")}`;

/** The fields the form itself puts a message beside; every other problem is listed on top. */
const SHOWN = /^(paths|seed|meanBlockYears|cashReserve|custom\.(stocks|bonds|bills|inflation)\.(mean|vol)|strategy\.\w+)$/;

type StrategyText = { [K in keyof StrategyFields]: StrategyFields[K] extends string ? K : never }[keyof StrategyFields];

/** Each strategy's own numbers (§5.4), in the order the rule uses them. */
const STRATEGY_FIELDS: Record<StrategyKind, ReadonlyArray<{ field: StrategyText; label: string; unit?: "%"; hint?: string }>> = {
  constant_dollar: [],
  fixed_percentage: [{ field: "fixedRate", label: "Percentage of the portfolio", unit: "%" }],
  guardrails: [
    { field: "upperBand", label: "Cut when the rate is above the first by", unit: "%" },
    { field: "cut", label: "Cut by", unit: "%" },
    { field: "lowerBand", label: "Raise when the rate is below the first by", unit: "%" },
    { field: "raise", label: "Raise by", unit: "%" },
    { field: "preservationCutoffYears", label: "No cuts in the last years", hint: "Counted back from the planning age" },
    { field: "planningAge", label: "Planning age" },
  ],
  vpw: [
    { field: "stockReal", label: "Stock growth after inflation", unit: "%" },
    { field: "bondReal", label: "Bond growth after inflation", unit: "%" },
    { field: "lastWithdrawalAge", label: "Last age with a withdrawal" },
    { field: "maxRate", label: "Highest percentage", unit: "%" },
  ],
  floor_ceiling: [
    { field: "floorCeilingRate", label: "Percentage of the portfolio", unit: "%", hint: "Blank: your plan's own percentage" },
    { field: "floor", label: "At most below the plan", unit: "%" },
    { field: "ceiling", label: "At most above the plan", unit: "%" },
  ],
};

const ASSETS = [
  ["stocks", "Stocks"],
  ["bonds", "Bonds"],
  ["bills", "Cash"],
  ["inflation", "Inflation"],
] as const;

/** One choice of a set as a card with its radio button; what belongs to the choice opens inside it. */
function Choice({ name, checked, onSelect, label, summary, children }: { name: string; checked: boolean; onSelect: () => void; label: string; summary: string; children?: ReactNode }) {
  return (
    <div className={`ret-choice ${checked ? "selected" : ""}`}>
      <label className="inline ret-check">
        <input type="radio" name={name} checked={checked} onChange={onSelect} />
        <span>
          <strong>{label}</strong>
          <span className="small muted ret-choice-text">{summary}</span>
        </span>
      </label>
      {children}
    </div>
  );
}

/** How the scenario is simulated (§5.4): the return model, the strategy, the withdrawals and taxes, the run itself. */
export function RunSettingsForm({ form, onChange, meta, ruleSets, errors, issues, hints, threads }: RunSettingsFormProps) {
  const set = (patch: Partial<SettingsForm>) => onChange({ ...form, ...patch });
  const setStrategy = (patch: Partial<StrategyFields>) => set({ strategyFields: { ...form.strategyFields, ...patch } });
  const field = (name: string, label: string, value: string, onValue: (v: string) => void, o: { unit?: "%" | "$" | undefined; hint?: string | undefined; disabled?: boolean; wide?: boolean } = {}) => {
    const error = errors.find((e) => e.field === name)?.message;
    const id = settingsFieldId(name);
    return (
      <div className="ret-field" key={name}>
        <label>
          {label}
          <span className="row ret-control">
            {o.unit === "$" && <span className="muted">$</span>}
            <input id={id} className={o.wide ? "ret-money" : "ret-short"} inputMode="decimal" autoComplete="off" disabled={o.disabled} value={value} aria-invalid={error !== undefined || undefined} aria-describedby={error ? `${id}-error` : undefined} onChange={(e) => onValue(e.target.value)} />
            {o.unit === "%" && <span className="muted">%</span>}
          </span>
        </label>
        {o.hint && <span className="muted small">{o.hint}</span>}
        {error && (
          <p id={`${id}-error`} className="error small ret-issue">
            {error}
          </p>
        )}
      </div>
    );
  };
  const other = errors.filter((e) => !SHOWN.test(e.field));
  const paths = pathsField(form);
  const rule = ruleSets.find((r) => r.value === form.taxRuleSet);
  return (
    <>
      {(issues.length > 0 || other.length > 0) && (
        <section className="card ret-issues" aria-label="Run settings checks">
          <ul className="ret-plain">
            {issues.map((i, k) => (
              <li key={k} className={i.severity === "error" ? "error" : "tone-warn"}>
                {i.message}
              </li>
            ))}
            {other.map((e) => (
              <li key={e.field} className="error">
                {e.message}
              </li>
            ))}
          </ul>
        </section>
      )}
      <Card title="Return model">
        <div className="ret-choices" role="radiogroup" aria-label="Return model">
          {RETURN_MODEL_CHOICES.map((c) => (
            <Choice key={c.value} name="ret-model" checked={form.model === c.value} onSelect={() => set({ model: c.value })} label={c.label} summary={c.summary}>
              {form.model === c.value && c.value === "historical" && (
                <fieldset className="ret-options">
                  <legend className="small muted">Which start years</legend>
                  {COHORT_CHOICES.map((o) => (
                    <label key={o.value} className="inline ret-check small">
                      <input type="radio" name="ret-cohorts" checked={form.cohorts === o.value} onChange={() => set({ cohorts: o.value })} /> {o.label}
                    </label>
                  ))}
                </fieldset>
              )}
              {form.model === c.value && c.value === "bootstrap" && <div className="ret-options">{field("meanBlockYears", "Average block, years", form.meanBlockYears, (v) => set({ meanBlockYears: v }))}</div>}
              {form.model === c.value && c.value === "parametric" && (
                <div className="ret-options">
                  <label>
                    Returns
                    <select value={form.preset} onChange={(e) => set({ preset: e.target.value as SettingsForm["preset"] })}>
                      {presetChoices(meta).map((p) => (
                        <option key={p.value} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {form.preset === "custom" && <CustomReturns custom={form.custom} onChange={(custom) => set({ custom })} field={field} />}
                </div>
              )}
            </Choice>
          ))}
          {form.model === "fixed" && <p className="muted small">This scenario uses the fixed test model. Choose a model above to replace it.</p>}
        </div>
      </Card>
      <Card title="Spending strategy">
        <div className="ret-choices" role="radiogroup" aria-label="Spending strategy">
          {STRATEGY_CARDS.map((c) => {
            const checked = form.strategy === c.kind;
            const h = hints?.[c.kind];
            return (
              <Choice key={c.kind} name="ret-strategy" checked={checked} onSelect={() => set({ strategy: c.kind })} label={c.label} summary={c.summary}>
                {h?.hint && <p className="small ret-choice-hint">{h.hint}</p>}
                {checked && (
                  <div className="ret-options">
                    {STRATEGY_FIELDS[c.kind].length > 0 && <div className="ret-fields">{STRATEGY_FIELDS[c.kind].map((f) => field(`strategy.${f.field}`, f.label, form.strategyFields[f.field], (v) => setStrategy({ [f.field]: v }), { unit: f.unit, hint: f.hint }))}</div>}
                    {c.kind === "guardrails" && (
                      <label className="inline ret-check">
                        <input type="checkbox" checked={form.strategyFields.skipInflationAfterLoss} onChange={(e) => setStrategy({ skipInflationAfterLoss: e.target.checked })} /> Skip the inflation raise after a losing year
                      </label>
                    )}
                    {h?.note && <p className="small muted ret-issue">{h.note}</p>}
                  </div>
                )}
              </Choice>
            );
          })}
        </div>
      </Card>
      <Card title="Withdrawals and taxes">
        <p>Cash, then taxable, then pre-tax, then Roth; penalties last.</p>
        <div className="ret-fields">
          {field("cashReserve", "Cash to keep on hand", form.cashReserve, (v) => set({ cashReserve: v }), { unit: "$", hint: "In today's dollars; spent only after everything else without a penalty", wide: true })}
          <div className="ret-field">
            <label>
              Taxable accounts
              <select value={form.taxableRebalance} onChange={(e) => set({ taxableRebalance: e.target.value as SettingsForm["taxableRebalance"] })}>
                <option value="full">Rebalance every year</option>
                <option value="flows_only">Trade only for the year's flows</option>
              </select>
            </label>
            <span className="muted small">Rebalancing a taxable account realizes gains</span>
          </div>
          <div className="ret-field">
            <label>
              Tax rule set
              <select value={form.taxRuleSet} onChange={(e) => set({ taxRuleSet: e.target.value })}>
                {rule === undefined && <option value={form.taxRuleSet}>{form.taxRuleSet}</option>}
                {ruleSets.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>
            {rule && <span className="muted small">{rule.description}</span>}
          </div>
          <div className="ret-field">
            <label className="inline ret-check">
              <input type="checkbox" checked={form.includePayrollTax} onChange={(e) => set({ includePayrollTax: e.target.checked })} /> Subtract payroll tax from wages
            </label>
          </div>
        </div>
        <p className="muted small">Roth conversions are part of the plan: see "Savings" under Changes.</p>
      </Card>
      <Card title="The run">
        <div className="ret-fields">
          {field("paths", "Simulated futures", paths.disabled ? "" : form.paths, (v) => set({ paths: v }), { disabled: paths.disabled, hint: paths.note ?? "100 to 100,000", wide: true })}
          {field("seed", "Seed", form.seed, (v) => set({ seed: v }), { hint: "The same seed and inputs give the same result", wide: true })}
          <div className="ret-field">
            <span className="muted small">Threads</span>
            <span>{threads === null ? "Set by the server" : `${threads} in the latest run (set by the server)`}</span>
          </div>
        </div>
      </Card>
    </>
  );
}

type Field = (name: string, label: string, value: string, onValue: (v: string) => void, o?: { unit?: "%" | undefined }) => ReactNode;

function CustomReturns({ custom, onChange, field }: { custom: ParametricForm; onChange: (next: ParametricForm) => void; field: Field }) {
  return (
    <>
      <label>
        The means are
        <select value={custom.meanKind} onChange={(e) => onChange({ ...custom, meanKind: e.target.value as ParametricForm["meanKind"] })}>
          <option value="geometric">Compound (geometric) averages</option>
          <option value="arithmetic">Simple (arithmetic) averages</option>
        </select>
      </label>
      {ASSETS.map(([asset, label]) => (
        <div key={asset} className="ret-pairline">
          {field(`custom.${asset}.mean`, `${label}, mean a year`, custom[asset].mean, (v) => onChange({ ...custom, [asset]: { ...custom[asset], mean: v } }), { unit: "%" })}
          {field(`custom.${asset}.vol`, "Volatility", custom[asset].vol, (v) => onChange({ ...custom, [asset]: { ...custom[asset], vol: v } }), { unit: "%" })}
        </div>
      ))}
      <p className="muted small">Before inflation is taken out. Correlations and persistence come from the US record.</p>
    </>
  );
}
