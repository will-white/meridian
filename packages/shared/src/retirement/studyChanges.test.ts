import { describe, expect, it } from "vitest";
import { hashableInput } from "./freeze.js";
import { resolvePlan } from "./resolve.js";
import { defaultRunSettings } from "./settings.js";
import type { CandidateLabel, StudyResult } from "./studies.js";
import { candidateChange, choiceConflict, chosenChange, createStudyResolver, retirementPatch, SAFE_SPENDING_KEY, spendingPatch } from "./studyChanges.js";
import { fixtureResolveArgs, fixtureResolveContext } from "./testFixtures.js";

// The fixture: plan from 2026-10; Alex (p1) born June 1975, retires at 60; Sam (p2) born September 1977, at 62.

const { today, meta, ...env } = fixtureResolveContext();
const source = (overrides: Record<string, unknown> = {}) => {
  const { doc, settings, baseline } = fixtureResolveArgs();
  return { doc, overrides, settings, baseline, today, meta };
};
const plain = (r: { input?: Parameters<typeof hashableInput>[0] | undefined }) => hashableInput(r.input!);

describe("what a study's choice changes", () => {
  it("no change resolves the scenario itself", () => {
    const overrides = { people: { p1: { retirementAge: 63 } } };
    const again = createStudyResolver(source(overrides), env)({});
    expect(plain(again)).toEqual(plain(resolvePlan({ ...fixtureResolveArgs(), overrides }, fixtureResolveContext())));
    expect(again.input!.household.people[0]!.retirementMonth).toBe("2038-06"); // 1975-06 plus 63 years
  });

  it("a retirement age replaces a month typed in the scenario or in the profile, and leaves the scenario's other changes", () => {
    const people = fixtureResolveArgs().doc.people;
    const option = { now: false, ages: [{ personId: "p1" as const, age: 58 }] };
    const patch = retirementPatch(option, people, "2026-10");
    expect(patch).toEqual({ people: { p1: { retirementAge: 58, retirementMonth: null } } });
    const changed = createStudyResolver(source({ people: { p1: { retirementMonth: "2034-02" } }, state: "TX" }), env)(patch).input!;
    expect(changed.household.people[0]!.retirementMonth).toBe("2033-06"); // 1975-06 plus 58 years
    expect(changed.household.state).toBe("TX");
    const typed = source();
    typed.doc.people.p1.retirementMonth = "2034-02";
    expect(createStudyResolver(typed, env)(patch).input!.household.people[0]!.retirementMonth).toBe("2033-06");
  });

  it("retiring now, or at an age already reached when the plan starts, is the plan's first month", () => {
    const people = fixtureResolveArgs().doc.people;
    const first = { retirementMonth: "2026-10" };
    // Alex turned 51 in June 2026 and turns 52 in June 2027.
    expect(retirementPatch({ now: true, ages: [{ personId: "p1", age: 51 }] }, people, "2026-10")).toEqual({ people: { p1: first } });
    expect(retirementPatch({ now: false, ages: [{ personId: "p1", age: 51 }, { personId: "p2", age: 50 }] }, people, "2026-10")).toEqual({
      people: { p1: first, p2: { retirementAge: 50, retirementMonth: null } },
    });
  });

  it("each kind of candidate: settings for orders and conversions, the document for claiming ages and an emptied schedule", () => {
    const settings = { ...defaultRunSettings(), conversions: { kind: "level" as const, annualCents: "100", window: {} } };
    const change = (label: CandidateLabel) => candidateChange(label, settings);
    const order = { kind: "bracket_fill" as const, bracket: 1, cashReserveCents: "5" };
    expect(change({ type: "order", order })).toEqual({ patch: {}, settings: { ...settings, withdrawalOrder: order } });
    expect(change({ type: "schedule" })).toEqual({ patch: {}, settings: { ...settings, conversions: { kind: "schedule" } } });
    expect(change({ type: "claiming", ages: [{ personId: "p2", years: 68, months: 3 }] })).toEqual({ patch: { socialSecurity: { p2: { claimAge: { years: 68, months: 3 } } } }, settings });

    // All three at once: the settings of two of them and the document changes of the claiming ages and the emptied schedule.
    const ages = [{ personId: "p2" as const, years: 68, months: 3 }];
    const claim = { socialSecurity: { p2: { claimAge: { years: 68, months: 3 } } } };
    const rule = { kind: "level" as const, annualCents: "700", window: {} };
    expect(change({ type: "combined", ages, order, conversions: { type: "conversions", rule } })).toEqual({ patch: claim, settings: { ...settings, withdrawalOrder: order, conversions: rule } });
    expect(change({ type: "combined", ages, order, conversions: { type: "no_conversions" } })).toEqual({ patch: { rothConversions: null, ...claim }, settings: { ...settings, withdrawalOrder: order, conversions: { kind: "schedule" } } });

    const none = change({ type: "no_conversions" });
    const resolve = createStudyResolver(source(), env);
    expect(resolve({}).input!.rothConversions).toHaveLength(1);
    expect(resolve(none.patch, none.settings).input!.rothConversions).toEqual([]);
  });

  it("a rule given in the settings adds the empty Roth account the converting person lacks", () => {
    const change = candidateChange({ type: "conversions", rule: { kind: "level", annualCents: "1000000", window: {} } }, fixtureResolveArgs().settings);
    const bare = source();
    bare.doc.rothConversions = {};
    const ids = (input: { accounts: { id: string }[] }) => input.accounts.map((a) => a.id).filter((id) => id.startsWith("synthetic:roth"));
    expect(ids(createStudyResolver(bare, env)({}).input!)).toEqual([]);
    expect(ids(createStudyResolver(bare, env)(change.patch, change.settings).input!)).toEqual(["synthetic:roth:p1"]);
  });

  it("a spending answer becomes typed base and essential amounts", () => {
    const { spending } = createStudyResolver(source(), env)(spendingPatch("5000000", "3000000")).input!;
    expect([spending.baseAnnualCents, spending.essentialAnnualCents]).toEqual(["5000000", "3000000"]);
  });

  it("overrides that no longer apply stay the resolver's error", () => {
    const { input, issues } = createStudyResolver(source({ people: { p1: { retirementAge: "soon" } } }), env)({ state: "TX" });
    expect(input).toBeUndefined();
    expect(issues.map((i) => i.code)).toEqual(["override_invalid"]);
  });
});

describe("chosenChange: what route 30 saves", () => {
  const { doc, settings } = fixtureResolveArgs();
  const plan = { doc: doc as never, settings, startMonth: "2026-10" };
  const result = (r: object) => ({ schemaVersion: 1, heirTaxBp: 2200, digest: "0", candidates: [], reasons: [], notes: [], ...r }) as unknown as StudyResult;

  it("a scored candidate's change; an invalid candidate, or a key the study lacks, is no choice", () => {
    const candidates = [
      { key: "late", label: { type: "claiming", ages: [{ personId: "p1", years: 70, months: 0 }] }, status: "scored" },
      { key: "bad", label: { type: "schedule" }, status: "invalid" },
    ];
    const r = result({ kind: "claiming", candidates });
    expect(chosenChange(r, "late", plan)).toEqual({ patch: { socialSecurity: { p1: { claimAge: { years: 70, months: 0 } } } }, settings });
    expect(chosenChange(r, "bad", plan)).toBeUndefined();
    expect(chosenChange(r, SAFE_SPENDING_KEY, plan)).toBeUndefined();
  });

  it("the safe amount under its own key, when one was found", () => {
    const answer = { kind: "safe_spending", outcome: "found", annualCents: "8430000", essentialAnnualCents: "5000000" };
    expect(chosenChange(result({ kind: "safe_spending", answer }), SAFE_SPENDING_KEY, plan)).toEqual({ patch: spendingPatch("8430000", "5000000"), settings });
    expect(chosenChange(result({ kind: "safe_spending", answer }), "other", plan)).toBeUndefined();
    expect(chosenChange(result({ kind: "safe_spending", answer: { kind: "safe_spending", outcome: "none" } }), SAFE_SPENDING_KEY, plan)).toBeUndefined();
  });

  it("a scored retirement age", () => {
    const options = [{ key: "a58", status: "scored", now: false, ages: [{ personId: "p1", age: 58 }] }, { key: "a57", status: "invalid", now: false, ages: [{ personId: "p1", age: 57 }] }];
    const r = result({ kind: "earliest_retirement", answer: { kind: "earliest_retirement", options } });
    expect(chosenChange(r, "a58", plan)).toEqual({ patch: { people: { p1: { retirementAge: 58, retirementMonth: null } } }, settings });
    expect(chosenChange(r, "a57", plan)).toBeUndefined();
  });

  it("a choice about someone who is gone, or has no claiming age to choose, is named before it is made", () => {
    const ages = [{ personId: "p1", years: 70, months: 0 }, { personId: "p2", years: 67, months: 0 }];
    const claiming = result({ kind: "claiming", candidates: [{ key: "late", label: { type: "claiming", ages }, status: "scored" }] });
    const options = [{ key: "a58", status: "scored", now: false, ages: [{ personId: "p1", age: 58 }, { personId: "p2", age: 56 }] }];
    const retiring = result({ kind: "earliest_retirement", answer: { kind: "earliest_retirement", options } });
    const estimate = { mode: "estimate", monthlyAtFraCents: "200000", asOfYear: 2026, claimAge: { years: 67, months: 0 } };
    const people = (doc as { people: { p1: unknown; p2: unknown } }).people;
    const both = { people, socialSecurity: { p1: estimate, p2: estimate } } as never;
    const alone = { people: { p1: people.p1 }, socialSecurity: { p1: estimate } } as never;
    const claimed = { people, socialSecurity: { p1: estimate, p2: { mode: "receiving", monthlyCents: "150000", asOfYear: 2026, startedMonth: "2025-01" } } } as never;
    expect([choiceConflict(claiming, "late", both), choiceConflict(retiring, "a58", both), choiceConflict(retiring, "a58", claimed)]).toEqual([undefined, undefined, undefined]);
    expect(choiceConflict(claiming, "late", alone)).toEqual({ personId: "p2", reason: "no_person" });
    expect(choiceConflict(retiring, "a58", alone)).toEqual({ personId: "p2", reason: "no_person" });
    expect(choiceConflict(claiming, "late", claimed)).toEqual({ personId: "p2", reason: "no_claim_age" });
    expect(choiceConflict(claiming, "unknown", alone)).toBeUndefined();
    const combined = result({ kind: "combined", candidates: [{ key: "all", label: { type: "combined", ages, order: { kind: "default", cashReserveCents: "0" }, conversions: { type: "schedule" } }, status: "scored" }] });
    expect(choiceConflict(combined, "all", both)).toBeUndefined();
    expect(choiceConflict(combined, "all", alone)).toEqual({ personId: "p2", reason: "no_person" });
  });
});
