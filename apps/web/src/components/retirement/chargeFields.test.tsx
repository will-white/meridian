import { defaultRunSettings, diffPatch, mergePatch, resolvePlan, RetirementProfileDoc, RunSettings, type RetirementProfileDocInput, type RunSettingsInput } from "@meridian/shared";
import { fixtureBaseline, fixtureProfileDoc, fixtureResolveContext } from "@meridian/shared/src/retirement/testFixtures.js";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { runSettingsForm } from "../../lib/retirementForms.js";
import { formOf } from "../../lib/retirementProfileForm.js";
import { chargesUpdateNotice, issueLinks, ruleSetOptions, stepOfPath, type ProfileStepId } from "../../lib/retirementStates.js";
import { ProfileFormProvider, useProfileForm } from "./formContext.js";
import { PeopleStep } from "./PeopleStep.js";
import { RunSettingsForm } from "./RunSettingsForm.js";
import { SavingsStep } from "./SavingsStep.js";
import { SpendingStep } from "./SpendingStep.js";
import { META, text, TODAY } from "./testFixtures.js";

const STEPS: Partial<Record<ProfileStepId, () => React.ReactNode>> = { people: PeopleStep, spending: SpendingStep, savings: SavingsStep };

/** Alex already 65 and retired with a schedule of conversions; Sam 61 and retired, before Medicare. */
function household(patch: Partial<RetirementProfileDocInput> = {}): RetirementProfileDoc {
  const base = fixtureProfileDoc();
  return RetirementProfileDoc.parse(mergePatch(mergePatch(base, { people: { p1: { birthYear: 1961, retirementAge: 65 }, p2: { birthYear: 1965, retirementAge: 60 } } }), diffPatch({}, patch)));
}
const settings = (patch: Partial<RunSettingsInput> = {}) => RunSettings.parse({ ...defaultRunSettings(), ...patch });

function Step({ step, doc, s, readOnly = false }: { step: ProfileStepId; doc: RetirementProfileDoc; s: RunSettings; readOnly?: boolean }) {
  const form = useProfileForm({ initial: formOf(doc), baseline: fixtureBaseline(), meta: META, today: TODAY, readOnly, serverIssues: resolvePlan({ doc, baseline: fixtureBaseline(), overrides: {}, settings: s }, fixtureResolveContext()).issues, settings: s });
  const Body = STEPS[step]!;
  return (
    <ProfileFormProvider value={form}>
      <Body />
    </ProfileFormProvider>
  );
}
const render = (step: ProfileStepId, doc: RetirementProfileDoc, s = settings(), readOnly = false) => renderToStaticMarkup(<Step step={step} doc={doc} s={s} readOnly={readOnly} />);
const issuesOf = (doc: RetirementProfileDoc, s = settings()) => issueLinks(resolvePlan({ doc, baseline: fixtureBaseline(), overrides: {}, settings: s }, fixtureResolveContext()).issues);

describe("the issues of the charges land on their field (charges.md §9.4)", () => {
  it("each profile warning has its element on the step the issue list names, with its message", () => {
    const quote = { benchmarkMonthlyCents: "80000", quotedAtAge: 61 };
    const cases: Array<[string, RetirementProfileDoc, RunSettings]> = [
      ["prior_magi_missing", household(), settings()],
      ["marketplace_missing", household(), settings()],
      ["marketplace_double_count", household({ spending: { ...fixtureProfileDoc().spending!, healthcare: { ...fixtureProfileDoc().spending!.healthcare, marketplace: { p2: quote } } } }), settings()],
      ["state_tax_not_modelled", household({ state: "TX" }), settings()],
      ["aca_age_curve_state", household({ state: "UT", spending: { ...fixtureProfileDoc().spending!, healthcare: { ...fixtureProfileDoc().spending!.healthcare, marketplace: { p2: quote } } } }), settings()],
      ["conversions_both", household(), settings({ conversions: { kind: "fill", bracket: 1 } })],
    ];
    for (const [code, doc, s] of cases) {
      const issue = issuesOf(doc, s).find((i) => i.code === code);
      expect(issue, code).toBeDefined();
      const html = render(issue!.step as ProfileStepId, doc, s);
      expect(html, code).toContain(`id="${issue!.fieldId}"`);
      expect(text(html), code).toContain(issue!.message);
    }
  });

  it("the rule-set warnings belong to the run settings", () => {
    const links = issuesOf(household({ state: "CO" }), settings({ charges: { aca: "enhanced_restored" } })).filter((i) => i.step === "run_settings");
    expect(links.map((i) => i.code).sort()).toEqual(["aca_illustrative_rules", "state_schedule_disputed"]);
    expect(stepOfPath("settings.charges.stateRuleSet")).toBe("run_settings");
  });
});

describe("the healthcare fields", () => {
  const doc = household({ priorMagi: { "2025": { filingStatus: "married_joint", magiCents: "25000000" } } });
  it("asks Sam for a marketplace price, not Alex, and for both returns before the plan", () => {
    const html = render("spending", doc);
    const t = text(html);
    expect(t).toContain("Add a price for Sam");
    expect(t).not.toContain("Add a price for Alex");
    expect(t).toContain("Income of 2024");
    expect(html).toMatch(/id="field-priorMagi-2025"[^>]*value="250000"/);
    expect(t).toContain("Form 1040, line 11a, or line 11 before 2025");
  });

  it("the viewer reads the values without a control", () => {
    const html = render("spending", doc, settings(), true);
    expect(html).not.toMatch(/<input\b|<select\b|<button\b/);
    expect(text(html)).toContain("Income of 2024 Not entered");
    expect(text(html)).toContain("Sam No price entered");
  });

  it("the state's hint says whether its tax is in the plan", () => {
    expect(text(render("people", household({ state: "CO" })))).toContain("Colorado's income tax is part of the plan.");
    expect(text(render("people", household({ state: "TX" })))).toContain("The plan does not include income tax of Texas; it models Colorado only.");
  });
});

describe("the run-settings form's new cards", () => {
  const rates = [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37];
  const show = (s: RunSettings, state = "CO") =>
    renderToStaticMarkup(
      <RunSettingsForm form={runSettingsForm(META, s)} onChange={() => {}} meta={META} ruleSets={ruleSetOptions({ ruleSets: [] })} errors={[{ field: "conversionBracket", message: "Ceiling needed" }]} issues={[]} rates={rates} state={state} hints={null} threads={null} />,
    );

  it("the order, the rule with its limits, the state's rule sets and the heirs' rate", () => {
    const html = show(settings({ withdrawalOrder: { kind: "bracket_fill", bracket: 1 }, conversions: { kind: "fill", bracket: 2, window: { lastAge: 74 } } }));
    expect(html).toMatch(/<option value="1" selected="">Top of the 12% bracket/);
    expect(html).toMatch(/<option value="2" selected="">Top of the 22% bracket/);
    expect(html).not.toContain("37% bracket"); // the top bracket has no end
    expect(html).toMatch(/id="ret-set-conversionLastAge"[^>]*value="74"/);
    expect(html).toMatch(/id="ret-set-heirTax"[^>]*value="22"/);
    expect(text(html)).toContain("The law as it stands (challenged in court) A flat 4.4%");
    // Its message is beside the field, not in the list on top.
    expect(text(html).match(/Ceiling needed/g)).toHaveLength(1);
  });

  it("a state without rules offers none and says so", () => {
    const t = text(show(settings(), "TX"));
    expect(t).toContain("The planner has no tax rules for TX");
    expect(t).not.toContain("Lower every state rate by");
  });
});

describe("the notice after the update (plan decision 4)", () => {
  it("for a profile stored before version 2 only", () => {
    expect(chargesUpdateNotice({ storedSchemaVersion: 1 })).toMatch(/^The planner now counts state income tax/);
    for (const p of [undefined, { storedSchemaVersion: null }, { storedSchemaVersion: 2 }]) expect(chargesUpdateNotice(p)).toBeNull();
  });
});
