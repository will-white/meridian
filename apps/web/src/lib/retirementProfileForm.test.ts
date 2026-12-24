import { describe, expect, it } from "vitest";
import { RetirementProfileDoc, type PlanIssue } from "@meridian/shared";
import { fixtureBaseline, fixtureProfileDoc, IDS } from "@meridian/shared/src/retirement/testFixtures.js";
import { ApiError } from "./api.js";
import {
  addConversion,
  addGoal,
  addMarketplaceQuote,
  addIncome,
  addPhase,
  addSecondPerson,
  adoptProfile,
  allocationProvenance,
  basisProvenance,
  changedPaths,
  contributionEvidence,
  draftErrors,
  expenseRatioInput,
  formIssues,
  formOf,
  fullRetirementAge,
  hasEdits,
  isDirty,
  isPathChanged,
  liveContribution,
  mixText,
  needsMarketplace,
  newProfileForm,
  nextItemId,
  parseExpenseRatio,
  parseMoney,
  parseMonth,
  parseOptionalMonth,
  parsePercent,
  parsePriorMagi,
  parseText,
  parseWhole,
  pathAndParents,
  peopleIncomplete,
  priorMagiYears,
  removePhase,
  removeSecondPerson,
  requireValue,
  serverFieldError,
  setContribution,
  setIncomePerson,
  setSsMode,
  setValue,
  settle,
  ssPreviewRequest,
  stepCounts,
  typeValue,
  type ProfileFormState,
} from "./retirementProfileForm.js";

const couple = () => formOf(RetirementProfileDoc.parse(fixtureProfileDoc()));
const typed = (s: ProfileFormState, path: string, raw: string, parse: (raw: string) => ReturnType<ReturnType<typeof parseWhole>>) => typeValue(s, path, raw, parse(raw));
const FRA = { fullRetirementAge: [{ fromBirthYear: 1957, toBirthYear: 1957, years: 66, months: 6 }, { fromBirthYear: 1960, toBirthYear: null, years: 67, months: 0 }] };

describe("a new profile (inputs §5 'No profile')", () => {
  it("asks for the first person's facts and blocks the save until they are typed", () => {
    let s = newProfileForm(fixtureBaseline());
    expect(draftErrors(s).map((e) => e.path)).toEqual(["people.p1.name", "people.p1.birthMonth", "people.p1.birthYear", "people.p1.retirementAge"]);
    expect(peopleIncomplete(s)).toBe(true);
    expect(isDirty(s)).toBe(true);
    expect(hasEdits(s)).toBe(false); // nothing typed: leaving loses nothing
    // Every bucketed account is marked reviewed; the 529 is not.
    expect(Object.keys(s.doc.accounts).sort()).toEqual([IDS.B, IDS.C, IDS.H, IDS.K, IDS.R, IDS.S, IDS.T].sort());

    s = typed(s, "people.p1.name", "Alex", parseText(40, "Enter a name"));
    s = setValue(s, "people.p1.birthMonth", 6);
    s = typed(s, "people.p1.birthYear", "1975", parseWhole(1900, 2026));
    s = typed(s, "people.p1.retirementAge", "60", parseWhole(18, 90));
    expect(draftErrors(s)).toEqual([]);
    expect(hasEdits(s)).toBe(true);
    expect(s.doc.people.p1).toMatchObject({ name: "Alex", birthYear: 1975, birthMonth: 6, retirementAge: 60 });
    // The untouched default phases start at the typed retirement age (inputs §4.2).
    expect(s.doc.spending.phases.map((p) => p.fromAge)).toEqual([60, 75, 85]);
  });

  it("edited phases, and a saved profile's, do not follow the retirement age", () => {
    let s = setValue(newProfileForm(fixtureBaseline()), "spending.phases.0.multiplierBp", 9000);
    s = setValue(s, "people.p1.retirementAge", 58);
    expect(s.doc.spending.phases[0]).toMatchObject({ fromAge: 65, multiplierBp: 9000 });
    expect(setValue(couple(), "people.p1.retirementAge", 58).doc.spending.phases[0]!.fromAge).toBe(60);
  });
});

describe("typing", () => {
  const money = parseMoney();
  it("stores what parses, keeps what does not beside the last valid value, and forgets it once settled", () => {
    let s = typed(couple(), "incomes.salary_p1.annualGrossCents", "125,000.5", money);
    expect(s.doc.incomes["salary_p1"]).toMatchObject({ annualGrossCents: "12500050" });
    expect(s.drafts["incomes.salary_p1.annualGrossCents"]).toEqual({ value: "125,000.5", error: null });
    expect(settle(s, "incomes.salary_p1.annualGrossCents").drafts).toEqual({});
    s = typed(s, "incomes.salary_p1.annualGrossCents", "125k", money);
    expect(s.doc.incomes["salary_p1"]).toMatchObject({ annualGrossCents: "12500050" });
    expect(draftErrors(s)).toEqual([{ path: "incomes.salary_p1.annualGrossCents", message: "Enter an amount in dollars, at most two decimals" }]);
    expect(settle(s, "incomes.salary_p1.annualGrossCents")).toBe(s); // an unfinished value stays as typed
    // Removing the stream takes its drafts along.
    expect(draftErrors(setValue(s, "incomes.salary_p1", undefined))).toEqual([]);
  });

  it("blocks a document the schema refuses, on its field, in the form's words", () => {
    const s = setValue(couple(), "rothConversions.conv1.fromYear", 2040); // toYear is 2036
    expect(draftErrors(s)).toEqual([{ path: "rothConversions.conv1", message: "The last year is before the first" }]);
    expect(draftErrors(setValue(s, "rothConversions.conv1.toYear", 2041))).toEqual([]);
  });

  it("knows an edit from its undoing", () => {
    const s = setValue(couple(), "state", "UT");
    expect([isDirty(couple()), isDirty(s), isDirty(setValue(s, "state", "CO"))]).toEqual([false, true, false]);
  });

  it("parsers", () => {
    expect(parseText(5, "Enter a name")("  ")).toEqual({ ok: false, message: "Enter a name" });
    expect(parseText(5, "x")("abcdef")).toEqual({ ok: false, message: "At most 5 characters" });
    expect(parseWhole(62, 70, "an age")("71")).toEqual({ ok: false, message: "Enter an age from 62 to 70" });
    expect(parseMoney({ blank: "0" })("")).toEqual({ ok: true, value: "0" });
    expect(parseMoney({ blank: "absent" })("")).toEqual({ ok: true, value: undefined });
    expect(parseMoney()("")).toMatchObject({ ok: false });
    expect(parsePercent(-500, 1000)("-1.25")).toEqual({ ok: true, value: -125 });
    expect(parsePercent(0, 10000)("101")).toEqual({ ok: false, message: "Enter a percentage from 0% to 100%, at most two decimals" });
    expect(parseMonth("2035-13")).toMatchObject({ ok: false });
    expect(parseOptionalMonth("")).toEqual({ ok: true, value: undefined });
    // 0.0275% = 0.0275 × 10,000 = 275 ppm; 10% is the profile's most (100,000 ppm).
    expect(parseExpenseRatio("0.0275 %")).toEqual({ ok: true, value: 275 });
    expect(parseExpenseRatio("10")).toEqual({ ok: true, value: 100_000 });
    expect(parseExpenseRatio("10.0001")).toMatchObject({ ok: false });
    expect(parseExpenseRatio(".")).toMatchObject({ ok: false });
    expect([275, 300, 10_000, 0].map(expenseRatioInput)).toEqual(["0.0275", "0.03", "1", "0"]);
  });
});

describe("people", () => {
  it("adding a second person asks for theirs; a benefit is needed for each", () => {
    const one = removeSecondPerson(couple());
    const s = addSecondPerson(one);
    expect(draftErrors(s).map((e) => e.path)).toEqual(["people.p2.name", "people.p2.birthMonth", "people.p2.birthYear", "people.p2.retirementAge"]);
    expect(s.doc.socialSecurity.p2).toEqual({ mode: "none" });
  });

  it("removing the second person takes everything of theirs and re-points what named them", () => {
    let s = couple();
    s = setValue(s, "spending.phaseAnchor", "p2");
    s = setValue(s, "spending.longTermCare.people", "p2");
    s = setValue(s, "allocation.glidePath", { reference: "p2", points: [{ age: 60, weights: { us_stock: 10000, intl_stock: 0, bonds: 0, cash: 0, real_estate: 0, other: 0 } }] });
    s = setValue(s, "incomes.rent1", { kind: "rental", name: "Flat", annualNetCents: "100", start: { at: "age", personId: "p2", age: 60 }, realGrowthBp: 0 });
    s = addMarketplaceQuote(addMarketplaceQuote(s, "p1", 2026), "p2", 2026);
    s = setValue(s, "spending.healthcare.marketplace.p1.benchmarkMonthlyCents", "80000");
    s = typeValue(s, "incomes.pen1.monthlyCents", "x", { ok: false, message: "no" });
    const one = removeSecondPerson(s);
    expect(RetirementProfileDoc.safeParse(one.doc).success).toBe(true);
    expect(one.doc.people.p2).toBeUndefined();
    expect(one.doc.socialSecurity.p2).toBeUndefined();
    expect(Object.keys(one.doc.incomes).sort()).toEqual(["rent1", "salary_p1"]);
    expect(one.doc.incomes["rent1"]).toMatchObject({ start: { personId: "p1" } });
    expect(one.doc.accounts[IDS.R]).toEqual({});
    expect(one.doc.accounts[IDS.K]).toEqual({ owner: "p1" });
    expect(one.doc.allocation.glidePath?.reference).toBe("p1");
    expect(one.doc.spending).toMatchObject({ phaseAnchor: "p1", longTermCare: { people: "each" }, healthcare: { marketplace: { p1: { benchmarkMonthlyCents: "80000", quotedAtAge: 51 } } } });
    expect(one.doc.spending.healthcare.marketplace.p2).toBeUndefined();
    expect(draftErrors(one)).toEqual([]);
  });
});

describe("healthcare before and on Medicare (charges.md §9.1)", () => {
  // Alex, born 1975-06, and Sam, born 1977-09, in a plan that starts in 2026: 65 in 2040 and 2042.
  it("a marketplace price is asked of who retires before Medicare, in the plan's years", () => {
    const p = couple().doc.people.p1;
    const at = (patch: Partial<typeof p>) => needsMarketplace({ ...p, ...patch }, 2026, 65);
    expect([at({ retirementAge: 64 }), at({ retirementAge: 65 }), at({ retirementAge: 70, retirementMonth: "2040-05" }), at({ retirementAge: 60, retirementMonth: "2040-06" })]).toEqual([true, false, true, false]);
    expect(at({ birthYear: 1960, retirementAge: 62 })).toBe(false); // 65 since June 2025, before the plan
  });

  it("a new price takes the person's age and asks for the premium; the enrolled premium is optional", () => {
    const s = addMarketplaceQuote(couple(), "p1", 2026);
    expect(draftErrors(s)).toEqual([{ path: "spending.healthcare.marketplace.p1.benchmarkMonthlyCents", message: "Enter the monthly premium" }]);
    const done = typed(s, "spending.healthcare.marketplace.p1.benchmarkMonthlyCents", "812.50", parseMoney());
    expect(done.doc.spending.healthcare.marketplace).toEqual({ p1: { benchmarkMonthlyCents: "81250", quotedAtAge: 51 } });
    expect(draftErrors(done)).toEqual([]);
    // A quote is for an adult not yet on Medicare: 21 to 64.
    expect(addMarketplaceQuote(couple(), "p1", 2050).doc.spending.healthcare.marketplace.p1?.quotedAtAge).toBe(64);
  });

  it("past incomes: the two returns before the plan when somebody is 65 by then, and what is stored", () => {
    const { doc } = couple();
    expect(priorMagiYears(doc, 2026, 65)).toEqual([]);
    expect(priorMagiYears(doc, 2039, 65)).toEqual([2038]); // Alex is 65 in 2040: the 2038 return
    expect(priorMagiYears(doc, 2040, 65)).toEqual([2038, 2039]);
    expect(priorMagiYears({ ...doc, priorMagi: { "2024": { filingStatus: "single", magiCents: "1" } } }, 2026, 65)).toEqual([2024]);
  });

  it("an income is stored with a filing status and removed when blank", () => {
    let s = couple();
    s = typed(s, "priorMagi.2025", "250,000", parsePriorMagi(s.doc, 2025));
    expect(s.doc.priorMagi).toEqual({ "2025": { filingStatus: "married_joint", magiCents: "25000000" } });
    s = setValue(s, "priorMagi.2025.filingStatus", "single");
    s = typed(s, "priorMagi.2025", "240000", parsePriorMagi(s.doc, 2025));
    expect(s.doc.priorMagi["2025"]).toEqual({ filingStatus: "single", magiCents: "24000000" });
    expect(draftErrors(typed(s, "priorMagi.2025", "lots", parsePriorMagi(s.doc, 2025))).map((e) => e.path)).toEqual(["priorMagi.2025"]);
    expect(typed(s, "priorMagi.2025", "", parsePriorMagi(s.doc, 2025)).doc.priorMagi).toEqual({});
  });
});

describe("items", () => {
  it("new income streams, goals and conversions are valid once their blanks are typed", () => {
    expect(nextItemId("pension", { pension1: 1, pension3: 1 })).toBe("pension2");
    const start = removeSecondPerson(couple());
    const s = (["part_time", "pension", "annuity", "rental", "other"] as const).reduce((acc, kind) => addIncome(acc, kind).state, start);
    expect(RetirementProfileDoc.safeParse(s.doc).success).toBe(true);
    expect(draftErrors(s).map((e) => e.path)).toEqual(["incomes.part_time1.annualCents", "incomes.pension1.monthlyCents", "incomes.annuity1.monthlyCents", "incomes.rental1.annualNetCents", "incomes.other1.annualCents"]);
    expect(addIncome(start, "salary").id).toBe("salary1"); // salary_p1 is taken
    expect(draftErrors(addGoal(start, 2030).state).map((e) => e.path)).toEqual(["spending.goals.goal1.name", "spending.goals.goal1.amountCents"]);
    expect(draftErrors(addConversion(start, 2030).state).map((e) => e.path)).toEqual(["rothConversions.conversion1.annualCents"]);
  });

  it("a stream given to the other person takes along the ages that followed the first", () => {
    const s = addIncome(couple(), "part_time").state; // from p1's retirement to p1's age 70
    expect(setIncomePerson(s, "incomes.part_time1", "p2").doc.incomes["part_time1"]).toMatchObject({ personId: "p2", start: { at: "retirement", personId: "p2" }, end: { at: "age", personId: "p2", age: 70 } });
    const mixed = setValue(s, "incomes.part_time1.start.personId", "p2");
    expect(setIncomePerson(setValue(mixed, "incomes.part_time1.end", undefined), "incomes.part_time1", "p2").doc.incomes["part_time1"]).not.toHaveProperty("end");
  });

  it("phases: one more five years on, at most four, and a removal keeps what is typed in the others", () => {
    let s = addPhase(couple());
    expect(s.doc.spending.phases[3]).toEqual({ label: "", fromAge: 90, multiplierBp: 10000 });
    expect(addPhase(s)).toBe(s);
    s = requireValue(s, "spending.phases.3.label", "Enter a name");
    s = removePhase(s, 1);
    expect(s.doc.spending.phases.map((p) => p.fromAge)).toEqual([60, 85, 90]);
    expect(draftErrors(s)).toEqual([{ path: "spending.phases.2.label", message: "Enter a name" }]);
  });
});

describe("contributions", () => {
  const accounts = fixtureBaseline().contributions;
  const of = (id: string) => accounts.find((c) => c.accountId === id);

  it("live figures and their evidence (inputs §3.4 R9)", () => {
    expect(liveContribution(of(IDS.K))).toEqual({ employeeCents: "1200000", employerCents: "600000" });
    expect(liveContribution(of(IDS.R))).toEqual({ employeeCents: "300000", employerCents: "0" });
    expect(liveContribution(of(IDS.T))).toBeNull();
    expect(contributionEvidence(of(IDS.K))).toBe("Measured over 12 months of deposits; the employer's part is labelled in the deposits");
    expect(contributionEvidence(of(IDS.R))).toBe("From a planned recurring transfer, not measured deposits");
    expect(contributionEvidence(undefined)).toBe("No contributions were found in the live data");
  });

  it("a setting exists only while a part is not the default", () => {
    let s = setContribution(couple(), IDS.K, "employer", { mode: "formula", matchBp: 5000, capBpOfSalary: 600 }, "pre_tax");
    expect(s.doc.contributions[IDS.K]).toEqual({ employee: { mode: "live" }, employer: { mode: "formula", matchBp: 5000, capBpOfSalary: 600 } });
    s = setContribution(s, IDS.K, "employer", { mode: "live" }, "pre_tax");
    expect(s.doc.contributions).toEqual({});
    s = setContribution(s, IDS.S, "employee", { mode: "annual", annualCents: "100" }, "cash");
    expect(s.doc.contributions[IDS.S]).toEqual({ employee: { mode: "annual", annualCents: "100" }, employer: { mode: "none" } });
    expect(setContribution(s, IDS.S, "employee", { mode: "none" }, "cash").doc.contributions).toEqual({});
  });
});

describe("Social Security", () => {
  it("a new estimate claims at the full retirement age and asks for the benefit", () => {
    expect(fullRetirementAge(FRA, 1957)).toEqual({ years: 66, months: 6 });
    let s = setValue(couple(), "people.p1.birthYear", 1957);
    s = setSsMode(s, "p1", "none", FRA, "2026-10-14");
    s = setSsMode(s, "p1", "estimate", FRA, "2026-10-14");
    expect(s.doc.socialSecurity.p1).toEqual({ mode: "estimate", monthlyAtFraCents: "0", asOfYear: 2026, claimAge: { years: 66, months: 6 } });
    expect(draftErrors(s).map((e) => e.path)).toEqual(["socialSecurity.p1.monthlyAtFraCents"]);
    expect(setSsMode(s, "p1", "receiving", FRA, "2026-10-14").doc.socialSecurity.p1).toMatchObject({ startedMonth: "2026-10" });
  });

  it("previews only the estimates", () => {
    const s = couple();
    expect(ssPreviewRequest(s.doc, 2026)).toEqual({
      ids: ["p1", "p2"],
      body: {
        startYear: 2026,
        people: [
          { birthYear: 1975, birthMonth: 6, monthlyAtFraCents: "280000", asOfYear: 2026, claimAgeMonths: 804 },
          { birthYear: 1977, birthMonth: 9, monthlyAtFraCents: "190000", asOfYear: 2026, claimAgeMonths: 804 },
        ],
      },
    });
    const one = setSsMode(s, "p1", "none", FRA, "2026-10-14");
    expect(ssPreviewRequest(one.doc, 2026)?.ids).toEqual(["p2"]);
    expect(ssPreviewRequest(setSsMode(one, "p2", "none", FRA, "2026-10-14").doc, 2026)).toBeNull();
  });
});

describe("issues", () => {
  const issue = (path: string, severity: PlanIssue["severity"] = "warning", code = "basis_unknown"): PlanIssue => ({ code, severity, path, message: path });

  it("the server's list while unedited; the browser's plus the server's run-settings issues once edited; none before the people are known", () => {
    const server = [issue("settings.taxRuleSet"), issue("contributions.x", "warning", "contribution_over_limit")];
    const inline = [issue("incomes.a"), issue("settings.seed"), issue("", "error", "override_invalid")];
    expect(formIssues({ state: couple(), server, inline })).toEqual(server);
    expect(formIssues({ state: setValue(couple(), "state", "UT"), server, inline }).map((i) => i.path)).toEqual(["incomes.a", "settings.taxRuleSet"]);
    expect(formIssues({ state: newProfileForm(fixtureBaseline()), server, inline })).toEqual([]);
  });

  it("counts them by step; run-settings and whole-plan issues belong to none", () => {
    const counts = stepCounts([issue("accounts.a.owner", "error"), issue("allocation.glidePath"), issue("settings.paths", "error"), issue("", "error")], [{ path: "people.p1.name" }]);
    expect(counts.accounts).toEqual({ errors: 1, warnings: 1 });
    expect(counts.people).toEqual({ errors: 1, warnings: 0 });
    expect(counts.savings).toEqual({ errors: 0, warnings: 0 });
  });

  it("the way to a field that is not on the page is its nearest parent", () => {
    expect(pathAndParents("people.p1.name")).toEqual(["people.p1.name", "people.p1", "people"]);
    expect(pathAndParents("")).toEqual([]);
  });

  it("maps a refused save to its field", () => {
    expect(serverFieldError(new ApiError(400, "doc/people/p1/name: String must contain at most 40 character(s)", "validation"))).toEqual({ path: "people.p1.name", message: "String must contain at most 40 character(s)" });
    expect(serverFieldError(new ApiError(400, "expectedRevision: Required", "validation"))).toBeNull();
    expect(serverFieldError(new ApiError(409, "doc/x: y", "revision_conflict"))).toBeNull();
  });
});

describe("provenance and changes", () => {
  it("labels by source, and by scenario when the scenario typed it", () => {
    expect([allocationProvenance("holdings", true), allocationProvenance("override", false), allocationProvenance("override", true), allocationProvenance("household_target", false)]).toEqual(["live", "profile", "scenario", "default"]);
    expect([basisProvenance({}, false, false), basisProvenance({ basis: { knownCents: "0", unknownValueCents: "0", coverage: "full" } }, false, false), basisProvenance({}, true, false)]).toEqual(["default", "live", "profile"]);
  });

  it("a changed path marks its field, its parents and what a whole new item holds", () => {
    const base = couple();
    const doc = addGoal(setValue(base, "people.p1.retirementAge", 62), 2030).state.doc;
    const changed = changedPaths(base.doc, doc);
    expect(changed).toEqual(["people.p1.retirementAge", "spending.goals.goal1"]);
    expect(["people.p1.retirementAge", "people.p1", "spending.goals.goal1.year", "people.p1.name", "people.p10"].map((p) => isPathChanged(changed, p))).toEqual([true, true, true, false, false]);
  });

  it("a mix in words, largest first", () => {
    expect(mixText({ us_stock: 2500, intl_stock: 0, bonds: 7450, cash: 50, real_estate: 0, other: 0 }, (c) => c)).toBe("bonds 74.5%, us_stock 25%, cash 0.5%");
  });
});

describe("a profile loaded again", () => {
  const baseline = fixtureBaseline();
  it("keeps the edits when only the balances were refreshed, adopts another document, and leaves an edited form its old revision", () => {
    const base = couple();
    const edited = setValue(base, "state", "UT");
    const other = setValue(base, "state", "WY").doc;
    expect(adoptProfile({ state: edited, revision: 3 }, { doc: base.doc, baseline, revision: 4 })).toEqual({ state: edited, revision: 4 });
    expect(adoptProfile({ state: base, revision: 3 }, { doc: other, baseline, revision: 4 })).toEqual({ state: formOf(other), revision: 4 });
    expect(adoptProfile({ state: edited, revision: 3 }, { doc: other, baseline, revision: 4 }).revision).toBe(3);
  });
});
