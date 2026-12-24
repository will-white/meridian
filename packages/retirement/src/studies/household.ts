import type { SimInput } from "@meridian/shared";

/** The first whole year of drawdown: a partial first year is left to the plan as it is (optimizers.md §3.1). */
export function firstDrawdownYear({ plan, spending }: SimInput): number {
  const from = Math.max(plan.startYear, Number(spending.startMonth.slice(0, 4)));
  return from === plan.startYear && plan.firstYearMonths < 12 ? from + 1 : from;
}

/** The people who still work when the plan starts. */
export function stillWorking({ household, plan }: SimInput): SimInput["household"]["people"] {
  return household.people.filter((p) => p.retirementMonth > plan.startMonth);
}
