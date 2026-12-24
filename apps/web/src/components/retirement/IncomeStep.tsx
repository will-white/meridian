import { useState } from "react";
import type { Cola, DollarBasis, IncomeStream, PersonId, When } from "@meridian/shared";
import { money } from "../../lib/format.js";
import { valueAt } from "../../lib/retirementForms.js";
import { addIncome, INCOME_KIND_LABELS, peopleOptions, setIncomePerson } from "../../lib/retirementProfileForm.js";
import { Card } from "../ui.js";
import { IssueAnchor, MoneyField, PercentField, ProfileMark, SelectField, TextField, WholeField } from "./fields.js";
import { useForm } from "./formContext.js";

export const DOLLAR_OPTIONS: ReadonlyArray<{ value: DollarBasis; label: string }> = [
  { value: "today", label: "Today's dollars" },
  { value: "nominal", label: "Dollars of that year, as quoted" },
];

export function PersonField({ path, label = "Whose", onSelect }: { path: string; label?: string; onSelect?: (id: PersonId) => void }) {
  const form = useForm();
  const people = peopleOptions(form.doc);
  return people.length < 2 ? null : <SelectField<PersonId> path={path} label={label} options={people} {...(onSelect ? { onSelect } : {})} />;
}

/** When a stream starts or ends: the plan's start, a year, a person's age or their retirement. */
function WhenField({ path, label, open }: { path: string; label: string; open?: string }) {
  const form = useForm();
  const value = valueAt(form.doc, path) as When | undefined;
  const personId = value !== undefined && "personId" in value ? value.personId : "p1";
  const options: Array<{ value: When["at"] | "open"; label: string }> = [
    ...(open === undefined ? [] : [{ value: "open" as const, label: open }]),
    { value: "start", label: "When the plan starts" },
    { value: "retirement", label: "At retirement" },
    { value: "age", label: "At an age" },
    { value: "year", label: "In a year" },
  ];
  const choose = (at: When["at"] | "open") => {
    const next: When | undefined = at === "open" ? undefined : at === "start" ? { at } : at === "year" ? { at, year: form.startYear + 10 } : at === "age" ? { at, personId, age: 65 } : { at, personId };
    form.set(path, next);
  };
  return (
    <IssueAnchor path={path} className="ret-when">
      <SelectField path={`${path}.at`} label={label} options={options} selected={value?.at ?? "open"} onSelect={choose} />
      {value?.at === "year" && <WholeField path={`${path}.year`} label="Year" min={1900} max={2199} what="a year" />}
      {value?.at === "age" && <WholeField path={`${path}.age`} label="Age" min={18} max={110} what="an age" />}
      {value !== undefined && (value.at === "age" || value.at === "retirement") && <PersonField path={`${path}.personId`} label={value.at === "age" ? "Whose age" : "Whose retirement"} />}
    </IssueAnchor>
  );
}

function ColaFields({ path }: { path: string }) {
  const form = useForm();
  const value = valueAt(form.doc, path) as Cola;
  return (
    <>
      <SelectField<Cola["mode"]>
        path={`${path}.mode`}
        label="Yearly raise"
        options={[
          { value: "none", label: "None" },
          { value: "cpi", label: "With inflation" },
          { value: "fixed", label: "A fixed percentage" },
        ]}
        onSelect={(mode) => form.set(path, mode === "fixed" ? { mode, bp: 200 } : { mode })}
      />
      {value.mode === "fixed" && <PercentField path={`${path}.bp`} label="Raise a year" minBp={0} maxBp={1000} />}
    </>
  );
}

function StreamFields({ at, stream }: { at: string; stream: IncomeStream }) {
  const form = useForm();
  switch (stream.kind) {
    case "salary":
      return (
        <>
          <PersonField path={`${at}.personId`} onSelect={(id) => form.update((s) => setIncomePerson(s, at, id))} />
          <MoneyField path={`${at}.annualGrossCents`} label="Gross salary a year" unit="$" hint="From a pay stub: gross pay per paycheck times paychecks a year." />
          <PercentField path={`${at}.realRaiseBp`} label="Raises above inflation" minBp={-500} maxBp={1000} hint="Paid until retirement." />
        </>
      );
    case "part_time":
      return (
        <>
          <PersonField path={`${at}.personId`} onSelect={(id) => form.update((s) => setIncomePerson(s, at, id))} />
          <MoneyField path={`${at}.annualCents`} label="Pay a year" unit="$" hint="Today's dollars." />
          <PercentField path={`${at}.realGrowthBp`} label="Growth above inflation" minBp={-500} maxBp={500} />
          <WhenField path={`${at}.start`} label="Starts" />
          <WhenField path={`${at}.end`} label="Ends" />
        </>
      );
    case "pension":
    case "annuity":
      return (
        <>
          <TextField path={`${at}.name`} label="Name" max={60} message="Enter a name" />
          <PersonField path={`${at}.personId`} onSelect={(id) => form.update((s) => setIncomePerson(s, at, id))} />
          <MoneyField path={`${at}.monthlyCents`} label="Amount a month" unit="$" />
          <SelectField path={`${at}.dollars`} label="The amount is in" options={DOLLAR_OPTIONS} />
          <WhenField path={`${at}.start`} label="Starts" />
          {stream.kind === "annuity" && <WhenField path={`${at}.end`} label="Ends" open="Paid for life" />}
          <ColaFields path={`${at}.cola`} />
          <SurvivorField path={`${at}.survivorBp`} />
          {stream.kind === "annuity" && <PercentField path={`${at}.taxableBp`} label="Taxable part" minBp={0} maxBp={10000} hint="The rest is a return of what was paid in." />}
        </>
      );
    case "rental":
      return (
        <>
          <TextField path={`${at}.name`} label="Name" max={60} message="Enter a name" />
          <MoneyField path={`${at}.annualNetCents`} label="Net rent a year" unit="$" hint="After costs, in today's dollars." />
          <PercentField path={`${at}.realGrowthBp`} label="Growth above inflation" minBp={-500} maxBp={500} />
          <WhenField path={`${at}.start`} label="Starts" />
          <WhenField path={`${at}.end`} label="Ends" open="At the end of the plan" />
        </>
      );
    case "other":
      return (
        <>
          <TextField path={`${at}.name`} label="Name" max={60} message="Enter a name" />
          <MoneyField path={`${at}.annualCents`} label="Amount a year" unit="$" />
          <SelectField path={`${at}.dollars`} label="The amount is in" options={DOLLAR_OPTIONS} />
          <PercentField path={`${at}.realGrowthBp`} label="Growth above inflation" minBp={-500} maxBp={500} />
          <WhenField path={`${at}.start`} label="Starts" />
          <WhenField path={`${at}.end`} label="Ends" open="At the end of the plan" />
          <PercentField path={`${at}.taxableBp`} label="Taxable part" minBp={0} maxBp={10000} />
          <OtherPersonField path={`${at}.personId`} />
        </>
      );
  }
}

function SurvivorField({ path }: { path: string }) {
  const form = useForm();
  return form.doc.people.p2 === undefined ? null : <PercentField path={path} label="Paid on to the survivor" minBp={0} maxBp={10000} />;
}

/** Other income may belong to one person (it ends with their life) or to the household. */
function OtherPersonField({ path }: { path: string }) {
  const form = useForm();
  const value = valueAt(form.doc, path) as PersonId | undefined;
  const people = peopleOptions(form.doc);
  return (
    <SelectField<PersonId | "household">
      path={path}
      label="Whose"
      options={[{ value: "household", label: "The household's" }, ...people]}
      selected={value ?? "household"}
      onSelect={(v) => form.set(path, v === "household" ? undefined : v)}
      hint="A person's income ends with their life."
    />
  );
}

const ORDER: ReadonlyArray<IncomeStream["kind"]> = ["salary", "part_time", "pension", "annuity", "rental", "other"];

/** Step 3 (inputs §5): salaries, then every other income, with the plan's take-home pay as a check. */
export function IncomeStep() {
  const form = useForm();
  const [kind, setKind] = useState<Exclude<IncomeStream["kind"], "salary">>("pension");
  const people = peopleOptions(form.doc);
  const incomes = Object.entries(form.doc.incomes).sort((a, b) => ORDER.indexOf(a[1].kind) - ORDER.indexOf(b[1].kind));
  const withoutSalary = people.filter((p) => !incomes.some(([, s]) => s.kind === "salary" && s.personId === p.value));
  const takeHome = form.baseline.income.takeHomeCents;
  return (
    <>
      <Card title="Income">
        <IssueAnchor path="incomes">
          <p className="muted small">
            {BigInt(takeHome) > 0n
              ? `The plan recorded ${money(takeHome)} of take-home pay over its last ${form.baseline.window.monthsWithData} full months. A gross salary is higher: it is before tax and payroll deductions.`
              : "The plan has no take-home pay recorded to compare a salary with."}
          </p>
          {incomes.length === 0 && <p className="muted">No income entered.</p>}
        </IssueAnchor>
        <ul className="ret-items">
          {incomes.map(([id, stream]) => {
            const at = `incomes.${id}`;
            const person = "personId" in stream && stream.personId !== undefined ? form.doc.people[stream.personId]?.name : undefined;
            const title = stream.kind === "salary" || stream.kind === "part_time" ? `${INCOME_KIND_LABELS[stream.kind]}${person && people.length > 1 ? `, ${person}` : ""}` : stream.name;
            return (
              <li key={id} className="ret-item">
                <IssueAnchor path={at}>
                  <div className="row space wrap">
                    <strong>{title}</strong>
                    <span className="row">
                      {stream.kind !== "salary" && stream.kind !== "part_time" && <span className="muted small">{INCOME_KIND_LABELS[stream.kind]}</span>}
                      {!form.readOnly && (
                        <button type="button" className="link danger small" aria-label={`Remove ${title}`} onClick={() => form.set(at, undefined)}>
                          Remove
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="ret-fields">
                    <StreamFields at={at} stream={stream} />
                  </div>
                  {form.changed(at) && form.profileValue(at) === undefined && <ProfileMark path={at} show={() => ""} />}
                </IssueAnchor>
              </li>
            );
          })}
        </ul>
        {!form.readOnly && (
          <div className="row wrap ret-adders">
            {withoutSalary.map((p) => (
              <button key={p.value} type="button" className="secondary" onClick={() => form.update((s) => addIncome(s, "salary", p.value).state)}>
                Add {people.length > 1 ? `${p.label}'s salary` : "a salary"}
              </button>
            ))}
            <label className="inline">
              Other income
              <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                {ORDER.filter((k) => k !== "salary").map((k) => (
                  <option key={k} value={k}>
                    {INCOME_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="secondary" onClick={() => form.update((s) => addIncome(s, kind).state)}>
              Add
            </button>
          </div>
        )}
      </Card>
      <p className="muted small">Social Security is entered in the next step. Interest and dividends of the accounts in the plan are part of their returns, not income to add here.</p>
    </>
  );
}
