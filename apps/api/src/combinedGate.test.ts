import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realPlannerEnv } from "@meridian/retirement";
import type { SimOutput } from "@meridian/retirement/node";
import { candidateChange, chargesOff, createStudyResolver, type CandidateLabel, type CombinedPart, type RunSettingsInput, type SimInput, type StudyQuestion } from "@meridian/shared";
import { TEST_DATABASE_URL } from "./test/helpers.js";
import { afterTax, type Answer, checkComparison, CLAIMING, closeGate, compare, dollars, expectPair, failsMore, figures, G1, G2, G3, G4, G5, G6, G7, G7_SETTINGS, Gate, type Household, LONG, ROTH, simulate, Z } from "./test/plannerGate.js";

/**
 * The gate of the combined study (docs/improvements.md, "Combined retirement study") on the
 * households of the Phase 5 gate, by the same rules: the question asked through the API and run by
 * the worker, the choice saved as a scenario, and every figure worked out again from plain
 * simulations of the frozen plans.
 *
 * 1. The same document on three threads and inline.
 * 2. The saved choice's own run gives the study's figures; the fresh paths, simulated again, give the
 *    verdict; nothing that fails distinguishably more often is recommended; no gain without reasons.
 * 3. On futures neither the search nor the check has seen, the choice leaves at least as much after
 *    tax as the choice of each single study, or falls short by no more than chance explains.
 * 4. The parts and the conditions are the paired differences of plans changed by hand, and the parts'
 *    shares add up to the whole.
 *
 * `GATE=full` runs every household, and is to be run alone; without it G4 alone runs, on threads only.
 */

const WHOLE_GATE = process.env["GATE"] === "full";
const COMBINED: StudyQuestion = { kind: "combined", params: { objective: "after_tax_wealth" } };
const ORDER: StudyQuestion = { kind: "withdrawal_order", params: {} };
/** Of neither the studies' seeds (1 and 12345) nor their fresh ones. */
const THIRD_SEED = 777;

type Combined = Extract<CandidateLabel, { type: "combined" }>;

afterAll(() => closeGate(process.env["GATE_OUT"]));

/** Item 4, on the fresh paths. */
async function checkFindings(name: string, { result, input }: Answer): Promise<void> {
  const findings = result.combined!;
  const label = (key: string | undefined) => result.candidates.find((c) => c.key === key)!.label as Combined;
  const [plan, choice] = [label(result.naiveKey), label(result.winnerKey)];
  if (result.winnerKey === result.naiveKey) {
    expect(findings).toMatchObject({ parts: [], conditions: [] });
    return;
  }
  const seed = result.confirm!.seed;
  const resolve = createStudyResolver(input.source, realPlannerEnv());
  const planOf = (l: Combined): SimInput => {
    const { patch, settings } = candidateChange(l, input.source.settings);
    return resolve(patch, settings).input!;
  };
  const amounts = (o: SimOutput) => afterTax(o, result.heirTaxBp);
  const [naive, whole] = [await simulate(planOf(plan), { seed }), await simulate(planOf(choice), { seed })];
  const changed = (part: CombinedPart, to: Combined, from: Combined): Combined =>
    part === "claiming" ? { ...to, ages: from.ages } : part === "order" ? { ...to, order: from.order } : { ...to, conversions: from.conversions };
  for (const p of findings.parts) {
    expectPair(p.alone, compare(naive, await simulate(planOf(changed(p.part, plan, choice)), { seed }), amounts), `${name}, ${p.part} alone`);
    expectPair(p.added, compare(await simulate(planOf(changed(p.part, choice, plan)), { seed }), whole, amounts), `${name}, ${p.part} added`);
  }
  const { won, lost, meanDiff } = result.confirm!.pair;
  expect(findings.parts.reduce((s, p) => s + BigInt(p.amount), 0n)).toBe(BigInt(meanDiff));
  expect(findings.parts.reduce((s, p) => s + p.futures, 0)).toBe(won - lost);

  const shift = (bp: number) => (i: SimInput): SimInput => ({ ...i, settings: { ...i.settings, returnShift: { stocksBp: bp, bondsBp: bp, billsBp: bp } } });
  const under = { returns_up: shift(100), returns_down: shift(-100), charges_off: (i: SimInput): SimInput => ({ ...i, settings: { ...i.settings, charges: chargesOff() } }) };
  expect(findings.conditions.map((c) => c.condition)).toEqual(Object.keys(under));
  for (const c of findings.conditions) {
    const change = under[c.condition];
    expectPair(c.pair!, compare(await simulate(change(planOf(plan)), { seed }), await simulate(change(planOf(choice)), { seed }), amounts), `${name}, ${c.condition}`);
  }
}

/** Item 3. */
async function againstSingleStudies(gate: Gate, name: string, combined: Answer): Promise<void> {
  const at = { seed: THIRD_SEED };
  const amounts = (o: SimOutput) => afterTax(o, combined.result.heirTaxBp);
  const plan = await simulate(combined.input.base, at);
  const chosen = await simulate((await gate.save(combined, combined.result.winnerKey!)).input, at);
  const own = compare(plan, chosen, amounts);
  expect(failsMore(own), `${name}: more futures fail on the third seed`).toBe(false);
  const rows: Record<string, unknown> = {};
  for (const [study, question] of Object.entries({ order: ORDER, roth: ROTH, claiming: CLAIMING })) {
    const single = await gate.ask(combined.scenarioId, question);
    const output = await simulate((await gate.save(single, single.result.winnerKey!)).input, at);
    const ahead = compare(output, chosen, amounts);
    rows[study] = { choice: single.result.winnerKey, gain: compare(plan, output, amounts).mean / 100, combinedAheadBy: ahead.mean / 100, se: ahead.se / 100 };
    expect(ahead.mean, `${name}: ${single.result.winnerKey} alone leaves more`).toBeGreaterThanOrEqual(-Z * ahead.se);
  }
  figures[`${name}, against single studies`] = { choice: combined.result.winnerKey, gain: own.mean / 100, won: own.won, lost: own.lost, ...rows };
}

/** Asked again of the plan that has the answer, the study finds next to nothing more. */
async function askedAgain(gate: Gate, name: string, first: Answer): Promise<void> {
  const saved = await gate.save(first, first.result.winnerKey!);
  const again = await gate.ask(saved.scenarioId, COMBINED);
  figures[`${name}, asked again`] = { seconds: again.seconds, result: again.result };
  const gain = again.result.winnerKey === again.result.naiveKey ? 0 : Number(again.result.confirm!.pair.meanDiff);
  expect(gain, `${name}: ${again.result.winnerKey}`).toBeLessThanOrEqual(0.02 * Number(first.result.confirm!.pair.meanDiff));
}

const MARKETPLACE = { benchmarkMonthlyCents: dollars(1_000), enrolledMonthlyCents: dollars(1_000), quotedAtAge: 62 };
const HOUSEHOLDS: { name: string; household: Household; settings?: Partial<RunSettingsInput>; quoted?: true }[] = [
  { name: "G1", household: G1 },
  { name: "G1m", household: G1, quoted: true },
  { name: "G2", household: G2 },
  { name: "G3", household: G3 },
  { name: "G5", household: G5 },
  { name: "G6", household: G6 },
  { name: "G7", household: G7, settings: G7_SETTINGS },
];

for (const { name, household, settings, quoted } of HOUSEHOLDS) {
  describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)(`the combined study, ${name}`, () => {
    let gate: Gate;
    let answer: Answer;
    beforeAll(async () => {
      gate = await Gate.open(household, settings);
    }, 120_000);
    afterAll(() => gate?.close());

    it("the same twice, and better than the plan as it is or explained", async () => {
      const doc = { ...gate.doc, spending: { ...gate.doc.spending, healthcare: { marketplace: { p1: MARKETPLACE, p2: MARKETPLACE } } } };
      answer = await gate.askTwice(`${name} combined`, quoted ? await gate.scenario({ doc }) : gate.planId, COMBINED);
      await checkComparison(gate, `${name} combined`, answer);
      await checkFindings(name, answer);
      if (name === "G7") {
        // None of the first eight others stands on the full count; the one that is recommended does, and held on futures of its own.
        expect(answer.result.verdict).toBe("beats_naive");
        expect(answer.result.confirm!.failed).toMatchObject([{ key: "claim:p1-69-0:p2-68-0|order:default|fill:b2:s4000:to88", pair: { won: 2, lost: 11 } }]);
      }
    }, LONG);

    it("on other futures no single study's choice is ahead of it by more than chance", async () => {
      await againstSingleStudies(gate, name, answer);
    }, LONG);

    if (name === "G2")
      it("a third seed gives the same verdict; asked again of the saved plan there is next to nothing left", async () => {
        const other = await gate.askSeed12345("G2 combined", COMBINED);
        expect(other.result.verdict).toBe(answer.result.verdict);
        await askedAgain(gate, name, answer);
      }, LONG);
  });
}

describe.skipIf(!TEST_DATABASE_URL)("the combined study, G4: a modest plan whose heirs pay 12%", () => {
  let gate: Gate;
  let answer: Answer;
  beforeAll(async () => {
    gate = await Gate.open(G4, { wealth: { heirTaxBp: 1200 } });
  }, 120_000);
  afterAll(() => gate?.close());

  it("better than the plan as it is or explained, with its parts and conditions", async () => {
    answer = WHOLE_GATE ? await gate.askTwice("G4 combined", gate.planId, COMBINED) : await gate.askPinned("G4 combined", gate.planId, COMBINED);
    await checkComparison(gate, "G4 combined", answer);
    await checkFindings("G4", answer);
  }, LONG);

  it.skipIf(!WHOLE_GATE)("on other futures no single study's choice is ahead of it by more than chance", async () => {
    await againstSingleStudies(gate, "G4", answer);
  }, LONG);
});
