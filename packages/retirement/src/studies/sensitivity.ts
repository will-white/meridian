import {
  addMonths,
  maxMonth,
  pairedCounts,
  successDistinct,
  truncDiv,
  type NotApplicableReason,
  type ReturnShift,
  type SensitivityAnswer,
  type SensitivityChange,
  type SimInput,
} from "@meridian/shared";
import { EngineInputError } from "../errors.js";
import { resolvedPlan } from "./driver.js";
import { stillWorking } from "./household.js";
import { lowAndMedian, type StudyRun, type Track } from "./track.js";

/** Seven fixed runs on common random numbers (optimizers.md §5.6): what one change does to the plan. */

export const SHIFT_BP = 100;
const MAX_SHIFT_BP = 1000;

type Row = SensitivityAnswer["rows"][number];
type Changed = { input: SimInput } | { reason: NotApplicableReason } | { invalid: string };

export function shifted(input: SimInput, bp: number): Changed {
  const own = input.settings.returnShift ?? { stocksBp: 0, bondsBp: 0, billsBp: 0 };
  const returnShift: ReturnShift = { stocksBp: own.stocksBp + bp, bondsBp: own.bondsBp + bp, billsBp: own.billsBp + bp };
  if (Object.values(returnShift).some((v) => Math.abs(v) > MAX_SHIFT_BP)) return { reason: "return_shift_limit" };
  return { input: { ...input, settings: { ...input.settings, returnShift } } };
}

function scaledSpending(input: SimInput, tenths: bigint): Changed {
  const { baseAnnualCents, essentialAnnualCents } = input.spending;
  if (baseAnnualCents === "0") return { reason: "no_base_spending" };
  const scale = (cents: string) => truncDiv(BigInt(cents) * tenths, 10n).toString();
  return { input: { ...input, spending: { ...input.spending, baseAnnualCents: scale(baseAnnualCents), essentialAnnualCents: scale(essentialAnnualCents) } } };
}

/** Everyone still working retires that many months later, not before the plan starts. */
function movedRetirement(run: StudyRun, months: number): Changed {
  const input = run.frozen.base;
  const movers = stillWorking(input);
  if (movers.length === 0) return { reason: "already_retired" };
  const people = Object.fromEntries(movers.map((p) => [p.id, { retirementMonth: maxMonth(input.plan.startMonth, addMonths(p.retirementMonth, months)) }]));
  const plan = resolvedPlan(run.deps.resolve({ people }));
  return "issue" in plan ? { invalid: plan.issue.message } : plan;
}

export async function measureSensitivity(run: StudyRun): Promise<SensitivityAnswer> {
  const { base } = run.frozen;
  const changes: readonly [SensitivityChange, () => Changed][] = [
    ["plan", () => ({ input: base })],
    ["returns_up", () => shifted(base, SHIFT_BP)],
    ["returns_down", () => shifted(base, -SHIFT_BP)],
    ["spending_up", () => scaledSpending(base, 11n)],
    ["spending_down", () => scaledSpending(base, 9n)],
    ["retire_earlier", () => movedRetirement(run, -12)],
    ["retire_later", () => movedRetirement(run, 12)],
  ];
  run.begin("fixed", changes.length * run.full);
  const rows: Row[] = [];
  let plan: Track | undefined;
  for (const [change, make] of changes) {
    const changed = make();
    if (!("input" in changed)) {
      rows.push("reason" in changed ? { change, status: "not_applicable", reason: changed.reason } : { change, status: "invalid", reason: changed.invalid });
      continue;
    }
    const track = run.track(changed.input);
    try {
      await run.extend(track, run.full);
    } catch (error) {
      if (change === "plan" || !(error instanceof EngineInputError)) throw error;
      rows.push({ change, status: "invalid", reason: error.message });
      continue;
    }
    const row: Row = { change, status: "scored", paths: track.paths, successPaths: track.successCount(), endingReal: lowAndMedian(track.ending()) };
    if (plan === undefined) {
      plan = track;
      rows.push(row);
      continue;
    }
    const counts = pairedCounts(plan.success, track.success);
    rows.push({ ...row, vsPlan: { ...counts, successDistinct: successDistinct(counts) } });
  }
  return { kind: "sensitivity", rows };
}
