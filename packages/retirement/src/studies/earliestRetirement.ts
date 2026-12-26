import {
  monthDiff,
  retirementPatch,
  type EarliestRetirementAnswer,
  type EarliestRetirementStudyParams,
  type PersonId,
  type PlanIssue,
  type RetirementAgeOption,
  type SimInput,
} from "@meridian/shared";
import type { z } from "zod";
import { wilson95 } from "../aggregate.js";
import { EngineInputError } from "../errors.js";
import { resolvedPlan } from "./driver.js";
import { stillWorking } from "./household.js";
import { outOfOrder } from "./safeSpending.js";
import type { StudyRun, Track } from "./track.js";

/**
 * The youngest whole retirement age that enough futures fund (optimizers.md §5.5): a bisection,
 * then a look at the two ages before the one found. The answer therefore meets the target while
 * the two ages before it do not; success is not proved to rise with every age.
 */

const LAST_AGE = 75;
const YEARS_PAST_THE_PLAN = 5;
const OLDEST = 90;

type SimPerson = SimInput["household"]["people"][number];

const birth = (p: SimPerson): string => `${String(p.birthYear).padStart(4, "0")}-${String(p.birthMonth).padStart(2, "0")}`;
/** Whole years of age in a month. */
const ageIn = (p: SimPerson, month: string): number => Math.floor(monthDiff(birth(p), month) / 12);

type Option = Pick<RetirementAgeOption, "key" | "now" | "ages">;

/** "Now", then each year later: two people move together, by the same number of years from their planned ages. */
export function retirementOptions(input: SimInput, movers: readonly SimPerson[]): Option[] {
  const { startMonth } = input.plan;
  const planned = movers.map((p) => ({ p, age: ageIn(p, p.retirementMonth), today: ageIn(p, startMonth) }));
  const shifts = (of: (m: (typeof planned)[number]) => number) => planned.map((m) => of(m) - m.age);
  // From the first move that leaves someone working after the plan's first month, to the first one to reach their last age.
  const first = Math.min(...shifts((m) => m.today + 1));
  const last = Math.min(...shifts((m) => Math.min(OLDEST, Math.max(LAST_AGE, m.age + YEARS_PAST_THE_PLAN))));
  const now: Option = { key: "now", now: true, ages: planned.map(({ p, today }) => ({ personId: p.id, age: today })) };
  const out = [now];
  for (let shift = first; shift <= last; shift++) {
    // Someone whose moved age is already past retires in the plan's first month, at the age they are.
    const ages = planned.map(({ p, age, today }) => ({ personId: p.id, age: Math.max(today, age + shift) }));
    out.push({ key: ages.map((a) => `${a.personId}-${a.age}`).join(":"), now: false, ages });
  }
  return out;
}

export async function solveEarliestRetirement(run: StudyRun, { who, targetBp }: z.output<typeof EarliestRetirementStudyParams>): Promise<EarliestRetirementAnswer> {
  const input = run.frozen.base;
  const answer = { kind: "earliest_retirement" as const, who, targetBp };
  const notApplicable = (reason: string): EarliestRetirementAnswer => ({ ...answer, outcome: "not_applicable", reason, options: [], nonMonotone: false });
  if (who !== "together" && !input.household.people.some((p) => p.id === who)) return notApplicable("no_person");
  const movers = stillWorking(input).filter((p) => who === "together" || p.id === who);
  if (movers.length === 0) return notApplicable("already_retired");

  const people = Object.fromEntries(input.household.people.map((p) => [p.id, p])) as Partial<Record<PersonId, SimPerson>>;
  const rows = retirementOptions(input, movers).map((option) => {
    const plan = resolvedPlan(run.deps.resolve(retirementPatch(option, people, input.plan.startMonth)));
    return "issue" in plan ? { option, issue: plan.issue as PlanIssue | undefined, track: undefined } : { option, issue: undefined, track: run.track(plan.input) };
  });
  const usable = rows.flatMap(({ option, track }) => (track === undefined ? [] : [{ option, track }]));
  if (usable.length === 0) {
    const issue = rows[0]!.issue!;
    throw new EngineInputError(issue.code, issue.message);
  }

  const { full } = run;
  const need = run.need(targetBp);
  const meets = async (i: number): Promise<boolean> => {
    const { track } = usable[i]!;
    await run.extend(track, full);
    return track.successCount() >= need;
  };
  let steps = 0;
  for (let n = usable.length; n > 0; n = Math.floor(n / 2)) steps++;
  run.begin("fixed", (steps + 3 + (run.sampled ? 2 : 0)) * full);

  let failing = -1;
  let found = usable.length;
  while (found - failing > 1) {
    const middle = Math.floor((failing + found) / 2);
    if (await meets(middle)) found = middle;
    else failing = middle;
  }
  for (let earlier: number | undefined = found; earlier !== undefined; ) {
    found = earlier;
    const before = [found - 1, found - 2].filter((i) => i >= 0);
    earlier = undefined;
    for (const i of before) if (await meets(i)) earlier = i;
  }
  if (found + 1 < usable.length) await meets(found + 1);

  const hit = usable[found];
  let confirm: EarliestRetirementAnswer["confirm"];
  if (hit !== undefined && run.sampled) {
    const again = usable.slice(Math.max(0, found - 1), found + 1);
    run.begin("confirm", again.length * full);
    const options = [];
    let seed = 0;
    for (const { option, track } of again) {
      const fresh = run.freshTrack(track.input);
      await run.extend(fresh, full);
      seed = fresh.input.settings.seed;
      options.push({ key: option.key, ...run.success(fresh) });
    }
    confirm = { seed, options };
  }

  const options = rows.flatMap(({ option, issue, track }): RetirementAgeOption[] => {
    if (issue !== undefined) return [{ ...option, status: "invalid", issue, tooClose: false }];
    if (track === undefined || track.paths === 0) return [];
    return [{ ...option, status: "scored", ...run.success(track), tooClose: run.sampled && missesByLessThanItsInterval(track, need, targetBp) }];
  });
  const tried = usable.filter(({ track }) => track.paths > 0).map(({ track }) => track);
  return {
    ...answer,
    outcome: hit === undefined ? "none" : hit.option.now ? "now" : "age",
    needPaths: need,
    ...(hit === undefined ? {} : { answerKey: hit.option.key }),
    options,
    // Success should rise with the age: read from the oldest down, it should never rise.
    nonMonotone: outOfOrder(tried.reverse()),
    ...(confirm === undefined ? {} : { confirm }),
  };
}

function missesByLessThanItsInterval(track: Track, need: number, targetBp: number): boolean {
  const n = track.successCount();
  return n < need && wilson95(n, track.paths)[1] >= targetBp / 10_000;
}
