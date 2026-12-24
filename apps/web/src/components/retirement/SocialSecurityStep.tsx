import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { PersonId, SocialSecurityInput, SocialSecurityPreviewResponse } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { fullRetirementAge, setSsMode, ssPreviewRequest } from "../../lib/retirementProfileForm.js";
import { ageMonthsText, retirementKey, ssPreviewTable } from "../../lib/retirementStates.js";
import { useDebounced } from "../../lib/useDebounced.js";
import { Card, ErrorText } from "../ui.js";
import { CheckField, IssueAnchor, MoneyField, MonthField, PercentField, SelectField, WholeField } from "./fields.js";
import { useForm } from "./formContext.js";

const MODES: ReadonlyArray<{ value: SocialSecurityInput["mode"]; label: string }> = [
  { value: "none", label: "None entered" },
  { value: "estimate", label: "Estimate from a statement" },
  { value: "receiving", label: "Already receiving" },
];

function PersonBenefit({ id }: { id: PersonId }) {
  const form = useForm();
  const person = form.doc.people[id];
  if (person === undefined) return null;
  const at = `socialSecurity.${id}`;
  const ss = form.doc.socialSecurity[id] ?? { mode: "none" as const };
  const fra = fullRetirementAge(form.meta, person.birthYear);
  const other = form.doc.people[id === "p1" ? "p2" : "p1"];
  return (
    <Card title={person.name}>
      <IssueAnchor path={at}>
        <div className="ret-fields">
          <SelectField<SocialSecurityInput["mode"]> path={`${at}.mode`} label="Social Security" options={MODES} selected={ss.mode} onSelect={(mode) => mode !== ss.mode && form.update((s) => setSsMode(s, id, mode, form.meta, form.today))} />
          {ss.mode === "estimate" && (
            <>
              <MoneyField
                path={`${at}.monthlyAtFraCents`}
                label={`Monthly benefit at full retirement age (${ageMonthsText(fra.years * 12 + fra.months)})`}
                unit="$"
                hint={`From the Social Security statement.${other ? " Enter 0 without an own earnings record: a benefit on the spouse's record is then still counted." : ""}`}
              />
              <WholeField path={`${at}.asOfYear`} label="Year of the statement" min={2000} max={form.startYear + 1} what="a year" />
              <IssueAnchor path={`${at}.claimAge`} className="ret-when">
                <WholeField path={`${at}.claimAge.years`} label="Claim at age" min={62} max={70} what="an age" />
                <WholeField path={`${at}.claimAge.months`} label="and months" min={0} max={11} />
              </IssueAnchor>
            </>
          )}
          {ss.mode === "receiving" && (
            <>
              <MoneyField path={`${at}.monthlyCents`} label="Monthly benefit, before deductions" unit="$" />
              <WholeField path={`${at}.asOfYear`} label="Year of that amount" min={2000} max={form.startYear + 1} what="a year" />
              <MonthField path={`${at}.startedMonth`} label="Receiving since" />
              <MoneyField path={`${at}.monthlyAtFraCents`} label="Amount at full retirement age" unit="$" blank="absent" absent="Unknown" hint="Optional, when the statement shows it." />
            </>
          )}
        </div>
      </IssueAnchor>
      {ss.mode === "none" && other && !form.readOnly && (
        <p className="muted small">
          For someone without an own record who would claim on {other.name}'s, choose the estimate and enter 0.
        </p>
      )}
    </Card>
  );
}

/** The benefit by claiming age (route 24), for the estimates as typed. */
function BenefitPreview() {
  const form = useForm();
  const request = ssPreviewRequest(form.doc, form.startYear);
  const key = request === null ? null : JSON.stringify(request.body);
  const debounced = useDebounced(key, 400);
  const preview = useQuery({
    queryKey: retirementKey("social-security-preview", { body: debounced ?? "" }),
    queryFn: () => api<SocialSecurityPreviewResponse>("/retirement/social-security-preview", { method: "POST", body: JSON.parse(debounced!) as unknown }),
    enabled: debounced !== null,
    staleTime: Infinity,
    placeholderData: keepPreviousData,
  });
  // A preview for one person says nothing about two: wait for the one that matches.
  if (request === null) return null;
  const names = request.ids.map((id) => form.doc.people[id]?.name ?? "");
  const matches = preview.data?.people.length === request.ids.length;
  return (
    <Card title="Benefit by claiming age">
      <ErrorText error={preview.error} />
      {!matches && !preview.error && <p className="muted">Loading…</p>}
      {matches &&
        ssPreviewTable(preview.data!, names).map((p, i) => (
          <div key={request.ids[i]} className="ret-ss">
            <h3>{p.name}</h3>
            <div className="scroll">
              <table className="table small ret-table">
                <thead>
                  <tr>
                    <th>Claim at</th>
                    <th className="num">Share of the full benefit</th>
                    <th className="num">A month</th>
                    {names.length > 1 && <th className="num">Added on the spouse's record</th>}
                  </tr>
                </thead>
                <tbody>
                  {p.rows.map((r) => (
                    <tr key={r.age} className={r.atFullAge ? "ret-row-strong" : undefined}>
                      <td>
                        {r.age}
                        {r.atFullAge && <span className="muted"> (full retirement age)</span>}
                      </td>
                      <td className="num">{r.factor}</td>
                      <td className="num">{r.monthly}</td>
                      {names.length > 1 && <td className="num">{r.spousal}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              Full retirement age {p.fullRetirementAge}.{names.length > 1 && ` After ${names[1 - i]}'s death: ${p.survivorAtFullAge} a month on ${names[1 - i]}'s record from full retirement age, when that is more than the own benefit.`}
            </p>
          </div>
        ))}
      <p className="muted small">Before tax and Medicare premiums, in dollars of {form.startYear}. Estimates only: the plan's Rules page lists how each rule was verified.</p>
    </Card>
  );
}

/** Step 4 (inputs §5): each person's benefit, what a couple shares, and the benefit by claiming age. */
export function SocialSecurityStep() {
  const form = useForm();
  const adjustment = form.doc.socialSecurity.adjustment;
  return (
    <>
      <IssueAnchor path="socialSecurity" />
      <PersonBenefit id="p1" />
      <PersonBenefit id="p2" />
      <BenefitPreview />
      <Card title="Assumptions">
        {form.doc.people.p2 !== undefined && (
          <>
            <CheckField path="socialSecurity.spousal" label="Count a spouse's benefit" />
            <CheckField path="socialSecurity.survivor" label="Count a survivor's benefit" />
          </>
        )}
        <CheckField
          path="socialSecurity.adjustment"
          label="Assume benefits are cut from a year on"
          checked={adjustment !== undefined}
          onChange={(on) => form.set("socialSecurity.adjustment", on ? { fromYear: form.startYear + 10, factorBp: 10000 } : undefined)}
          show={(v) => (v === undefined ? "no" : `paid at ${(v as { factorBp: number }).factorBp / 100}% from ${(v as { fromYear: number }).fromYear}`)}
        />
        {adjustment !== undefined && (
          <div className="ret-fields">
            <WholeField path="socialSecurity.adjustment.fromYear" label="From year" min={form.startYear} max={2199} what="a year" />
            <PercentField path="socialSecurity.adjustment.factorBp" label="Share of benefits still paid" minBp={0} maxBp={10000} />
          </div>
        )}
      </Card>
    </>
  );
}
