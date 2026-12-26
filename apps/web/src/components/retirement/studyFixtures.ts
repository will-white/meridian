import { StudyDetail, StudyQuestion, StudyResult, type PairedDifference, type StudyCandidate, type StudyScore } from "@meridian/shared";
import { COMPARE_IDS } from "./compareFixtures.js";

/** Studies for the tests of the Decisions pages. Amounts are made up, in cents. */

export const STUDY_ID = "e0000000-0000-4000-8000-000000000001";

export const score = (o: Partial<StudyScore> = {}): StudyScore => ({
  paths: 10000,
  successPaths: 9000,
  afterTaxReal: { p10: "10000000", p50: "200000000", mean: "220000000" },
  freeMean: "100000000",
  deferredMean: "150000000",
  lifetimeIncomeMean: "500000000",
  federalTaxMean: "40000000",
  chargesMean: "9000000",
  irmaaMean: "2000000",
  stateTaxMean: "5500000",
  socialSecurityMean: "90000000",
  ...o,
});

export const pair = (meanDiff: string, o: Partial<PairedDifference> = {}): PairedDifference => ({ won: 20, lost: 5, meanDiff, seCents: "1000000", medianDiff: meanDiff, betterBp: 9900, successDistinct: true, moneyDistinct: true, ...o });

const candidate = (key: string, label: StudyCandidate["label"], o: Partial<StudyCandidate> = {}): StudyCandidate => ({ key, label, status: "scored", stage: "final", score: score(), eligible: true, tied: false, ...o });
const fill = (bracket: number): StudyCandidate["label"] => ({ type: "conversions", rule: { kind: "fill", bracket, underAcaLimit: false, shareBp: 10000, window: {} } });

/**
 * Filling the second bracket wins: on fresh paths 1,012,345 dollars more after tax. The winner leaves
 * 600,000 more free money and 400,000 less deferred, so it gains 600,000 − 400,000 × (1 − h):
 * 200,000 at 0%, 248,000 at 12%, 288,000 at 22% and 328,000 at 32%.
 */
export function rothResult(o: Partial<StudyResult> = {}): StudyResult {
  const converting = { convertedMean: "80000000", convertingYears: 100000, taxFromPreTaxYears: 30000 };
  const winner = score({ successPaths: 9015, freeMean: "160000000", deferredMean: "110000000", federalTaxMean: "36000000", chargesMean: "9500000", irmaaMean: "2600000", stateTaxMean: "5100000", ...converting });
  return StudyResult.parse({
    schemaVersion: 1,
    kind: "roth_conversion",
    objective: "after_tax_wealth",
    heirTaxBp: 2200,
    chargesModelled: { irmaa: true, aca: true, stateTax: true },
    digest: "0123abcd",
    candidates: [
      candidate("none", { type: "no_conversions" }),
      candidate("fill:b0", fill(0), { score: score({ paths: 2000, successPaths: 1800 }), stage: "screen", vsNaive: pair("30000000", { won: 4, lost: 2, successDistinct: false }) }),
      candidate("fill:b1", fill(1), { score: winner, vsNaive: pair("104000000"), tied: true }),
      candidate("fill:b3", fill(3), { vsNaive: pair("110000000", { won: 5, lost: 60 }), eligible: false }),
      { key: "level:9", label: { type: "conversions", rule: { kind: "level", annualCents: "4000000", window: {} } }, status: "invalid", issue: { code: "x", severity: "error", path: "settings", message: "The amount is too large." }, eligible: false, tied: false },
    ],
    winnerKey: "fill:b1",
    naiveKey: "none",
    currentKey: "none",
    confirm: { seed: 2147483649, paths: 10000, winner, naive: score(), pair: pair("101234500"), others: [] },
    verdict: "beats_naive",
    reasons: [],
    breakEvenHeirBp: -5000,
    notes: [],
    ...o,
  });
}

/** Filling the lowest bracket led the search and failed its check, 0 futures won and 10 lost; the second, checked on futures of its own, holds. */
export function rothReserveResult(): StudyResult {
  const base = rothResult();
  const lost = pair("61054700", { won: 0, lost: 10, medianDiff: "60000000" });
  return rothResult({
    confirm: { ...base.confirm!, seed: 2415919105, failed: [{ key: "fill:b0", seed: 2147483649, pair: lost }] },
    reasons: [{ code: "check_failed", data: { key: "fill:b0", seed: 2147483649, moreFail: true, won: 0, lost: 10, meanDiffCents: "61054700", seCents: "1000000" } }],
  });
}

/** Two people, ages 62, 66 and 70 each. Success: 66/70 is best and 70/70 its equal; income: 62/62. The plan claims at 66 and 66. */
export function claimingResult(o: Partial<StudyResult> = {}): StudyResult {
  const ages = [62, 66, 70];
  const candidates = ages.flatMap((a) =>
    ages.map((b) => {
      const key = `claim:p1-${a}-0:p2-${b}-0`;
      const label: StudyCandidate["label"] = { type: "claiming", ages: [{ personId: "p1", years: a, months: 0 }, { personId: "p2", years: b, months: 0 }] };
      const own = a === 66 && b === 66;
      const net = own ? 0 : a === 66 && b === 70 ? 100 : a === 70 && b === 70 ? 90 : -10 * (132 - Math.min(a + b, 131));
      const c = candidate(key, label, { score: score({ lifetimeIncomeMean: String(500000000 + (140 - a - b) * 1000000) }), tied: net >= 90 });
      return own ? c : { ...c, vsNaive: pair("100000", { won: Math.max(net, 0) + 3, lost: Math.max(-net, 0) + 3 }) };
    }),
  );
  const plan = "claim:p1-66-0:p2-66-0";
  return StudyResult.parse({
    schemaVersion: 1, kind: "claiming", objective: "success", heirTaxBp: 2200, chargesModelled: { irmaa: true, aca: true, stateTax: true }, digest: "0123abcd", candidates, winnerKey: "claim:p1-66-0:p2-70-0", naiveKey: plan, currentKey: plan,
    confirm: { seed: 2147483649, paths: 10000, winner: score({ successPaths: 9080 }), naive: score(), pair: pair("500000", { won: 90, lost: 10 }), others: [] },
    verdict: "beats_naive", reasons: [], notes: ["fixed_life_expectancy"], ...o,
  });
}

/**
 * Claiming later, another order and conversions together leave 300,000 dollars more on fresh paths:
 * their shares are 120,000, −10,000 and 190,000. The plan claims at 66 and 66, pays taxable first and
 * converts nothing. The winner leaves 500,000 more free and 200,000 less deferred: 300,000 at a heirs'
 * rate of 0, and 500,000 − 0.78 × 200,000 = 344,000 at 22%.
 */
export function combinedResult(o: Partial<StudyResult> = {}): StudyResult {
  type Label = Extract<StudyCandidate["label"], { type: "combined" }>;
  const ages = (a: number, b: number): Label["ages"] => [{ personId: "p1", years: a, months: 0 }, { personId: "p2", years: b, months: 0 }];
  const plan: Label = { type: "combined", ages: ages(66, 66), order: { kind: "default", cashReserveCents: "0" }, conversions: { type: "no_conversions" } };
  const rule = { type: "conversions" as const, rule: { kind: "fill" as const, bracket: 2, irmaaTier: 0, underAcaLimit: false, shareBp: 10000, window: { lastAge: 77 } } };
  const all: Label = { type: "combined", ages: ages(70, 66), order: { kind: "bracket_fill", bracket: 0, cashReserveCents: "0" }, conversions: rule };
  const winner = score({ successPaths: 9100, freeMean: "150000000", deferredMean: "130000000", federalTaxMean: "35000000", convertedMean: "70000000", convertingYears: 100000, taxFromPreTaxYears: 10000 });
  return StudyResult.parse({
    schemaVersion: 1, kind: "combined", objective: "after_tax_wealth", heirTaxBp: 2200, chargesModelled: { irmaa: true, aca: true, stateTax: true }, digest: "0123abcd",
    candidates: [
      candidate("plan", plan),
      candidate("claiming", { ...plan, ages: ages(70, 66) }, { vsNaive: pair("10000000") }),
      candidate("two", { ...all, order: plan.order }, { vsNaive: pair("28100000") }),
      candidate("all", all, { score: winner, vsNaive: pair("31000000"), tied: true }),
    ],
    winnerKey: "all", naiveKey: "plan", currentKey: "plan",
    confirm: { seed: 2147483649, paths: 10000, winner, naive: score(), pair: pair("30000000", { won: 110, lost: 10 }), others: [{ key: "claiming", score: score(), pair: pair("9900000") }] },
    combined: {
      combinations: 13122, tried: 344,
      parts: [
        { part: "claiming", alone: pair("9900000"), added: pair("14500000"), futures: 60, amount: "12000000" },
        { part: "order", alone: pair("-2000000"), added: pair("1900000"), futures: 5, amount: "-1000000" },
        { part: "conversions", alone: pair("17500000"), added: pair("20100000"), futures: 35, amount: "19000000" },
      ],
      conditions: [
        { condition: "returns_up", status: "scored", pair: pair("52000000") },
        { condition: "returns_down", status: "scored", pair: pair("900000", { moneyDistinct: false }) },
        { condition: "charges_off", status: "not_applicable", reason: "no_charges" },
      ],
    },
    verdict: "beats_naive", reasons: [], breakEvenHeirBp: -15000, notes: [], ...o,
  });
}

const solver = (kind: "safe_spending" | "earliest_retirement" | "sensitivity", answer: unknown, notes: string[] = []): StudyResult =>
  StudyResult.parse({ schemaVersion: 1, kind, heirTaxBp: 2200, chargesModelled: { irmaa: true, aca: true, stateTax: true }, digest: "0123abcd", candidates: [], answer, reasons: [], notes });

/** The design's example: 84,300 dollars a year, 89.8% on fresh paths. */
export const spendingResult = (o: object = {}): StudyResult =>
  solver("safe_spending", {
    kind: "safe_spending", outcome: "found", targetBp: 9000, needPaths: 9000, planAnnualCents: "9600000", annualCents: "8430000", essentialAnnualCents: "5000000", band: { lowCents: "8370000", highCents: "8490000" },
    probes: [
      { annualCents: "7680000", paths: 2000, successPaths: 1900 },
      { annualCents: "8370000", paths: 10000, successPaths: 9060 },
      { annualCents: "8430000", paths: 10000, successPaths: 9001 },
      { annualCents: "8440000", paths: 10000, successPaths: 8998 },
      { annualCents: "9600000", paths: 2000, successPaths: 1600 },
    ],
    nonMonotone: false,
    confirm: { seed: 2147483649, answer: { paths: 10000, successPaths: 8980, ci95Bp: [8919, 9038] }, plan: { paths: 10000, successPaths: 7990, ci95Bp: [7910, 8067] } },
    ...o,
  });

export const retirementResult = (o: object = {}): StudyResult => {
  const option = (p1: number, p2: number, successPaths: number, x: object = {}) => ({ key: `p1-${p1}:p2-${p2}`, now: false, ages: [{ personId: "p1", age: p1 }, { personId: "p2", age: p2 }], status: "scored", paths: 10000, successPaths, ci95Bp: [Math.round(successPaths - 60), Math.round(successPaths + 60)], tooClose: false, ...x });
  return solver(
    "earliest_retirement",
    { kind: "earliest_retirement", outcome: "age", who: "together", targetBp: 9000, needPaths: 9000, answerKey: "p1-62:p2-60", options: [option(60, 58, 8300), option(61, 59, 8950, { tooClose: true }), option(62, 60, 9100), option(63, 61, 9400)], nonMonotone: false, confirm: { seed: 2147483649, options: [{ key: "p1-62:p2-60", paths: 10000, successPaths: 9080, ci95Bp: [9022, 9135] }] }, ...o },
    ["claiming_ages_unchanged"],
  );
};

export const sensitivityResult = (): StudyResult => {
  const row = (change: string, successPaths: number, won: number, lost: number, successDistinct = true) => ({ change, status: "scored", paths: 10000, successPaths, endingReal: { p10: "0", p50: "150000000" }, vsPlan: { won, lost, successDistinct } });
  return solver("sensitivity", {
    kind: "sensitivity",
    rows: [
      { change: "plan", status: "scored", paths: 10000, successPaths: 9000, endingReal: { p10: "1000000", p50: "180000000" } },
      row("returns_up", 9600, 600, 0), row("returns_down", 7800, 0, 1200), row("spending_up", 8200, 0, 800), row("spending_down", 9500, 500, 0),
      { change: "retire_earlier", status: "not_applicable", reason: "already_retired" },
      { change: "retire_later", status: "not_applicable", reason: "already_retired" },
    ],
  });
};

export const questionOf = (r: StudyResult): StudyQuestion =>
  StudyQuestion.parse({ kind: r.kind, params: r.kind === "roth_conversion" || r.kind === "claiming" || r.kind === "combined" ? { objective: r.objective } : {} });

/** A finished study, or one in another state when `o` says so. */
export function study(result: StudyResult, o: Partial<StudyDetail> = {}): StudyDetail {
  return StudyDetail.parse({
    id: STUDY_ID, scenarioId: COMPARE_IDS.base, scenarioName: "Base plan", question: questionOf(result), status: "done", cancelRequested: false, stalled: false, stage: null, pathsTotal: 140000, pathsDone: 140000, progressBp: 10000, seed: 1,
    baselineAsOf: "2026-10-13", dataVersion: "2026.12.0", engineVersion: "2.0.0", studyHash: "0".repeat(64), verdict: result.verdict ?? null, winner: result.candidates.find((c) => c.key === result.winnerKey)?.label ?? null, answer: result.answer ?? null,
    errorCode: null, errorMessage: null, createdAt: "2026-10-14T12:00:00.000Z", startedAt: "2026-10-14T12:00:01.000Z", finishedAt: "2026-10-14T12:00:41.000Z", durationMs: 40000, current: true, result, ...o,
  });
}

export const activeStudy = (r: StudyResult, o: Partial<StudyDetail> = {}): StudyDetail =>
  study(r, { status: "running", stage: "screen", pathsDone: 28000, progressBp: 2000, verdict: null, winner: null, answer: null, result: null, finishedAt: null, durationMs: null, ...o });
