import type { BaselineAccount, ContributionSetting } from "@meridian/shared";
import { money } from "../../lib/format.js";
import { bucketLabel, percentInputValue, percentText } from "../../lib/retirementFormat.js";
import { addConversion, contributionEvidence, contributionOf, effectiveAccount, liveContribution, ownerLabel, setContribution, typedProvenance } from "../../lib/retirementProfileForm.js";
import { Card } from "../ui.js";
import { IssueAnchor, MoneyField, PercentField, SeedHintText, SelectField, WholeField } from "./fields.js";
import { useForm } from "./formContext.js";
import { DOLLAR_OPTIONS, PersonField } from "./IncomeStep.js";

type Employee = ContributionSetting["employee"];
type Employer = ContributionSetting["employer"];

function ContributionRow({ account }: { account: BaselineAccount }) {
  const form = useForm();
  const id = account.accountId;
  const at = `contributions.${id}`;
  const bucket = account.bucket!;
  const measured = form.baseline.contributions.find((c) => c.accountId === id);
  const live = liveContribution(measured);
  const cash = bucket === "cash";
  const stored = form.doc.contributions[id];
  const setting: ContributionSetting = cash && stored === undefined ? { employee: { mode: "none" }, employer: { mode: "none" } } : contributionOf(form.doc, id);
  const resolved = form.input?.contributions.find((c) => c.accountId === id);
  const workplace = !cash && bucket !== "taxable";
  const owner = effectiveAccount(form.effective, id)?.owner;
  const liveLabel = "From live data";
  const set = (part: "employee" | "employer", value: Employee | Employer) => form.update((s) => setContribution(s, id, part, value, bucket));
  const setMode = (part: "employee" | "employer", mode: Employee["mode"] | Employer["mode"]) => {
    const seed = part === "employee" ? (resolved?.employeeAnnualCents ?? live?.employeeCents ?? "0") : (resolved?.employerAnnualCents ?? live?.employerCents ?? "0");
    if (mode === "annual") set(part, { mode, annualCents: seed });
    else if (mode === "pct_salary") set("employee", { mode, bp: 1000 });
    else if (mode === "formula") set("employer", { mode, matchBp: 5000, capBpOfSalary: 600 });
    else set(part, { mode });
  };
  return (
    <li className="ret-item">
      <IssueAnchor path={at}>
        <div className="row space wrap">
          <div>
            <strong>{account.name}</strong>{" "}
            <span className="muted small">
              {bucketLabel(bucket)}
              {form.doc.people.p2 !== undefined && owner !== undefined && `, ${ownerLabel(form.doc, owner)}`}
            </span>
          </div>
          {resolved !== undefined && (
            <span className="num small">
              {money(resolved.employeeAnnualCents)}
              {workplace && ` + ${money(resolved.employerAnnualCents)} employer`} <span className="muted">a year</span>
            </span>
          )}
        </div>
        {!cash && <span className="muted small">{contributionEvidence(measured)}.</span>}
        <div className="ret-fields">
          <SelectField<Employee["mode"]>
            path={`${at}.employee`}
            label={workplace ? "Your part" : "Contribution"}
            options={[
              ...(cash ? [] : [{ value: "live" as const, label: liveLabel }]),
              { value: "annual", label: "An amount a year" },
              { value: "pct_salary", label: "A share of salary" },
              { value: "none", label: "None" },
            ]}
            selected={setting.employee.mode}
            onSelect={(mode) => setMode("employee", mode)}
            show={(v) => partText(v as Employee)}
          />
          {setting.employee.mode === "annual" && <MoneyField path={`${at}.employee.annualCents`} label="A year" unit="$" />}
          {setting.employee.mode === "pct_salary" && <PercentField path={`${at}.employee.bp`} label="Of the gross salary" minBp={0} maxBp={10000} />}
          {(workplace || setting.employer.mode === "annual" || setting.employer.mode === "formula") && (
            <SelectField<Employer["mode"]>
              path={`${at}.employer`}
              label="Employer's part"
              options={[
                { value: "live", label: liveLabel },
                { value: "annual", label: "An amount a year" },
                { value: "formula", label: "A match" },
                { value: "none", label: "None" },
              ]}
              selected={setting.employer.mode}
              onSelect={(mode) => setMode("employer", mode)}
              show={(v) => partText(v as Employer)}
            />
          )}
          {setting.employer.mode === "annual" && <MoneyField path={`${at}.employer.annualCents`} label="Employer a year" unit="$" />}
          {setting.employer.mode === "formula" && (
            <>
              <PercentField path={`${at}.employer.matchBp`} label="Matches" minBp={0} maxBp={20000} hint="Of what you put in." />
              <PercentField path={`${at}.employer.capBpOfSalary`} label="Up to" minBp={0} maxBp={10000} hint="Of the gross salary." />
            </>
          )}
        </div>
        {setting.employee.mode === "annual" && live !== null && (
          <SeedHintText provenance={typedProvenance(form.changed(`${at}.employee`))} valueCents={setting.employee.annualCents} liveCents={live.employeeCents} onUseLive={() => set("employee", { mode: "live" })} />
        )}
      </IssueAnchor>
    </li>
  );
}

function partText(part: Employee | Employer): string {
  switch (part.mode) {
    case "live":
      return "from live data";
    case "none":
      return "none";
    case "annual":
      return `${money(part.annualCents)} a year`;
    case "pct_salary":
      return `${percentInputValue(part.bp)}% of salary`;
    case "formula":
      return `${percentInputValue(part.matchBp)}% match up to ${percentInputValue(part.capBpOfSalary)}% of salary`;
  }
}

/** Step 6 (inputs §5): what goes into each account until retirement, and planned Roth conversions. */
export function SavingsStep() {
  const form = useForm();
  const included = form.baseline.accounts.filter((a) => a.bucket !== undefined && a.valueCents !== undefined && form.doc.accounts[a.accountId]?.include !== false);
  const known = new Set(form.baseline.accounts.map((a) => a.accountId));
  const dangling = Object.keys(form.doc.contributions).filter((id) => !known.has(id));
  const rate = form.baseline.savingsRate;
  const planRate = form.effective?.planSavingsRateBp;
  const conversions = Object.entries(form.doc.rothConversions).sort((a, b) => a[1].fromYear - b[1].fromYear || (a[0] < b[0] ? -1 : 1));
  return (
    <>
      <Card title="Contributions until retirement">
        <p>
          {form.effective && (
            <>
              <strong>{money(form.effective.contributionsCents)}</strong> a year in the plan, of which {money(form.effective.employerCents)} from an employer.{" "}
            </>
          )}
          <span className="muted small">
            {rate.bp === undefined ? "No savings rate could be measured from the live data." : `Measured savings rate ${percentText(rate.bp)} of take-home pay and payroll deposits.`}
            {planRate === undefined ? " The plan's own rate needs a salary." : ` In the plan ${percentText(planRate)} of the gross salary.`}
          </span>
        </p>
        <IssueAnchor path="contributions">
          <ul className="ret-items">
            {included.map((a) => (
              <ContributionRow key={a.accountId} account={a} />
            ))}
          </ul>
          {included.length === 0 && <p className="muted">No account is in the plan.</p>}
        </IssueAnchor>
        {dangling.length > 0 && !form.readOnly && (
          <button type="button" className="secondary" onClick={() => form.set("contributions", Object.fromEntries(Object.entries(form.doc.contributions).filter(([id]) => known.has(id))))}>
            Remove contributions to accounts that are gone
          </button>
        )}
        <p className="muted small">Contributions grow with the salary and stop at retirement.</p>
      </Card>
      <Card title="Roth conversions">
        <IssueAnchor path="rothConversions">
          <p className="muted small">Moves money from pre-tax accounts to a Roth account in the years you choose. Each conversion is taxed as income that year. A rule that fills a tax bracket instead is in the run settings.</p>
          <ul className="ret-items">
            {conversions.map(([id]) => {
              const at = `rothConversions.${id}`;
              return (
                <li key={id} className="ret-item">
                  <IssueAnchor path={at}>
                    <div className="ret-fields">
                      <PersonField path={`${at}.personId`} label="Whose accounts" />
                      <WholeField path={`${at}.fromYear`} label="From year" min={form.startYear} max={2199} what="a year" />
                      <WholeField path={`${at}.toYear`} label="To year" min={form.startYear} max={2199} what="a year" />
                      <MoneyField path={`${at}.annualCents`} label="Amount a year" unit="$" />
                      <SelectField path={`${at}.dollars`} label="The amount is in" options={DOLLAR_OPTIONS} />
                    </div>
                    {!form.readOnly && (
                      <button type="button" className="link danger small ret-add" onClick={() => form.set(at, undefined)}>
                        Remove this conversion
                      </button>
                    )}
                  </IssueAnchor>
                </li>
              );
            })}
          </ul>
          {conversions.length === 0 && form.readOnly && <p className="muted">None planned.</p>}
          {!form.readOnly && (
            <button type="button" className="secondary" onClick={() => form.update((s) => addConversion(s, form.startYear).state)}>
              Add a conversion
            </button>
          )}
        </IssueAnchor>
      </Card>
    </>
  );
}
