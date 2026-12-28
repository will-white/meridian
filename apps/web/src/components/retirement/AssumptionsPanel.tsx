import type { RetirementMeta, RetirementRulesView, SimInput, SimRunDetail } from "@meridian/shared";
import { shortDate } from "../../lib/format.js";
import { bracketRates } from "../../lib/retirementRules.js";
import { describeAssumptions, type AssumptionContext } from "../../lib/retirementAssumptions.js";

/** What the run assumed (§5.5 item 8): the date, versions and warnings always, the whole list when opened. */
export function AssumptionsPanel({ run, input, meta, rules }: { run: SimRunDetail; input: SimInput; meta: RetirementMeta | undefined; rules: RetirementRulesView | undefined }) {
  const context: AssumptionContext = { summary: run.summary, warnings: run.warnings };
  if (meta !== undefined) context.ruleSets = meta.ruleSets;
  if (rules !== undefined) Object.assign(context, { lastPublishedYear: rules.lastPublishedYear, notModelled: rules.notModelled, rates: bracketRates(rules) } satisfies AssumptionContext);
  const all = describeAssumptions(input, run, context);
  const warnings = [...new Set(all.filter((a) => a.group === "Warnings").map((a) => a.value))];
  const groups = [...new Set(all.map((a) => a.group))].filter((g) => g !== "Warnings");
  return (
    <section className="card" aria-label="Assumptions">
      <header className="card-head">
        <h2>Assumptions</h2>
      </header>
      <p className="small">
        Balances as of {shortDate(input.meta.asOf)} · engine {run.engineVersion ?? "—"} · data {run.dataVersion}
      </p>
      {warnings.length > 0 && (
        <ul className="errors">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <details className="ret-details">
        <summary>Everything this run assumed</summary>
        <div className="ret-stack">
          {groups.map((g) => (
            <div key={g}>
              <h3>{g}</h3>
              <dl className="ret-assumptions">
                {all
                  .filter((a) => a.group === g)
                  .map((a, i) => (
                    <div key={i}>
                      <dt className="muted">{a.label}</dt>
                      <dd>{a.value}</dd>
                    </div>
                  ))}
              </dl>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}
