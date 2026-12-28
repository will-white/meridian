/**
 * The conversion rule of a run (`RunSettings.conversions`, Phase 5 optimizers.md §3.1), compiled once
 * by `prepare`: who may convert in which plan year, in what order and into which Roth account, and
 * the rule's figures. conversions.ts applies it in the year loop.
 *
 * A person may convert from `window.fromYear` (default: the first drawdown year, or the year after a
 * partial first year) through the year of age `window.lastAge` (default: the year before the first
 * RMD). A fill works in drawdown years only; a level amount follows an earlier `fromYear`.
 */

import type { SimInput } from "@meridian/shared";
import { type PlanClock, monthIndex } from "./clock.js";
import { doubleFields } from "./doubleFields.js";
import { EngineInputError } from "./errors.js";
import { centsToDollars } from "./units.js";

/** The kinds of `RunSettings.conversions`. */
export const CONVERSION_RULE = { schedule: 0, fill: 1, level: 2 } as const;

/** The conversion rule of a run, compiled once. */
export interface ConversionRuleTables {
  /** `CONVERSION_RULE`. */
  readonly kind: 0 | 1 | 2;
  /** At `i × Y + t`: 1 when person i may convert in plan year t (while alive). */
  readonly inWindow: Uint8Array;
  /** Per plan year: 1 when anyone may. */
  readonly anyInWindow: Uint8Array;
  /** People in the order they convert. */
  readonly order: Uint8Array;
  /** Per person: the Roth account that receives the conversion (the largest starting balance, ties by id); −1 without one. */
  readonly target: Int16Array;
  /** `level`: dollars of today a year. */
  readonly annual: number;
  /** `fill`: the bracket's index, −1 for none. */
  readonly bracket: number;
  /** `fill`: the IRMAA tier to stay in (0 = no surcharge), −1 for none. */
  readonly irmaaTier: number;
  /** `fill`: 1 to stay under the limit of the marketplace credit. */
  readonly underAcaLimit: 0 | 1;
  /** `fill`: the part of the room to use, 0 to 1. */
  readonly share: number;
  /** At `i × Y + t`: 1 when person i is due Medicare by December of the second year after plan year t. */
  readonly medicareDue: Uint8Array;
}

/**
 * Compiles `settings.conversions`. `rothTarget[i]` is person i's Roth account (or −1), `rmdStartAge`
 * the age of the first RMD, `drawdownStart` the first drawdown plan year. Throws `conversion_no_roth`
 * for someone who may convert, has a pre-tax account and has no Roth account (the resolver adds one).
 */
export function compileConversionRule(input: SimInput, clock: PlanClock, rothTarget: Int16Array, rmdStartAge: Uint8Array, drawdownStart: number): ConversionRuleTables {
  const people = input.household.people;
  const P = people.length;
  const Y = clock.years;
  const c = input.settings.conversions;
  const inWindow = new Uint8Array(P * Y);
  const anyInWindow = new Uint8Array(Y);
  const medicareDue = new Uint8Array(P * Y);
  const target = Int16Array.from(rothTarget);
  const order = Uint8Array.from(people.map((_, i) => i).sort((a, b) => people[a]!.birthYear + rmdStartAge[a]! - people[b]!.birthYear - rmdStartAge[b]! || a - b));
  if (c.kind !== "schedule") {
    const firstFull = drawdownStart === 0 && clock.firstYearFraction < 1 ? 1 : drawdownStart;
    const asked = c.window.fromYear === undefined ? firstFull : c.window.fromYear - clock.startYear;
    const from = c.kind === "fill" ? Math.max(asked, drawdownStart) : Math.max(asked, 0);
    people.forEach((p, i) => {
      const lastAge = c.window.lastAge ?? rmdStartAge[i]! - 1;
      const to = Math.min(Y - 1, p.birthYear + lastAge - clock.startYear);
      for (let t = from; t <= to; t++) {
        inWindow[i * Y + t] = 1;
        anyInWindow[t] = 1;
      }
      if (to >= from && target[i]! < 0 && input.accounts.some((a) => a.bucket === "pre_tax" && a.owner === p.id)) {
        throw new EngineInputError("conversion_no_roth", `${p.id} converts by the plan's rule and has no Roth account to receive it`);
      }
    });
  }
  people.forEach((p, i) => {
    const h = input.spending.healthcare.find((e) => e.personId === p.id);
    if (h === undefined) return;
    const medicareFrom = monthIndex(h.medicareFrom);
    for (let t = 0; t < Y; t++) if (medicareFrom <= (clock.startYear + t + 2) * 12 + 11) medicareDue[i * Y + t] = 1;
  });
  return {
    kind: CONVERSION_RULE[c.kind],
    inWindow,
    anyInWindow,
    order,
    target,
    annual: c.kind === "level" ? centsToDollars(c.annualCents) : 0,
    bracket: c.kind === "fill" && c.bracket !== undefined ? c.bracket : -1,
    irmaaTier: c.kind === "fill" && c.irmaaTier !== undefined ? c.irmaaTier : -1,
    underAcaLimit: c.kind === "fill" && c.underAcaLimit ? 1 : 0,
    share: c.kind === "fill" ? c.shareBp / 10_000 : 1,
    medicareDue,
  };
}

/** The scalars of the year's conversion (conversions.ts). */
export interface FillState {
  /** The amount to hand out, and the most the household can convert this year. */
  c: number;
  capacity: number;
  /** After a pass: the smallest room under a ceiling, and the target. */
  room: number;
  target: number;
  /** The room, the penalties and whether the year was short with no conversion. */
  room0: number;
  penalty0: number;
  /** 1 when the last pass brought a new penalty or a short year. */
  spoiled: 0 | 1;
  /** 1 when a named ceiling applies this year. */
  bound: 0 | 1;
}

export function createFillState(): FillState {
  const s: FillState = { c: 0, capacity: 0, room: 0, target: 0, room0: 0, penalty0: 0, spoiled: 0, bound: 0 };
  return doubleFields(s, ["c", "capacity", "room", "target", "room0", "penalty0"]);
}
