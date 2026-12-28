/**
 * What the year loop needs of a plan's charges before any path runs (charges.md §2.1, §4.1, §5.1):
 * the compiled `ChargeLaw`, each person's months on Medicare and with marketplace cover by plan
 * year, and the tax returns of the two years before the plan. `chargeYearInto` turns a year's months
 * and the people alive into the `CI` record the charge functions read.
 */

import type { SimInput } from "@meridian/shared";
import { type PlanClock, monthIndex, monthsInPeriod, periodStart } from "./clock.js";
import type { PreStart } from "./flows.js";
import { type ChargeLaw, CI, compileChargeLaw, loadChargeData } from "./tax/charges/index.js";
import { centsToDollars } from "./units.js";

/** Slots of one plan year of `ChargePlan.months`, months of the period (a person counts as alive here; `chargeYearInto` applies the deaths). */
export const CM = {
  /** On Medicare Part B, and 0 without it on Part D, by person. */
  PART_B: 0,
  PART_D: 2,
  /** With marketplace cover, by person, and the months both have it. */
  MARKET: 4,
  MARKET_BOTH: 6,
} as const;
export const CM_REC = 8;

export interface ChargePlan {
  readonly law: ChargeLaw;
  /** years × CM_REC. */
  readonly months: Float64Array;
  /** The same for the first drawdown year's months before `spending.startMonth` alone; zeros when there are none. */
  readonly preMonths: Float64Array;
  /** Household members beside the filers (`household.otherMembers`). */
  readonly otherMembers: number;
  /** Annual MAGI of the returns of `startYear − 1` and `startYear − 2` (0 when not given) and their status (0 single, 1 joint). */
  readonly priorMagi: Float64Array;
  readonly priorStatus: Uint8Array;
}

/**
 * Compiles the charges of a frozen input. A person's first healthcare entry decides (the resolver
 * writes one each): Medicare from `medicareFrom` to the end of the plan, marketplace cover from
 * `preMedicareFrom` to the month before `medicareFrom` when the entry has a quote. The surcharges and
 * premiums outgrow prices by the first entry's `realGrowthBp`. Throws `TaxDataError` for a rule set
 * or a guideline the data lacks.
 */
export function compileCharges(input: SimInput, clock: PlanClock, preStart: PreStart): ChargePlan {
  const people = input.household.people;
  const P = people.length;
  const Y = clock.years;
  const entries = people.map((p) => input.spending.healthcare.find((h) => h.personId === p.id));
  const law = compileChargeLaw(loadChargeData(), {
    startYear: clock.startYear,
    years: Y,
    state: input.household.state,
    charges: input.settings.charges,
    realGrowthBp: input.spending.healthcare[0]?.realGrowthBp ?? 0,
    people: people.map((p, i) => {
      const q = entries[i]?.marketplace;
      return {
        birthYear: p.birthYear,
        marketplace:
          q === undefined
            ? undefined
            : { benchmarkMonthly: centsToDollars(q.benchmarkMonthlyCents), enrolledMonthly: centsToDollars(q.enrolledMonthlyCents), quotedAtAge: q.quotedAtAge },
      };
    }),
  });

  /** One year's record for the months before `until`. */
  const fill = (out: Float64Array, off: number, t: number, until: number) => {
    const start = periodStart(clock, t);
    const months = (from: number, to: number) => monthsInPeriod(clock, t, from, to < until ? to : until);
    let from = start;
    let to = Number.POSITIVE_INFINITY;
    let covered = 0;
    for (let i = 0; i < P; i++) {
      const h = entries[i];
      if (h === undefined) continue;
      const medicare = monthIndex(h.medicareFrom);
      const b = months(medicare, Number.POSITIVE_INFINITY);
      out[off + CM.PART_B + i] = b;
      out[off + CM.PART_D + i] = h.medicarePartD ? b : 0;
      if (h.marketplace === undefined) continue;
      const pre = monthIndex(h.preMedicareFrom);
      out[off + CM.MARKET + i] = months(pre, medicare);
      from = Math.max(from, pre);
      to = Math.min(to, medicare);
      covered++;
    }
    out[off + CM.MARKET_BOTH] = covered === 2 ? months(from, to) : 0;
  };
  const months = new Float64Array(Y * CM_REC);
  for (let t = 0; t < Y; t++) fill(months, t * CM_REC, t, Number.POSITIVE_INFINITY);
  const preMonths = new Float64Array(CM_REC);
  if (preStart.t >= 0) fill(preMonths, 0, preStart.t, preStart.until);

  const priorMagi = new Float64Array(2);
  const priorStatus = new Uint8Array(2);
  for (const r of input.household.priorMagi) {
    const back = clock.startYear - r.year - 1;
    if (back !== 0 && back !== 1) continue;
    priorMagi[back] = centsToDollars(r.magiCents);
    priorStatus[back] = r.filingStatus === "married_joint" ? 1 : 0;
  }
  return { law, months, preMonths, otherMembers: input.household.otherMembers, priorMagi, priorStatus };
}

/**
 * The months, ages and family of a year into `ci`, from one record of `ChargePlan.months` at `off`.
 * A person who is not alive this year has none (a death takes effect at the year's end). The
 * surcharges and premiums follow through `irmaaYearInto` and `marketplaceYearInto`. Allocates nothing.
 */
export function chargeYearInto(months: Float64Array, off: number, otherMembers: number, personCount: number, alive: Uint8Array, age: Int16Array, status: number, ci: Float64Array): void {
  const two = personCount === 2;
  const a0 = alive[0]!;
  const a1 = two ? alive[1]! : 0;
  const both = months[off + CM.MARKET_BOTH]! * a0 * a1;
  ci[CI.AGE_0] = age[0]!;
  ci[CI.AGE_1] = two ? age[1]! : 0;
  ci[CI.ALIVE_0] = a0;
  ci[CI.ALIVE_1] = a1;
  ci[CI.STATUS] = status;
  ci[CI.HOUSEHOLD] = a0 + a1 + otherMembers;
  ci[CI.MONTHS_B_0] = months[off + CM.PART_B]! * a0;
  ci[CI.MONTHS_B_1] = months[off + CM.PART_B + 1]! * a1;
  ci[CI.MONTHS_D_0] = months[off + CM.PART_D]! * a0;
  ci[CI.MONTHS_D_1] = months[off + CM.PART_D + 1]! * a1;
  ci[CI.MKT_BOTH] = both;
  ci[CI.MKT_ONLY_0] = months[off + CM.MARKET]! * a0 - both;
  ci[CI.MKT_ONLY_1] = months[off + CM.MARKET + 1]! * a1 - both;
}
