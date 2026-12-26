import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realPlannerEnv } from "@meridian/retirement";
import { type SimOutput } from "@meridian/retirement/node";
import { createStudyResolver, inputHash, retirementPatch, SAFE_SPENDING_KEY, type RetirementProfileDocInput, type StudyQuestion, type StudyResult, type StudyVerdict } from "@meridian/shared";
import { TEST_DATABASE_URL } from "./test/helpers.js";
import { afterTax, type Answer, checkComparison, CLAIMING, closeGate, compare, dollars, expectPinned, figures, G1, G2, G3, G4, G5, G6, Gate, id, LONG, ROTH, simulate, Z } from "./test/plannerGate.js";

/**
 * The Phase 5 gate (docs/phase-5-plan.md §5; docs/design/phase-5/optimizers.md §13): "optimizer
 * results reproduce under a fixed seed and beat the naive strategy on the test scenarios, or the
 * result explains why not".
 *
 * The named households are typed in as an owner would: accounts and a profile, then studies asked
 * through the API and run by the worker's own queue runner on the real engine. What a study says is
 * then checked without the studies' code: the choice is saved as a scenario, and plain simulations
 * of the two frozen plans give the counts, the paired differences, the verdict and the numbers of
 * each reason again, with the statistics written out in this file.
 *
 * The households were fixed before any of them was run with charges, from the design's table and the
 * prototype behind it (§10.1). None is tuned until it wins: a household that stops beating the naive
 * plan must explain itself, which `checkReasons` verifies. docs/phase-5-gate.md holds the figures.
 *
 * `GATE=full` runs all of it, about a quarter of an hour on four processors; run it alone. Without
 * it only G2 and G4 run (about three minutes), so that every `pnpm test:db` still puts a study of
 * each comparison kind through the whole chain. `GATE_OUT=file` writes the figures as JSON.
 */

const WHOLE_GATE = process.env["GATE"] === "full";

afterAll(() => closeGate(process.env["GATE_OUT"]));

describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)("Phase 5 gate, G1 and G1m: a couple with a large IRA", () => {
  let gate: Gate;
  let roth: Answer;
  let verdict: StudyVerdict;
  beforeAll(async () => {
    gate = await Gate.open(G1);
  }, 120_000);
  afterAll(() => gate?.close());

  it("Roth conversions: the same twice, and better than none or explained", async () => {
    roth = await gate.askTwice("G1 roth", gate.planId, ROTH);
    verdict = await checkComparison(gate, "G1 roth", roth);
  }, LONG);

  it("a third seed gives the same verdict", async () => {
    const other = await gate.askSeed12345("G1 roth", ROTH);
    expect(other.result.verdict).toBe(verdict);
  }, LONG);

  it("no level amount of 31 beats the study's choice by more than noise or 2% of the gain", async () => {
    const { input: naive } = await gate.inputOf(gate.planId);
    const amounts = (o: SimOutput) => afterTax(o, roth.result.heirTaxBp);
    const at = { paths: 2_000 };
    const base = await simulate(naive, at);
    const chosen = await simulate((await gate.save(roth, roth.result.winnerKey!)).input, at);
    const rows: { annual: number; gain: number; output: SimOutput }[] = [];
    for (let annual = 0; annual <= 300_000; annual += 10_000) {
      const output = annual === 0 ? base : await simulate({ ...naive, settings: { ...naive.settings, conversions: { kind: "level", annualCents: dollars(annual), window: {} } } }, at);
      rows.push({ annual, gain: compare(base, output, amounts).mean, output });
    }
    const best = rows.reduce((a, b) => (b.gain > a.gain ? b : a));
    const gain = compare(base, chosen, amounts).mean;
    const behind = compare(chosen, best.output, amounts);
    figures["G1 level amounts"] = { rows: rows.map(({ annual, gain: g }) => [annual, Math.round(g) / 100]), best: best.annual, winnerGain: gain / 100, bestGain: best.gain / 100, bestLessWinner: behind.mean / 100, se: behind.se / 100 };
    expect(behind.mean <= Z * behind.se || gain >= 0.98 * best.gain, `best ${best.annual}: ${best.gain}, chosen ${gain}`).toBe(true);
  }, LONG);

  // Not in the design's table: the prototype lost with other orders on this household.
  it("withdrawal order, beside the table: the same twice, and better than taxable first or explained", async () => {
    await checkComparison(gate, "G1 order", await gate.askTwice("G1 order", gate.planId, { kind: "withdrawal_order", params: {} }));
  }, LONG);

  it("G1m, with a marketplace quote: explained, with the capped choices scored and other figures than G1's", async () => {
    const quote = { benchmarkMonthlyCents: dollars(1_000), enrolledMonthlyCents: dollars(1_000), quotedAtAge: 62 };
    const doc = { ...gate.doc, spending: { ...gate.doc.spending, healthcare: { marketplace: { p1: quote, p2: quote } } } };
    const answer = await gate.askTwice("G1m roth", await gate.scenario({ doc }), ROTH);
    await checkComparison(gate, "G1m roth", answer);
    const capped = answer.result.candidates.filter((c) => c.label.type === "conversions" && c.label.rule.kind === "fill" && c.label.rule.underAcaLimit);
    expect(capped.length).toBeGreaterThanOrEqual(2);
    for (const c of capped) expect(c.status, c.key).toBe("scored");
    expect(roth.result.candidates.some((c) => c.key.includes("aca"))).toBe(false);
    const naive = (r: StudyResult) => r.candidates.find((c) => c.key === r.naiveKey)!.score!;
    // A premium is paid in the three years before Medicare.
    expect(BigInt(naive(answer.result).chargesMean)).toBeGreaterThan(BigInt(naive(roth.result).chargesMean));
    expect(answer.result.digest).not.toBe(roth.result.digest);
  }, LONG);
});

describe.skipIf(!TEST_DATABASE_URL)("Phase 5 gate, G2: one person with a Roth account and an IRA", () => {
  let gate: Gate;
  beforeAll(async () => {
    gate = await Gate.open(G2);
  }, 120_000);
  afterAll(() => gate?.close());

  it("withdrawal order: the same twice, and better than taxable first or explained", async () => {
    await checkComparison(gate, "G2 order", await gate.askTwice("G2 order", gate.planId, { kind: "withdrawal_order", params: {} }));
  }, LONG);
});

describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)("Phase 5 gate, G3: a couple whose money is tight", () => {
  let gate: Gate;
  let claiming: Answer;
  let verdict: StudyVerdict;
  beforeAll(async () => {
    gate = await Gate.open(G3);
  }, 120_000);
  afterAll(() => gate?.close());

  it("claiming ages: the same twice, and better than 62 and 62 or explained", async () => {
    claiming = await gate.askTwice("G3 claiming", gate.planId, CLAIMING);
    verdict = await checkComparison(gate, "G3 claiming", claiming);
  }, LONG);

  it("a third seed gives the same verdict", async () => {
    const other = await gate.askSeed12345("G3 claiming", CLAIMING);
    expect(other.result.verdict).toBe(verdict);
  }, LONG);

  // Every household of the table beats its naive plan, so none of them shows the gate's other half. A
  // plan that already has the ages the study chose must be told so, with the numbers.
  it("claiming ages asked again of the plan that has the answer: nothing beats it, and the result says why", async () => {
    const saved = await gate.save(claiming, claiming.result.winnerKey!);
    const again = await gate.ask(saved.scenarioId, CLAIMING);
    figures["G3 claiming, asked again"] = { seconds: again.seconds, result: again.result };
    expectPinned("G3 claiming, asked again", again.result);
    expect(await checkComparison(gate, "G3 claiming, asked again", again)).toBe("naive_best");
    expect(again.result.winnerKey).toBe(claiming.result.winnerKey);
    expect(again.result.reasons.map((x) => x.code)).toContain("already_best");
  }, LONG);

  it("Roth conversions: nothing is recommended that fails more often", async () => {
    await checkComparison(gate, "G3 roth", await gate.askTwice("G3 roth", gate.planId, ROTH));
  }, LONG);

  it("safe spending: the amount meets the target, 100 dollars more does not, and saving it gives the same run", async () => {
    const question: StudyQuestion = { kind: "safe_spending", params: { targetBp: 9000 } };
    const answer = await gate.askTwice("G3 safe spending", gate.planId, question);
    const found = answer.result.answer!;
    if (found.kind !== "safe_spending") throw new Error("wrong answer");
    expect(found).toMatchObject({ outcome: "found", needPaths: 9_000 });

    const { input } = await gate.inputOf(gate.planId);
    const at = (cents: bigint) => simulate({ ...input, spending: { ...input.spending, baseAnnualCents: String(cents), essentialAnnualCents: String((BigInt(input.spending.essentialAnnualCents) * cents) / BigInt(input.spending.baseAnnualCents)) } });
    const amount = BigInt(found.annualCents!);
    const [meets, more] = [await at(amount), await at(amount + 10_000n)];
    expect(meets.successPaths).toBeGreaterThanOrEqual(9_000);
    expect(more.successPaths).toBeLessThan(9_000);

    const run = await gate.run((await gate.save(answer, SAFE_SPENDING_KEY)).scenarioId);
    expect(run.successPaths).toBe(meets.successPaths);
    expect(run.summary!.endingAfterTaxReal).toEqual(meets.summary.endingAfterTaxReal);

    const other = await gate.askSeed12345("G3 safe spending", question);
    figures["G3 safe spending, recomputed"] = { at: meets.successPaths, more: more.successPaths };
    const again = other.result.answer!;
    if (again.kind !== "safe_spending") throw new Error("wrong answer");
    const inBand = BigInt(again.annualCents!) >= BigInt(found.band!.lowCents) && BigInt(again.annualCents!) <= BigInt(found.band!.highCents);
    expect(inBand, `${again.annualCents} in ${JSON.stringify(found.band)}`).toBe(true);
  }, LONG);

  it("earliest retirement, with both still at work: the age meets the target, the two before it do not, and each age is a hand-edited profile", async () => {
    // Everybody in G3 has retired, so the question needs its working twin: the same money and
    // benefits, two salaries and 16,000 dollars saved a year, retiring together in January 2030.
    const people = { p1: { ...gate.doc.people.p1, retirementAge: 65 }, p2: { ...gate.doc.people.p2!, retirementAge: 63 } };
    const saves = (n: number) => ({ employee: { mode: "annual" as const, annualCents: dollars(n) }, employer: { mode: "none" as const } });
    const doc: RetirementProfileDocInput = {
      ...gate.doc,
      people,
      incomes: { pay1: { kind: "salary", personId: "p1", annualGrossCents: dollars(90_000) }, pay2: { kind: "salary", personId: "p2", annualGrossCents: dollars(50_000) } },
      contributions: { [id(31)]: saves(8_000), [id(33)]: saves(8_000) },
    };
    const working = await gate.scenario({ doc });
    const answer = await gate.askTwice("G3w earliest retirement", working, { kind: "earliest_retirement", params: { who: "together", targetBp: 9000 } });
    const found = answer.result.answer!;
    if (found.kind !== "earliest_retirement") throw new Error("wrong answer");
    const resolve = createStudyResolver(answer.input.source, realPlannerEnv());
    const scored = found.options.filter((o) => o.status === "scored");
    const counts = new Map<string, number>();
    for (const option of scored) {
      const [p1, p2] = option.ages;
      const typed = option.now
        ? { p1: { ...people.p1, retirementMonth: "2027-01" }, p2: { ...people.p2, retirementMonth: "2027-01" } }
        : { p1: { ...people.p1, retirementAge: p1!.age }, p2: { ...people.p2, retirementAge: p2!.age } };
      const { input, hash } = await gate.inputOf(await gate.scenario({ doc: { ...doc, people: typed } }));
      const asStudied = resolve(retirementPatch(option, answer.input.source.doc.people, answer.input.base.plan.startMonth)).input!;
      expect(await inputHash(asStudied), option.key).toBe(hash);
      const { successPaths } = await simulate(input);
      expect(successPaths, option.key).toBe(option.successPaths);
      counts.set(option.key, successPaths);
    }
    figures["G3w ages, recomputed"] = Object.fromEntries(counts);
    if (found.outcome === "none") {
      // Nobody reaches the target by the last age: every age tried misses it.
      for (const [key, n] of counts) expect(n, key).toBeLessThan(9_000);
      return;
    }
    const index = scored.findIndex((o) => o.key === found.answerKey);
    expect(counts.get(found.answerKey!)).toBeGreaterThanOrEqual(9_000);
    const before = scored.slice(Math.max(0, index - 2), index);
    if (found.outcome === "age") expect(before.length).toBeGreaterThan(0);
    for (const o of before) expect(counts.get(o.key), o.key).toBeLessThan(9_000);
    const run = await gate.run((await gate.save(answer, found.answerKey!)).scenarioId);
    expect(run.successPaths).toBe(counts.get(found.answerKey!));
  }, LONG);
});

// Not in the design's table: found by the review of the improvements.
describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)("Phase 5 gate, G5: a couple at work whose best rules all lose the same few futures", () => {
  let gate: Gate;
  beforeAll(async () => {
    gate = await Gate.open(G5);
  }, 120_000);
  afterAll(() => gate?.close());

  it("Roth conversions: the same twice; what gains most is refused, and a smaller part of it is found", async () => {
    const answer = await gate.askTwice("G5 roth", gate.planId, ROTH);
    expect(await checkComparison(gate, "G5 roth", answer)).toBe("beats_naive");
    expect(answer.result.reasons.map((x) => x.code)).toContain("success_falls");
    expect(answer.result.candidates.find((c) => c.key === "fill:b1:to90")).toMatchObject({ eligible: false, stage: "final" });
  }, LONG);
});

// Not in the design's table: found by the final check of the improvements.
describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)("Phase 5 gate, G6: one person at work whose best rule passes the search and fails its check", () => {
  let gate: Gate;
  beforeAll(async () => {
    gate = await Gate.open(G6);
  }, 120_000);
  afterAll(() => gate?.close());

  it("Roth conversions: the same twice; the first choice does not hold, and the next one, on futures of its own, does", async () => {
    const answer = await gate.askTwice("G6 roth", gate.planId, ROTH);
    expect(await checkComparison(gate, "G6 roth", answer)).toBe("beats_naive");
    // The whole 12% bracket to 80, as the final check found it.
    expect(answer.result.confirm!.failed).toMatchObject([{ key: "fill:b1:to80", pair: { won: 0, lost: 10 } }]);
    expect(answer.result.candidates.find((c) => c.key === "fill:b1:to80")).toMatchObject({ eligible: true, vsNaive: { won: 2, lost: 4 } });
    expect(answer.result.reasons[0]).toMatchObject({ code: "check_failed", data: { key: "fill:b1:to80", moreFail: true } });
  }, LONG);
});

describe.skipIf(!TEST_DATABASE_URL)("Phase 5 gate, G4: a modest plan whose heirs pay 12%", () => {
  let gate: Gate;
  beforeAll(async () => {
    gate = await Gate.open(G4, { wealth: { heirTaxBp: 1200 } });
  }, 120_000);
  afterAll(() => gate?.close());

  // The design expected fills to lose here, as the 12% fill of the prototype did. It does lose, and so
  // does everything above it; half the 10% bracket, which the prototype did not try, wins.
  it("Roth conversions: the same twice, and better than none or explained; filling the 12% bracket or more is ruled out", async () => {
    const answer = await gate.askTwice("G4 roth", gate.planId, ROTH);
    await checkComparison(gate, "G4 roth", answer);
    for (const key of ["fill:b1", "fill:b2", "fill:b3"]) expect(answer.result.candidates.find((c) => c.key === key), key).toMatchObject({ eligible: false, vsNaive: { successDistinct: true } });
  }, LONG);
});
