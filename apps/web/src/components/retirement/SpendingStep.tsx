import { money } from "../../lib/format.js";
import { essentialsShareText, spendingEvidence } from "../../lib/retirementForms.js";
import { addGoal, addPhase, MAX_PHASES, peopleOptions, removePhase, typedProvenance } from "../../lib/retirementProfileForm.js";
import { Card } from "../ui.js";
import { CheckField, IssueAnchor, MoneyField, PercentField, SeedHintText, SelectField, TextField, WholeField } from "./fields.js";
import { useForm } from "./formContext.js";
import { DOLLAR_OPTIONS } from "./IncomeStep.js";

/** A yearly amount from live data, or typed instead (inputs §5: evidence, provenance and "use my own number"). */
function LiveAmount({ path, label, liveCents, evidence }: { path: "spending.base" | "spending.essential"; label: string; liveCents: string | undefined; evidence: string }) {
  const form = useForm();
  const setting = path === "spending.base" ? form.doc.spending.base : form.doc.spending.essential;
  const live = setting.mode === "live";
  return (
    <IssueAnchor path={path} className="ret-live">
      {live ? (
        <>
          <span className="small">{label}</span>
          <strong className="ret-figure">{liveCents === undefined ? "Not enough history" : `${money(liveCents)} a year`}</strong>
          {liveCents !== undefined && <span className="muted small">{evidence}</span>}
          <span className="row wrap">
            {liveCents !== undefined && <SeedHintText provenance="live" valueCents={liveCents} />}
            {!form.readOnly && (
              <button type="button" className="link small" onClick={() => form.set(path, { mode: "manual", annualCents: liveCents ?? "0" })}>
                Use my own number
              </button>
            )}
          </span>
        </>
      ) : (
        <>
          <MoneyField path={`${path}.annualCents`} label={`${label} a year`} unit="$" hint="Today's dollars." />
          <SeedHintText provenance={typedProvenance(form.changed(path))} valueCents={setting.annualCents} liveCents={liveCents} onUseLive={() => form.set(path, { mode: "live" })} />
          {liveCents === undefined && !form.readOnly && (
            <button type="button" className="link small ret-add" onClick={() => form.set(path, { mode: "live" })}>
              Use live data when there is enough
            </button>
          )}
        </>
      )}
    </IssueAnchor>
  );
}

function Categories() {
  const form = useForm();
  const { byCategory, uncategorized } = form.baseline.spending;
  const excluded = form.doc.spending.excludedCategoryIds;
  const measured = form.doc.spending.base.mode === "live" || form.doc.spending.essential.mode === "live";
  if (byCategory.length === 0 && uncategorized.count === 0) return null;
  const count = Object.keys(excluded).length;
  return (
    <details className="ret-details">
      <summary>
        What is counted: {byCategory.length} {byCategory.length === 1 ? "category" : "categories"}
        {count > 0 && `, ${count} left out`}
      </summary>
      <p className="muted small">
        Leave out what will not continue in retirement, such as a mortgage that will be paid off.{!measured && " The amounts above are typed, so this list changes nothing now."}
      </p>
      <ul className="ret-plain ret-categories">
        {byCategory.map((c) => (
          <li key={c.categoryId} className="row space">
            <CheckField
              path={`spending.excludedCategoryIds.${c.categoryId}`}
              label={c.name}
              checked={excluded[c.categoryId] !== true}
              onChange={(on) => form.set(`spending.excludedCategoryIds.${c.categoryId}`, on ? undefined : true)}
              show={(v) => (v === true ? "left out" : "counted")}
            />
            <span className="num small">
              {money(c.cents)}
              {c.bucket === "bills" && <span className="muted"> bill</span>}
            </span>
          </li>
        ))}
        {uncategorized.count > 0 && (
          <li className="row space">
            <CheckField path="spending.includeUncategorized" label={`Uncategorized (${uncategorized.count})`} />
            <span className="num small">
              {money(uncategorized.outflowCents)} <span className="muted">out, {money(uncategorized.inflowCents)} in</span>
            </span>
          </li>
        )}
      </ul>
    </details>
  );
}

function Phases() {
  const form = useForm();
  const { phases } = form.doc.spending;
  const people = peopleOptions(form.doc);
  const base = form.effective?.baseSpendingCents;
  return (
    <Card title="Spending over time">
      <IssueAnchor path="spending.phases">
        <p className="muted small">Many households spend less as they age. Each phase is a share of the yearly spending above; at 100% nothing changes.</p>
        {people.length > 1 && (
          <div className="ret-fields">
            <SelectField path="spending.phaseAnchor" label="Ages are" options={people.map((p) => ({ value: p.value, label: `${p.label}'s` }))} />
          </div>
        )}
        <ol className="ret-items">
          {phases.map((phase, i) => (
            <li key={i} className="ret-item ret-phase">
              <TextField path={`spending.phases.${i}.label`} label="Name" max={40} message="Enter a name" />
              <WholeField path={`spending.phases.${i}.fromAge`} label="From age" min={40} max={110} what="an age" />
              <PercentField path={`spending.phases.${i}.multiplierBp`} label="Share of spending" minBp={0} maxBp={20000} hint={base === undefined ? undefined : `${money(((BigInt(base) * BigInt(phase.multiplierBp)) / 10000n).toString())} a year`} />
              {!form.readOnly && (
                <button type="button" className="link danger small" aria-label={`Remove ${phase.label || `phase ${i + 1}`}`} onClick={() => form.update((s) => removePhase(s, i))}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ol>
        {!form.readOnly && phases.length < MAX_PHASES && (
          <button type="button" className="secondary" onClick={() => form.update(addPhase)}>
            Add a phase
          </button>
        )}
      </IssueAnchor>
      {people.length > 1 && (
        <div className="ret-fields">
          <PercentField path="spending.survivorBp" label="Share of spending after a first death" minBp={0} maxBp={10000} />
        </div>
      )}
    </Card>
  );
}

function Goals() {
  const form = useForm();
  const goals = Object.entries(form.doc.spending.goals).sort((a, b) => a[1].year - b[1].year || (a[0] < b[0] ? -1 : 1));
  return (
    <Card title="One-time and repeating goals">
      <IssueAnchor path="spending.goals">
        <p className="muted small">Large purchases on top of the yearly spending: a car every ten years, a roof, a trip.</p>
        <ul className="ret-items">
          {goals.map(([id, goal]) => {
            const at = `spending.goals.${id}`;
            return (
              <li key={id} className="ret-item">
                <IssueAnchor path={at}>
                  <div className="ret-fields">
                    <TextField path={`${at}.name`} label="Name" max={60} message="Enter a name" />
                    <WholeField path={`${at}.year`} label="Year" min={form.startYear} max={2199} what="a year" />
                    <MoneyField path={`${at}.amountCents`} label="Amount" unit="$" />
                    <SelectField path={`${at}.dollars`} label="The amount is in" options={DOLLAR_OPTIONS} />
                    {goal.repeat && (
                      <>
                        <WholeField path={`${at}.repeat.everyYears`} label="Again every (years)" min={1} max={50} />
                        <WholeField path={`${at}.repeat.times`} label="How many times in all" min={1} max={20} />
                      </>
                    )}
                  </div>
                  <div className="row space wrap">
                    <CheckField
                      path={`${at}.repeat`}
                      label="Repeats"
                      checked={goal.repeat !== undefined}
                      onChange={(on) => form.set(`${at}.repeat`, on ? { everyYears: 10, times: 2 } : undefined)}
                      show={(v) => (v === undefined ? "once" : `every ${(v as { everyYears: number }).everyYears} years`)}
                    />
                    {!form.readOnly && (
                      <button type="button" className="link danger small" aria-label={`Remove ${goal.name}`} onClick={() => form.set(at, undefined)}>
                        Remove
                      </button>
                    )}
                  </div>
                </IssueAnchor>
              </li>
            );
          })}
        </ul>
        {goals.length === 0 && form.readOnly && <p className="muted">None.</p>}
        {!form.readOnly && (
          <button type="button" className="secondary" onClick={() => form.update((s) => addGoal(s, form.startYear + 1).state)}>
            Add a goal
          </button>
        )}
      </IssueAnchor>
    </Card>
  );
}

function Healthcare() {
  const form = useForm();
  const inBase = form.doc.spending.healthcare.includedInBase;
  const couple = form.doc.people.p2 !== undefined;
  return (
    <Card title="Healthcare">
      <IssueAnchor path="spending.healthcare">
        <CheckField path="spending.healthcare.includedInBase" label="The yearly spending above already includes healthcare in retirement" />
        <div className="ret-fields">
          <MoneyField path="spending.healthcare.preMedicareAnnualCents" label={`Before Medicare, a year${couple ? " per person" : ""}`} unit="$" blank="0" hint={`Premiums and out-of-pocket costs from retirement to ${form.meta.medicareAge}. Today's dollars.`} />
          <MoneyField path="spending.healthcare.medicareAnnualCents" label={`On Medicare, a year${couple ? " per person" : ""}`} unit="$" blank="0" hint={`From age ${form.meta.medicareAge}.`} />
          <PercentField path="spending.healthcare.realGrowthBp" label="Growth above inflation" minBp={0} maxBp={1000} />
        </div>
        <p className="muted small">
          {inBase ? "These amounts are not added to the spending. They set how much an HSA can pay each year without tax." : "These amounts are added to the spending. An HSA pays for them without tax."}
        </p>
      </IssueAnchor>
      <h3>Long-term care</h3>
      <IssueAnchor path="spending.longTermCare">
        <div className="ret-fields">
          <MoneyField path="spending.longTermCare.reserveCents" label={`Reserve${couple ? " per person" : ""}`} unit="$" blank="0" hint="Today's dollars; none when blank." />
          <WholeField path="spending.longTermCare.lastYears" label="Spent over the last years of life" min={1} max={10} />
          {couple && <SelectField path="spending.longTermCare.people" label="For" options={[{ value: "each", label: "Each person" }, ...peopleOptions(form.doc)]} />}
        </div>
      </IssueAnchor>
    </Card>
  );
}

/** Step 5 (inputs §5): yearly spending from the plan's own ledger or typed, how it changes with age, goals, healthcare and long-term care. */
export function SpendingStep() {
  const form = useForm();
  const evidence = spendingEvidence(form.baseline.window);
  const { spending } = form.baseline;
  const e = form.effective;
  const share = e === undefined ? null : essentialsShareText(e.essentialSpendingCents, e.baseSpendingCents);
  return (
    <>
      <Card title="Yearly spending in retirement">
        <div className="ret-pair">
          <LiveAmount path="spending.base" label="Spending" liveCents={form.liveSpending?.baseCents} evidence={evidence} />
          <LiveAmount path="spending.essential" label="Essentials within it" liveCents={form.liveSpending?.essentialCents} evidence={`the plan's bills, ${evidence}`} />
        </div>
        {share && (
          <p className="small">
            {share}. <span className="muted">Bills are {money(spending.billsCents)} of {money(spending.categorizedCents)} categorized. The floor strategy never spends below the essentials.</span>
          </p>
        )}
        <Categories />
      </Card>
      <Phases />
      <Goals />
      <Healthcare />
    </>
  );
}
