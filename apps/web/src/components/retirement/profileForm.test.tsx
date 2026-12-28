import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { RetirementProfileDoc, type ProfileResponse } from "@meridian/shared";
import { fixtureProfileDoc, IDS } from "@meridian/shared/src/retirement/testFixtures.js";
import { setAt } from "../../lib/retirementForms.js";
import { formOf, formOfProfile, setValue, ssPreviewRequest, typeValue, type ProfileFormState } from "../../lib/retirementProfileForm.js";
import { retirementKey, type ProfileStepId } from "../../lib/retirementStates.js";
import { useProfileForm } from "./formContext.js";
import { ProfileForm } from "./ProfileForm.js";
import { invalidateRetirement } from "./queries.js";
import { META, noProfile, savedProfile, signedIn, text, TODAY } from "./testFixtures.js";

function Harness({ profile, step, readOnly = false, state, profileDoc }: { profile: ProfileResponse; step: ProfileStepId; readOnly?: boolean; state?: ProfileFormState; profileDoc?: RetirementProfileDoc }) {
  const form = useProfileForm({ initial: state ?? formOfProfile(profile), baseline: profile.baseline, meta: META, today: TODAY, readOnly, serverIssues: profile.issues, profileDoc });
  return <ProfileForm form={form} initialStep={step} settingsHref="/retirement/scenarios/x" />;
}

function render(step: ProfileStepId, o: { profile?: ProfileResponse; readOnly?: boolean; state?: ProfileFormState; profileDoc?: RetirementProfileDoc; qc?: ReturnType<typeof signedIn> } = {}): string {
  const { qc = signedIn(), profile = savedProfile(), ...rest } = o;
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/retirement/profile"]}>
        <Harness profile={profile} step={step} {...rest} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const STEPS: ProfileStepId[] = ["people", "accounts", "income", "social_security", "spending", "savings"];
const doc = () => RetirementProfileDoc.parse(fixtureProfileDoc());

describe("the profile form", () => {
  it("shows one step at a time, with what is to fix or check on each step's tab", () => {
    const html = render("people");
    expect(html).toMatch(/aria-current="step"[^>]*><span>1\. People/);
    // The fixture: borrowed allocations, unknown basis, partial windows; nothing that stops a run.
    expect(text(html)).toMatch(/2\. Accounts \d+ to check/);
    expect(text(html)).toMatch(/6\. Savings \d+ to check/);
    expect(text(html)).not.toMatch(/to fix/);
  });

  it("the viewer sees every step's values and no control that edits", () => {
    for (const step of STEPS) {
      const html = render(step, { readOnly: true });
      expect(html, step).not.toMatch(/<(input|select|textarea)\b/);
      expect(text(html), step).not.toMatch(/\b(Remove|Add a|Use live value|Use my own number|Reset to profile)\b/);
    }
    expect(text(render("people", { readOnly: true }))).toContain("Name Alex Birth month June Birth year 1975 Retire at age 60");
    expect(text(render("accounts", { readOnly: true }))).toContain("Owner Sam");
  });

  it("every labelled field has its own id, which the issue list can link to", () => {
    for (const step of STEPS) {
      const ids = [...render(step).matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size, step).toBe(ids.length);
      expect(ids.some((id) => id!.startsWith("field-")), step).toBe(true);
    }
  });

  it("an issue about the run settings links to the scenario, the others open their step", () => {
    const profile = savedProfile({
      issues: [
        { code: "unknown_rule_set", severity: "error", path: "settings.taxRuleSet", message: "The rule set is gone." },
        { code: "owner_missing", severity: "error", path: `accounts.${IDS.R}.owner`, message: "Choose the owner of Roth IRA." },
      ],
    });
    const html = render("people", { profile });
    expect(text(html)).toContain("2 things to fix before the plan can run");
    expect(html).toMatch(/The rule set is gone\.<\/span> <a[^>]*href="\/retirement\/scenarios\/x"[^>]*>Run settings<\/a>/);
    expect(html).toMatch(/Choose the owner of Roth IRA\.<\/span> <button[^>]*>Accounts<\/button>/);
  });
});

describe("People", () => {
  it("a new plan has its facts blank, each with what to enter", () => {
    const html = render("people", { profile: noProfile() });
    expect(html).toMatch(/id="field-people-p1-name"[^>]*value=""/);
    expect(html).toMatch(/id="field-people-p1-birthYear"[^>]*value=""/);
    expect(text(html)).toContain("1. People 4 to fix");
    expect(text(html)).toContain("Add a second person");
  });

  it("says that the mortality table is unisex", () => {
    const state = formOf(setAt(doc(), "people.p1.longevity", { mode: "mortality", sex: "female", adjustYears: 0, maxAge: 110 }));
    expect(text(render("people", { state }))).toContain("The mortality table is unisex (IRS Table 2010CM), so the sex chosen here changes nothing yet.");
    expect(text(render("people"))).not.toContain("unisex");
  });

  it("a typed value that cannot be stored stays as typed with the reason", () => {
    const state = typeValue(formOf(doc()), "people.p1.retirementAge", "sixty", { ok: false, message: "Enter an age from 18 to 90" });
    const html = render("people", { state });
    expect(html).toMatch(/id="field-people-p1-retirementAge"[^>]*aria-invalid="true"[^>]*value="sixty"/);
    expect(text(html)).toContain("Enter an age from 18 to 90");
  });
});

describe("Accounts", () => {
  const html = () => render("accounts");
  it("groups the live accounts by bucket with balance, date, mix and basis, and lists what is outside", () => {
    const t = text(html());
    expect(t).toContain("Acme 401(k) 401(k)");
    expect(t).toContain("$150,000.00 as of 10/10/26");
    expect(t).toContain("$225,827.00 in the plan"); // the fixture's total
    expect(t).toContain("Mix: the household targets (assumed)");
    expect(t).toContain("(cost basis partly unknown)");
    expect(t).toContain("College 529 An education account is not part of the retirement plan");
  });

  it("a couple chooses owners: joint only where an account can be joint", () => {
    const select = (id: string) => new RegExp(`<select id="field-accounts-${id}-owner"[^>]*>(.*?)</select>`).exec(html())![1]!;
    expect(select(IDS.B)).toContain("Joint");
    expect(select(IDS.R)).not.toContain("Joint");
    const single = render("accounts", { state: formOf(RetirementProfileDoc.parse(setAt(setAt(setAt(doc(), "people.p2", undefined), "incomes", {}), "socialSecurity.p2", undefined))) });
    expect(single).not.toContain(`field-accounts-${IDS.B}-owner"`);
  });

  it("a glide path shows its ages, sums and the interpolated preview", () => {
    const w = (us_stock: number) => ({ us_stock, intl_stock: 0, bonds: 10000 - us_stock, cash: 0, real_estate: 0, other: 0 });
    const state = formOf(setAt(doc(), "allocation.glidePath", { reference: "p1", points: [{ age: 51, weights: w(9000) }, { age: 71, weights: w(5000) }] }));
    const out = render("accounts", { state });
    expect(out).toMatch(/id="field-allocation-glidePath-points-1-age"[^>]*value="71"/);
    // Halfway, age 61 in 2036: (90% + 50%) ÷ 2 = 70%.
    expect(out).toContain('title="Age 61 (2036): US stock 70%, Bonds 30%"');
    expect(text(out)).toContain("Target mix by Alex's age, 2026 to 2072");
  });
});

describe("Income and Social Security", () => {
  it("shows the recorded take-home pay beside the salaries", () => {
    const t = text(render("income"));
    expect(t).toContain("The plan recorded $84,000.00 of take-home pay over its last 12 full months.");
    expect(t).toContain("Salary, Alex");
    expect(t).toContain("Sam's pension");
  });

  it("the preview table has the benefit by claiming age for each estimate", () => {
    const qc = signedIn();
    const body = JSON.stringify(ssPreviewRequest(doc(), 2026)!.body);
    const person = { fraMonths: 804, survivorFraMonths: 804, piaAtStartCents: "280000", survivorMonthlyAtFraCents: "280000", byClaimAge: [{ claimAgeMonths: 744, factorBp: 7000, monthlyCents: "196000", spousalMonthlyCents: "0" }, { claimAgeMonths: 804, factorBp: 10000, monthlyCents: "280000", spousalMonthlyCents: "0" }] };
    qc.setQueryData(retirementKey("social-security-preview", { body }), { people: [{ ...person, survivorMonthlyAtFraCents: "190000" }, person] });
    const t = text(render("social_security", { qc }));
    expect(t).toContain("62 70% $1,960.00");
    expect(t).toContain("67 (full retirement age) 100% $2,800.00");
    // The answer's survivor figure is what the person receives on the other's record (Alex on Sam's $1,900).
    expect(t).toContain("After Sam's death: $1,900.00 a month on Sam's record");
    expect(t).toContain("in dollars of 2026");
  });
});

describe("Spending and Savings", () => {
  it("base and essentials come from the ledger, with the evidence and the share", () => {
    const t = text(render("spending"));
    // 3,955,000 categorized + 45,000 uncategorized outflow = $40,000.00; essentials are the bills, $24,000.00: 60%.
    expect(t).toContain("Spending $40,000.00 a year last 12 months of the plan, Oct 2025 to Sep 2026 from live data Use my own number");
    expect(t).toContain("Essentials are 60% of your spending");
    expect(t).toContain("Uncategorized (2)");
  });

  it("a typed amount shows the live value beside it with the way back, prominent past 2% and $500", () => {
    const state = setValue(formOf(doc()), "spending.base", { mode: "manual", annualCents: "5000000" });
    const html = render("spending", { state });
    expect(text(html)).toContain("typed Live value $40,000.00 Use live value");
    expect(html).toMatch(/class="small ret-seed prominent"/);
  });

  it("contributions show what the plan uses, measured or from a planned transfer, and both savings rates", () => {
    const t = text(render("savings"));
    expect(t).toContain("$12,000.00 + $6,000.00 employer a year");
    expect(t).toContain("From a planned recurring transfer, not measured deposits.");
    expect(t).toContain("Measured savings rate 25.1%");
    // (12,000 + 6,000 + 3,600 + 5,000 + 3,000) ÷ 180,000 of salary = 16.4%.
    expect(t).toContain("$29,600.00 a year in the plan, of which $6,000.00 from an employer.");
    expect(t).toContain("In the plan 16.4% of the gross salary.");
  });
});

describe("as a scenario's editor", () => {
  it("marks what the scenario changes with the profile's value and the way back", () => {
    const state = formOf(setAt(doc(), "people.p1.retirementAge", 62));
    const html = render("people", { state, profileDoc: doc() });
    expect(text(html)).toContain("Profile: 60 Reset to profile");
    expect(html.match(/Reset to profile/g)).toHaveLength(1);
  });
});

describe("invalidateRetirement", () => {
  it("covers every retirement view and the dashboard's card", () => {
    const qc = signedIn();
    const spy = vi.spyOn(qc, "invalidateQueries");
    invalidateRetirement(qc);
    expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([["retirement"], ["dashboard"]]);
  });
});
