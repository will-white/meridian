import { describe, expect, it } from "vitest";
import { claimingResult, combinedResult, pair, retirementResult, rothReserveResult, rothResult, sensitivityResult, spendingResult, study, activeStudy } from "../components/retirement/studyFixtures.js";
import { aboutDollars, answerLine, breakEvenText, choiceIn, choiceText, doingText, planErrorLink, saveOptions, scenarioNameFor, startQuestion, studyBlocked, studyCards, studyPageState, studyProgressView, verdictText, type StudyNames } from "./retirementStudies.js";
import { ageRows, checkRows, choiceRows, claimingDisagreement, claimingGrid, claimingShortList, conditionRows, conversionFacts, gainHeading, heirRateRows, partRows, pointsText, probeRows, sensitivityRows, spendingCurve, taxesView } from "./retirementStudyViews.js";

const RATES = [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37];
const NAMES: StudyNames = { people: { p1: "Alex", p2: "Sam" }, setting: { rates: RATES } };

describe("the verdict of a comparison (optimizers.md §12)", () => {
  it("a clear winner is named with the fresh figures, not the search's", () => {
    const v = verdictText(rothResult(), NAMES);
    expect(v.headline).toBe("Filling the 12% bracket with conversions leaves about $1,010,000 more after tax than not converting, and it was better in 99% of futures.");
    expect(v.details).toEqual(["It is ahead of not converting whatever tax your heirs pay."]);
    expect(v.tone).toBe("ok");
  });

  it("nothing beats leaving the money alone, with the rate that would change it", () => {
    const r = rothResult({ winnerKey: "none", verdict: "naive_best", heirTaxBp: 1200, breakEvenHeirBp: undefined, reasons: [
      { code: "naive_leads", data: { key: "fill:b1", won: 1, lost: 9, meanDiffCents: "-1234500" } },
      { code: "heir_rate_below_break_even", data: { key: "fill:b1", heirTaxBp: 1200, breakEvenBp: 1900 } },
      { code: "already_best", data: { key: "none" } },
    ] });
    const v = verdictText(r, NAMES);
    expect(v.headline).toBe("No conversion beat leaving the money alone.");
    const level = verdictText({ ...r, reasons: [{ code: "naive_leads", data: { key: "fill:b1", won: 0, lost: 0, meanDiffCents: "0" } }] }, NAMES);
    expect(level.details).toEqual(["The closest other choice, filling the 12% bracket with conversions, came out the same on average."]);
    const ahead = verdictText({ ...r, reasons: [{ code: "naive_leads", data: { key: "fill:b1", won: 0, lost: 3, meanDiffCents: "135905430" } }] }, NAMES);
    expect(ahead.details).toEqual(["The closest other choice, filling the 12% bracket with conversions, came out $1,360,000 ahead on average, but was not checked on every future."]);
    expect(v.details).toEqual([
      "The closest other choice, filling the 12% bracket with conversions, came out $12,300 behind on average.",
      "If your heirs pay 12%, filling the 12% bracket with conversions does not pay off; it would above 19%.",
      "Your plan does not convert, so there is nothing to change.",
    ]);
  });

  it("a plan that runs out in every future has nothing to compare, and the answer says what to ask instead", () => {
    const empty = { ...rothResult().candidates[0]!.score!, successPaths: 0, afterTaxReal: { p10: "0", p50: "0", mean: "0" }, freeMean: "0", deferredMean: "0" };
    const candidates = rothResult().candidates.map((c) => ({ ...c, score: empty, tied: true }));
    const r = rothResult({ winnerKey: "none", verdict: "naive_best", breakEvenHeirBp: undefined, candidates, reasons: [{ code: "naive_leads", data: { key: "fill:b1", won: 0, lost: 0, meanDiffCents: "0" } }] });
    const v = verdictText(r, NAMES);
    expect(v).toMatchObject({ headline: "This plan runs out of money in every one of 10,000 futures, so there is nothing left to compare.", tone: "warn" });
    expect(v.details).toEqual(['Look first at spending, the retirement date and income: "How much can I spend?" and "How early can I retire?" search for what holds. To see which choice pays more on the way there, ask "What works best together?" with the goal "Most income over a lifetime".']);
    // One funded future, or something left in one, is something to compare.
    expect(verdictText({ ...r, candidates: candidates.map((c) => ({ ...c, score: { ...empty, successPaths: 1 } })) }, NAMES).headline).toBe("No conversion beat leaving the money alone.");
  });

  it("claiming: equal choices, or one that funds more futures", () => {
    const equal = claimingResult({ winnerKey: "claim:p1-66-0:p2-66-0", verdict: "naive_best", candidates: claimingResult().candidates.map((c) => ({ ...c, tied: true })) });
    expect(verdictText(equal, NAMES).headline).toBe("Nine claiming choices are equal here. Yours is one of them.");
    const v = verdictText(claimingResult(), NAMES);
    expect(v.headline).toBe("Claiming at 66 (Alex) and 70 (Sam) funds 80 more futures of 10,000 than the ages in your plan (90 futures better, 10 worse).");
    expect(v.details[0]).toBe("One other choice is the same as far as this simulation can tell; the one that leaves most after tax is named here.");
  });

  it("a winner that does not hold, one that fails more often on fresh paths, and one carried by a few futures", () => {
    const fresh = (p: ReturnType<typeof pair>) => ({ ...rothResult().confirm!, pair: p });
    const noise = rothResult({ verdict: "not_confirmed", confirm: fresh(pair("100000", { moneyDistinct: false })), reasons: [{ code: "within_noise", data: { key: "fill:b1", won: 5, lost: 4, meanDiffCents: "100000", seCents: "1000000", fresh: true } }] });
    expect(verdictText(noise, NAMES)).toEqual({ headline: "Filling the 12% bracket with conversions led in the search, but on fresh simulated futures it was not clearly better than not converting.", details: ["The average difference on fresh futures was $1,000, with a margin of $19,600 either way."], tone: "neutral" });
    const fails = rothResult({ verdict: "not_confirmed", confirm: fresh(pair("90000000", { won: 3, lost: 40 })), reasons: [{ code: "success_falls", data: { key: "fill:b1", won: 3, lost: 40, fresh: true } }] });
    expect(verdictText(fails, NAMES).headline).toContain("it was funded less often than not converting");
    expect(verdictText(fails, NAMES).details).toEqual(["More futures fail with it (3 futures better, 40 worse)."]);
    const mixed = rothResult({ verdict: "mixed", reasons: [{ code: "median_not_ahead", data: { key: "fill:b1", medianDiffCents: "-500000", fresh: true } }] });
    expect(verdictText(mixed, NAMES)).toMatchObject({ tone: "warn", details: ["In the middle future it is $5,000 behind: a few very good futures carry the average."] });
  });

  it("a choice that did not hold and what was checked after it", () => {
    const [first, fresh, dropped] = checkRows(rothReserveResult(), NAMES);
    const { headline, details, tone } = verdictText(rothReserveResult(), NAMES);
    expect(tone).toBe("ok");
    expect(headline).toMatch(/leaves about \$1,010,000 more after tax/);
    expect(details.at(-1)).toBe("Filling the 10% bracket with conversions led the search, but did not hold on fresh futures: more of them fail with it (0 futures better, 10 worse).");
    expect([first!.label, fresh!.label, dropped!.label]).toEqual(["On the futures of the search", "On fresh futures", "Did not hold: Fill the 10% bracket with conversions"]);
    expect(dropped).toMatchObject({ success: "0 better, 10 worse", gain: "+$610,547 ± $19,600" });
    expect(choiceRows(rothReserveResult(), NAMES).find((c) => c.key === "fill:b0")!.badges).toEqual([{ text: "did not hold", tone: "neutral" }]);

    // Nothing held: the first is what the headline is about, the others follow.
    const base = rothReserveResult();
    const none = rothResult({ verdict: "not_confirmed", confirm: { ...rothResult().confirm!, failed: base.confirm!.failed! }, reasons: [{ code: "check_failed", data: { key: "fill:b0", seed: 2415919105, moreFail: false, won: 1, lost: 0, meanDiffCents: "120000", seCents: "50000" } }] });
    expect(verdictText(none, NAMES).details).toEqual(["Filling the 10% bracket with conversions was checked next, on fresh futures of its own, and did not hold either: its gain there was not clear enough ($1,200 ahead on average)."]);
    // A gain of 99 errors that the middle future has no part in is not "not clear enough".
    const carried = (medianDiffCents: string) => verdictText({ ...none, reasons: [{ code: "check_failed", data: { key: "fill:b0", seed: 2415919105, moreFail: false, won: 0, lost: 0, meanDiffCents: "1980000", seCents: "20000", medianDiffCents } }] }, NAMES).details[0];
    expect(carried("0")).toBe("Filling the 10% bracket with conversions was checked next, on fresh futures of its own, and did not hold either: it is $19,800 ahead there on average, but the middle future gains nothing: a few very good ones carry it.");
    expect(carried("-100")).toContain("but the middle future is behind: a few very good ones carry it.");
  });

  it("the break-even rate runs the other way for a winner that leaves more pre-tax money", () => {
    expect(breakEvenText(rothResult({ breakEvenHeirBp: 1950 }))).toBe("It is ahead as long as your heirs would pay more than 19.5% on pre-tax money.");
    const c = rothResult().confirm!;
    const more = rothResult({ breakEvenHeirBp: 1950, confirm: { ...c, winner: { ...c.winner, deferredMean: "190000000" } } });
    expect(breakEvenText(more)).toBe("It is ahead as long as your heirs would pay less than 19.5% on pre-tax money.");
  });

  it("without sampling it speaks of start years", () => {
    const { confirm: _, ...rest } = rothResult({ notes: ["no_sampling"] });
    expect(verdictText(rest, NAMES).headline).toContain("better in 99% of start years");
    expect(checkRows(rest, NAMES)).toEqual([]);
  });

  it("choices are named by people when there are two; amounts round to three digits", () => {
    expect(choiceText({ type: "claiming", ages: [{ personId: "p1", years: 66, months: 4 }] })).toBe("At 66 and 4 months");
    expect(doingText({ type: "claiming", ages: [{ personId: "p1", years: 67, months: 0 }] })).toBe("claiming at 67");
    expect(doingText({ type: "order", order: { kind: "bracket_fill", bracket: 1, cashReserveCents: "0" } }, NAMES)).toBe("paying pre-tax first, up to the top of the 12% bracket");
    expect(["101234567", "-101750000", "99950", "0", "999999900"].map(aboutDollars)).toEqual(["$1,010,000", "-$1,020,000", "$1,000", "$0", "$10,000,000"]);
  });
});

describe("the solvers and the sensitivity", () => {
  it("safe spending: the amount, its band and the fresh check", () => {
    const v = verdictText(spendingResult());
    expect(v.headline).toBe("$84,300 a year (between $83,700 and $84,900 with this many paths) is the most that at least 90% of futures can pay, in today's dollars.");
    expect(v.details).toEqual([
      "Your plan spends $96,000, which succeeded in 79.9%: the answer is $11,700 a year less.",
      "$50,000 of it is essential, the same share as in your plan. Healthcare, goals and long-term care come on top.",
      "On fresh paths it succeeded in 89.8%.",
    ]);
  });

  it("a fresh interval wholly below the target is said to be optimistic; the outcomes without an answer", () => {
    const low = spendingResult({ confirm: { seed: 9, answer: { paths: 10000, successPaths: 8800, ci95Bp: [8735, 8862] }, plan: { paths: 10000, successPaths: 7990 } } });
    expect(verdictText(low).details).toContain("On fresh paths it succeeded in 88%. That is below 90% by more than chance explains, so take the answer as optimistic by about 2% of futures.");
    const without = { annualCents: undefined, essentialAnnualCents: undefined, band: undefined, confirm: undefined };
    expect(verdictText(spendingResult({ ...without, outcome: "even_zero_fails" })).headline).toBe("Even with no base spending, fewer than 90% of futures are funded.");
    expect(verdictText(spendingResult({ ...without, outcome: "beyond_search" })).headline).toContain("at every amount tried, up to $96,000 a year");
    expect(verdictText(spendingResult({ ...without, outcome: "not_applicable", reason: "rule_sets_spending", probes: [] })).headline).toContain("spending rule sets the amount");
  });

  it("the curve leaves out a rough look between the full counts", () => {
    const a = spendingResult({ probes: [{ annualCents: "8370000", paths: 10000, successPaths: 9060 }, { annualCents: "8400000", paths: 2000, successPaths: 1700 }, { annualCents: "8440000", paths: 10000, successPaths: 8998 }] }).answer;
    expect(a?.kind === "safe_spending" && spendingCurve(a).map((p) => p.x)).toEqual([83700, 84400]);
  });

  it("the curve holds the full counts, and the rough first look only outside them; the table every amount", () => {
    const a = spendingResult().answer;
    if (a?.kind !== "safe_spending") throw new Error("fixture");
    expect(spendingCurve(a).map((p) => [p.x, p.success])).toEqual([[76800, "95%"], [83700, "90.6%"], [84300, "90%"], [84400, "89.9%"], [96000, "80%"]]);
    expect(probeRows(a).map((r) => r.note)).toEqual([undefined, undefined, "the answer", undefined, "your plan"]);
  });

  it("earliest retirement: the ages, the one before it, now and none", () => {
    const v = verdictText(retirementResult(), NAMES);
    expect(v.headline).toBe("The earliest is Alex at 62 and Sam at 60.");
    expect(v.details).toEqual(["Funded in 91%, and in 90.8% on fresh paths.", "Alex at 61, Sam at 59: 89.5%, too close to 90% to call."]);
    expect(verdictText(retirementResult({ outcome: "none", answerKey: undefined, confirm: undefined }), NAMES).headline).toBe("No retirement age up to 63 and 61 is funded in 90% of futures.");
    const a = retirementResult().answer;
    if (a?.kind !== "earliest_retirement") throw new Error("fixture");
    expect(ageRows(a, NAMES).map((r) => [r.age, r.fresh, r.note])).toEqual([["Alex at 60, Sam at 58", "—", ""], ["Alex at 61, Sam at 59", "—", "too close to call"], ["Alex at 62, Sam at 60", "90.8%", "the earliest"], ["Alex at 63, Sam at 61", "—", ""]]);
  });

  it("sensitivity: the plan first, the largest effect next, what does not apply last", () => {
    const r = sensitivityResult();
    expect(verdictText(r).headline).toBe("Your plan is funded in 90% of futures. What would hurt most is returns 1 point lower a year: 78%.");
    if (r.answer?.kind !== "sensitivity") throw new Error("fixture");
    const rows = sensitivityRows(r.answer);
    expect(rows.map((x) => [x.key, x.change])).toEqual([["plan", "—"], ["returns_down", "−12 points"], ["spending_up", "−8 points"], ["returns_up", "+6 points"], ["spending_down", "+5 points"], ["retire_earlier", "—"], ["retire_later", "—"]]);
    expect(rows[5]!.note).toBe("Everyone asked about has already retired.");
    expect([0.04, -1, 3.44].map(pointsText)).toEqual(["0 points", "−1 point", "+3.4 points"]);
  });
});

describe("tables of a comparison", () => {
  it("best first with its marks; one that fails more often and one that could not run", () => {
    const rows = choiceRows(rothResult(), NAMES);
    expect(rows.map((r) => [r.key, r.gain, r.badges.map((b) => b.text)])).toEqual([
      ["fill:b3", "+$1,100,000", ["more futures fail"]],
      ["fill:b1", "+$1,040,000", ["best"]],
      ["fill:b0", "+$300,000", []],
      ["none", "—", ["your plan"]],
      ["level:9", "—", []],
    ]);
    expect(rows[4]!.issue).toBe("The amount is too large.");
    // 95,000 in all, less 26,000 of IRMAA and 51,000 of state tax.
    expect(rows[1]!.rest.slice(3, 6)).toEqual([{ label: "IRMAA", value: "$26,000" }, { label: "Marketplace, after credit", value: "$18,000" }, { label: "State tax", value: "$51,000" }]);
  });

  it("the search's gain beside the fresh one, with 1.96 standard errors", () => {
    expect(checkRows(rothResult(), NAMES).map((r) => [r.label, r.gain, r.success])).toEqual([
      ["On the futures it was chosen on", "+$1,040,000 ± $19,600", "20 better, 5 worse"],
      ["On fresh futures", "+$1,012,345 ± $19,600", "20 better, 5 worse"],
    ]);
  });

  it("taxes against the naive plan, how much converts, and other heirs' rates", () => {
    const t = taxesView(rothResult(), NAMES)!;
    expect(t.rows.map((r) => [r.label, r.difference])).toEqual([["Federal tax", "−$40,000"], ["Medicare surcharges (IRMAA)", "+$6,000"], ["Marketplace premium after credit", "+$3,000"], ["State tax", "−$4,000"], ["All of them", "−$35,000"]]);
    // 800,000 a path over 10 converting years a path; 30,000 of 100,000 of those years.
    expect(conversionFacts(rothResult())).toEqual(["It converts $80,000 in an average converting year and $800,000 over a lifetime, in today's dollars.", "In 30% of those years the tax had to come from pre-tax money."]);
    expect(heirRateRows(rothResult())).toEqual([{ rate: "0%", gain: "+$200,000", own: false }, { rate: "12%", gain: "+$248,000", own: false }, { rate: "22%", gain: "+$288,000", own: true }, { rate: "32%", gain: "+$328,000", own: false }]);
  });
});

describe("charges a study did not compute", () => {
  it("read not modelled, never 0; the total is of what was computed", () => {
    const r = rothResult({ chargesModelled: { irmaa: true, aca: false, stateTax: false } });
    expect(choiceRows(r, NAMES)[1]!.rest.slice(3, 6).map((x) => x.value)).toEqual(["$26,000", "not modelled", "not modelled"]);
    expect(taxesView(r, NAMES)!.rows.slice(1, 4)).toEqual([
      { label: "Medicare surcharges (IRMAA)", winner: "$26,000", naive: "$20,000", difference: "+$6,000" },
      { label: "Marketplace premium after credit", winner: "not modelled", naive: "not modelled", difference: "—" },
      { label: "State tax", winner: "not modelled", naive: "not modelled", difference: "—" },
    ]);
  });
});

describe("the claiming grid", () => {
  it("people on the axes, the best, the equal and the plan marked", () => {
    const g = claimingGrid(claimingResult(), "success", NAMES)!;
    expect([g.rowPerson, g.columnPerson, g.columns, g.rows.map((r) => r.age)]).toEqual(["Alex", "Sam", ["62", "66", "70"], ["62", "66", "70"]]);
    // 90% + 100/10,000.
    expect(g.best).toMatchObject({ text: "91%", choice: "Alex at 66, Sam at 70", level: 100 });
    expect(claimingShortList(g).map((c) => [c.choice, c.best, c.tied, c.current])).toEqual([["Alex at 66, Sam at 70", true, true, false], ["Alex at 70, Sam at 70", false, true, false], ["Alex at 66, Sam at 66", false, false, true]]);
  });

  it("the other measure has its own best and no tie set; the page says that they disagree", () => {
    const g = claimingGrid(claimingResult(), "lifetime_income", NAMES)!;
    expect(g.best!.choice).toBe("Alex at 62, Sam at 62");
    expect(g.rows.flatMap((r) => r.cells).some((c) => c!.tied)).toBe(false);
    expect(claimingDisagreement(claimingResult(), NAMES)).toContain("Most futures are funded with Alex at 66, Sam at 70 (91%); the most income over a lifetime comes with Alex at 62, Sam at 62 ($5.2M).");
  });
});

describe("states", () => {
  it("each status of a study's page", () => {
    const r = rothResult();
    expect(studyPageState(undefined, null).kind).toBe("loading");
    expect(studyPageState(undefined, new Error("x")).kind).toBe("error");
    expect(studyPageState(activeStudy(r), null).kind).toBe("active");
    expect(studyPageState(study(r, { status: "failed", errorCode: "timeout", result: null }), null)).toMatchObject({ kind: "failed", text: expect.stringContaining("time limit") });
    expect(studyPageState(study(r, { status: "cancelled", result: null }), null).kind).toBe("cancelled");
    expect(studyPageState(study(r), null)).toMatchObject({ kind: "ready", stale: null });
    expect(studyPageState(study(r, { current: false }), null)).toMatchObject({ stale: "Your plan or the planner changed since this ran" });
  });

  it("progress: the time left from the rate so far, once a tenth is done; a worker that stopped", () => {
    const now = Date.parse("2026-10-14T12:00:11.000Z");
    // 20% in 10 seconds leaves 40.
    expect(studyProgressView(activeStudy(rothResult()), now, false)).toEqual({ statusText: "Looking at every choice", progressBp: 2000, detail: "20% · 28,000 of 140,000 paths · 10.0 s · about 40 s left", canCancel: true });
    expect(studyProgressView(activeStudy(rothResult(), { progressBp: 900 }), now, true)).toMatchObject({ canCancel: false, detail: expect.not.stringContaining("left") });
    expect(studyProgressView(activeStudy(rothResult(), { stalled: true, cancelRequested: true }), now, false)).toMatchObject({ statusText: "The worker stopped answering", canCancel: true });
  });

  it("a card per question: the latest answer, the one before, the failure after it", () => {
    const older = study(rothResult(), { id: "e0000000-0000-4000-8000-000000000002" });
    const cards = studyCards([study(rothResult(), { status: "failed", errorCode: "timeout" }), study(rothResult()), older, activeStudy(claimingResult())]);
    const roth = cards.find((c) => c.kind === "roth_conversion")!;
    expect([cards.length, roth.latest!.id, roth.earlier.length, roth.ended!.text.includes("time limit"), roth.active]).toEqual([7, study(rothResult()).id, 1, true, null]);
    expect(cards.find((c) => c.kind === "claiming")).toMatchObject({ latest: null, active: { status: "running" } });
  });

  it("the answer that still holds goes on the card, though a newer one is out of date (an edit was undone)", () => {
    const newer = study(rothResult(), { current: false });
    const held = study(rothResult(), { id: "e0000000-0000-4000-8000-000000000002" });
    const card = studyCards([newer, held]).find((c) => c.kind === "roth_conversion")!;
    expect([card.latest!.id, card.earlier.map((s) => s.id)]).toEqual([held.id, [newer.id]]);
    // Without one that holds, the newest.
    const stale = studyCards([newer, { ...held, current: false }]).find((c) => c.kind === "roth_conversion")!;
    expect(stale.latest!.id).toBe(newer.id);
  });

  it("a question starts from the people of the plan", () => {
    const about = (who: "p1" | "p2" | "together") => ({ kind: "earliest_retirement" as const, params: { who, targetBp: 8000 } });
    expect(startQuestion("earliest_retirement", null, about("p2"), { p1: "Alex", p2: "Sam" })).toEqual(about("p2"));
    expect(startQuestion("earliest_retirement", null, about("p2"), { p1: "Alex" })).toEqual(about("together"));
    expect(startQuestion("earliest_retirement", about("p2"), about("p1"), { p1: "Alex" })).toEqual(about("together"));
    expect(startQuestion("earliest_retirement", null, about("p2"), undefined)).toEqual(about("p2"));
    expect(startQuestion("claiming", null, undefined, { p1: "Alex" })).toEqual({ kind: "claiming", params: { objective: "success" } });
  });

  it("one line per answer", () => {
    expect(answerLine(study(rothResult()), NAMES)).toBe("Filling the 12% bracket with conversions beats not converting.");
    expect(answerLine(study(spendingResult()), NAMES)).toContain("$84,300 a year");
    expect(answerLine(study(claimingResult({ verdict: "naive_best" })), NAMES)).toBe("No other claiming ages did better than yours.");
  });

  it("what stops a study from starting", () => {
    const error = { code: "x", severity: "error" as const, path: "settings.paths", message: "Too many paths" };
    expect(studyBlocked({ active: study(rothResult()), issues: [], pending: false })).toBe("One study at a time");
    expect(studyBlocked({ active: null, issues: [error], pending: false })).toBe("The plan has an error to fix first");
    expect(studyBlocked({ active: null, issues: [{ ...error, severity: "warning" }], pending: false })).toBeNull();
    expect(planErrorLink([error], "s1")).toEqual({ text: "Too many paths", link: { to: "/retirement/scenarios/s1?tab=settings", label: "Open the run settings" } });
  });

  it("what can be saved: the winner first, never the plan itself; a free name within the limit", () => {
    expect(saveOptions(rothResult(), NAMES).map((o) => o.key)).toEqual(["fill:b1", "fill:b0", "fill:b3"]);
    expect(saveOptions(retirementResult(), NAMES)[0]).toEqual({ key: "p1-62:p2-60", label: "Retire with Alex at 62 and Sam at 60" });
    expect(saveOptions(spendingResult())).toEqual([{ key: "answer", label: "Spend $84,300 a year" }]);
    expect(saveOptions(sensitivityResult())).toEqual([]);
    expect(scenarioNameFor("Base plan", "Fill the 12% bracket", [])).toBe("Base plan: fill the 12% bracket");
    expect(scenarioNameFor("Base plan", "Fill the 12% bracket", ["base plan: Fill the 12% bracket"])).toBe("Base plan: fill the 12% bracket (2)");
    expect(scenarioNameFor("Base plan", "Alex at 66", [])).toBe("Base plan: Alex at 66");
    expect(scenarioNameFor("x".repeat(80), "y", []).length).toBe(80);
  });
});

describe("when the plan's own claiming ages stand", () => {
  const plan = "claim:p1-66-0:p2-66-0";
  const other = "claim:p1-62-0:p2-70-0";
  const base = claimingResult();
  const r = claimingResult({
    winnerKey: plan, confirm: undefined, verdict: "naive_best", reasons: [{ code: "within_noise", data: { key: other, won: 3, lost: 0, fresh: false } }],
    candidates: base.candidates.map((c) => ({ ...c, tied: true })),
  });

  it("the reasons, the taxes and the save form name the same other choice", () => {
    expect(verdictText(r, NAMES).details.join(" ")).toContain("Claiming at 62 (Alex) and 70 (Sam) came out ahead, but not by more than chance (3 futures better, 0 worse).");
    expect(taxesView(r, NAMES)!.winner).toBe("Alex at 62, Sam at 70");
    expect(saveOptions(r, NAMES)[0]).toEqual({ key: other, label: "Alex at 62, Sam at 70" });
    expect(saveOptions(r, NAMES).map((o) => o.key)).not.toContain(plan);
  });

  it("no ages are called the best funded when none differ from the plan's", () => {
    expect(claimingDisagreement(r, NAMES)).toBe("Your ages fund as many futures as any others, as far as this simulation can tell; the most income over a lifetime comes with Alex at 62, Sam at 62 ($5.2M).");
  });

  it("a yearly amount has no cents", () => {
    expect(choiceText({ type: "conversions", rule: { kind: "level", annualCents: "6300000", window: {} } }, NAMES)).toBe("Convert $63,000 a year (today's dollars)");
  });
});

describe("a combined answer (docs/improvements.md)", () => {
  const r = combinedResult();

  it("the headline says what changes and by how much on the fresh futures, against the plan as it is", () => {
    const v = verdictText(r, NAMES);
    expect(v.headline).toBe("Changing the claiming ages, the withdrawal order and the conversions leaves about $300,000 more after tax than your plan as it is, and it was better in 99% of futures.");
    expect(v.details).toEqual(["It is ahead of your plan as it is whatever tax your heirs pay."]);
    expect(gainHeading(r)).toBe("Average gain against your plan");
    expect(verdictText(combinedResult({ winnerKey: "claiming" }), NAMES).headline).toMatch(/^Changing the claiming ages leaves about/);
  });

  it("part by part: the plan's choice, the new one, what it does alone and its share; the shares add up to the whole", () => {
    const parts = partRows(r, NAMES)!;
    expect(parts.rows.map((x) => [x.label, x.plan, x.choice, x.alone, x.added, x.share])).toEqual([
      ["Claiming ages", "Alex at 66, Sam at 66", "Alex at 70, Sam at 66", "+$99,000", "+$145,000", "+$120,000"],
      ["Withdrawal order", "Taxable first", "Pre-tax first, up to the top of the 10% bracket", "−$20,000", "+$19,000", "−$10,000"],
      ["Roth conversions", "No conversions", "Fill the 22% bracket with conversions until 77, with no IRMAA surcharge", "+$175,000", "+$201,000", "+$190,000"],
    ]);
    expect(parts).toMatchObject({ whole: "+$300,000", shares: true });
    // A part the choice leaves alone has no share.
    const one = partRows(combinedResult({ winnerKey: "claiming", combined: { ...r.combined!, parts: r.combined!.parts.slice(0, 1) } }), NAMES)!;
    expect(one.rows.map((x) => [x.changed, x.share])).toEqual([[true, "+$120,000"], [false, "—"], [false, "—"]]);
    // By success the shares are futures.
    const success = partRows(combinedResult({ objective: "success" }), NAMES)!;
    expect([success.whole, ...success.rows.map((x) => x.share)]).toEqual(["+100", "+60", "+5", "+35"]);
    expect(partRows(combinedResult({ winnerKey: "plan", verdict: "naive_best" }), NAMES)).toBeNull();
  });

  it("what it depends on: other returns, the charges, the heirs", () => {
    expect(conditionRows(r).map((x) => [x.label, x.gain, x.note])).toEqual([
      ["As your plan assumes", "+$300,000", undefined],
      ["Returns 1 point higher a year", "+$520,000", undefined],
      ["Returns 1 point lower a year", "+$9,000", "within chance"],
      ["Without IRMAA, the marketplace and state tax", "—", "This scenario counts no charge beside federal tax."],
    ]);
    expect(heirRateRows(r).filter((x) => x.rate === "0%" || x.own).map((x) => x.gain)).toEqual(["+$300,000", "+$344,000"]);
    expect(taxesView(r, NAMES)).toMatchObject({ winner: "The new choice", naive: "Your plan" });
    expect(conversionFacts(r)).toHaveLength(2);
  });

  it("choices by what they change; the name of a saved one", () => {
    expect(choiceRows(r, NAMES).map((x) => x.choice)).toEqual([
      "Claim: Alex at 70, Sam at 66; Pre-tax first, up to the top of the 10% bracket; Fill the 22% bracket with conversions until 77, with no IRMAA surcharge",
      "Claim: Alex at 70, Sam at 66; Fill the 22% bracket with conversions until 77, with no IRMAA surcharge",
      "Claim: Alex at 70, Sam at 66",
      "Your plan as it is",
    ]);
    expect(saveOptions(r, NAMES).map((o) => o.key)).toEqual(["all", "claiming", "two"]);
    expect(scenarioNameFor("Base plan", saveOptions(r, NAMES)[1]!.label, [])).toBe("Base plan: claim: Alex at 70, Sam at 66");
    const alone = r.candidates[1]!.label;
    expect(choiceIn(r, alone.type === "combined" ? { ...alone, ages: alone.ages.slice(0, 1) } : alone)).toBe("Claim at 70");
    expect(answerLine(study(r), NAMES)).toBe("Claiming at 70 (Alex) and 66 (Sam); paying pre-tax first, up to the top of the 10% bracket; and filling the 22% bracket with conversions until 77, with no IRMAA surcharge beats your plan as it is.");
  });

  it("nothing better: the plan stands, with the closest choice and why", () => {
    const none = combinedResult({ winnerKey: "plan", verdict: "naive_best", breakEvenHeirBp: undefined, combined: { ...r.combined!, parts: [], conditions: [] }, reasons: [
      { code: "no_pre_tax", data: {} },
      { code: "success_falls", data: { key: "all", won: 2, lost: 40, fresh: false } },
      { code: "naive_leads", data: { key: "claiming", won: 0, lost: 0, meanDiffCents: "-1234500" } },
      { code: "already_best", data: { key: "plan" } },
    ] });
    const v = verdictText(none, NAMES);
    expect(v.headline).toBe("No other combination beat your plan as it is.");
    expect(v.details).toEqual([
      "There is no pre-tax money to convert.",
      "Claiming at 70 (Alex) and 66 (Sam); paying pre-tax first, up to the top of the 10% bracket; and filling the 22% bracket with conversions until 77, with no IRMAA surcharge has the highest average, but more futures fail with it (2 futures better, 40 worse), so it is not recommended.",
      "The closest other choice, claiming at 70 (Alex) and 66 (Sam), came out $12,300 behind on average.",
    ]);
    expect(conditionRows(none)).toEqual([]);
    expect(answerLine(study(none), NAMES)).toBe("No other combination beat your plan as it is.");
  });
});
