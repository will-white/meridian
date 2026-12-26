/**
 * Colorado income tax for one household-year (charges.md §6; the Department's Individual Income Tax
 * Guide and its topics page on Social Security, pensions and annuities).
 *
 *   taxable = max(0, federal taxable income + additions − Social Security − retirement income)
 *
 * What the model assumes, for the rules view: conversions count as qualifying distributions
 * (`conversionsQualify` in the data file); a household pension is split equally between living
 * people; all exempt interest comes from outside Colorado; interest on US obligations is not
 * subtracted; no credit, part-year residency, death benefit under 55 or alternative minimum tax;
 * the senior deduction is not added back; caps, limits and brackets stay in nominal dollars.
 * TABOR: no refund and no rate cut but the one the run states.
 */

import { TI as TI_, TO as TO_ } from "../layout.js";
import { TaxDataError } from "../taxData.js";
import { type ChargeData, entryForYear } from "./chargeData.js";
import type { ChargeLaw } from "./compile.js";
import { CH as CH_, CI as CI_, CPP as CPP_, CT_REC as CT_REC_, LP as LP_, NO_BRACKET as NO_BRACKET_, STATE_BRACKETS as STATE_BRACKETS_, STATE_REC as STATE_REC_ } from "./layout.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const TI = TI_, TO = TO_, CH = CH_, CI = CI_, CPP = CPP_, CT_REC = CT_REC_, LP = LP_, NO_BRACKET = NO_BRACKET_,
  STATE_BRACKETS = STATE_BRACKETS_, STATE_REC = STATE_REC_;

/** `STATE_REC` lower bounds and rates per plan year. */
export interface StateSchedules {
  readonly thresholds: Float64Array;
  readonly rates: Float64Array;
}

/** The schedule of every plan year, each rate less the stated cut (never below 0), and the `LP` figures. */
export function compileColorado(
  data: ChargeData,
  ruleSetId: string,
  o: { startYear: number; years: number; taborRateCutBp: number },
  params: Float64Array,
): StateSchedules {
  const f = data.colorado;
  const set = Object.hasOwn(f.ruleSets, ruleSetId) ? f.ruleSets[ruleSetId] : undefined;
  if (!set) throw new TaxDataError("unknown_rule_set", `unknown Colorado rule set ${JSON.stringify(ruleSetId)}`);
  if (o.startYear < f.deductionAddback.fromYear) throw new RangeError(`the Colorado module starts in ${f.deductionAddback.fromYear}`);
  const thresholds = new Float64Array(o.years * STATE_REC).fill(NO_BRACKET);
  const rates = new Float64Array(o.years * STATE_REC);
  for (let t = 0; t < o.years; t++) {
    entryForYear(set.schedules, o.startYear + t).forEach(([from, bp], k) => {
      thresholds[t * STATE_REC + k] = from;
      rates[t * STATE_REC + k] = Math.max(0, bp - o.taborRateCutBp) / 10000;
    });
  }
  params[LP.CO_FROM_AGE] = f.retirement.fromAge;
  params[LP.CO_CAP] = f.retirement.cap;
  params[LP.CO_FULL_AGE] = f.retirement.fullAge;
  params[LP.CO_FULL_CAP] = f.retirement.fullCap;
  params[LP.CO_SS_AGI_SINGLE] = f.retirement.ssFullAgi.single;
  params[LP.CO_SS_AGI_JOINT] = f.retirement.ssFullAgi.mfj;
  params[LP.CO_CONVERSIONS] = f.retirement.conversionsQualify ? 1 : 0;
  params[LP.CO_ADDBACK_AGI] = f.deductionAddback.agiOver;
  params[LP.CO_KEEP_SINGLE] = f.deductionAddback.keep.single;
  params[LP.CO_KEEP_JOINT] = f.deductionAddback.keep.mfj;
  params[LP.CO_IN_STATE_MUNI] = 0;
  return { thresholds, rates };
}

/**
 * Colorado's tax and its lines into the `CH.STATE_*` slots, the period's dollars. `off` is
 * `chargeOffset(t)`; `pp` the per-person columns, `to` and `ti` the federal result and inputs.
 * Computed on annual amounts (÷ f) and scaled back. Without the module (`LP.STATE_ON` 0) it writes
 * zeros and stops. Allocates nothing.
 */
export function coloradoInto(law: ChargeLaw, off: number, ci: Float64Array, pp: Float64Array, to: Float64Array, ti: Float64Array, out: Float64Array): void {
  const p = law.params;
  const none = p[LP.CLIFF_NONE]!;
  out[CH.STATE_SS_ROOM] = none;
  out[CH.STATE_ADDBACK_ROOM] = none;
  if (p[LP.STATE_ON]! === 0) {
    out[CH.STATE_TAX] = 0;
    for (let k = CH.STATE_BASE; k <= CH.STATE_TAXABLE; k++) out[k] = 0;
    return;
  }
  const f0 = ci[CI.FRACTION]!;
  const f = f0 > 0 && f0 < 1 ? f0 : 1;
  const joint = ci[CI.STATUS]! === 1;
  const agi = to[TO.AGI]! / f;
  const base = to[TO.TAXABLE_INCOME]! / f;

  const keepSingle = p[LP.CO_KEEP_SINGLE]!;
  const keepJoint = p[LP.CO_KEEP_JOINT]!;
  const excess = Math.max(0, to[TO.STD_DEDUCTION]! / f - (joint ? keepJoint : keepSingle));
  const addback = agi > p[LP.CO_ADDBACK_AGI]! ? excess : 0;
  const addbackRoom = p[LP.CO_ADDBACK_AGI]! - agi;
  out[CH.STATE_ADDBACK_ROOM] = excess > 0 ? addbackRoom : none;
  const additions = (ti[TI.TAX_EXEMPT_INTEREST]! / f) * (1 - p[LP.CO_IN_STATE_MUNI]!) + addback;

  const fromAge = p[LP.CO_FROM_AGE]!;
  const alive0 = ci[CI.ALIVE_0]!;
  const alive1 = ci[CI.ALIVE_1]!;
  let subSs = 0;
  let subRetirement = 0;
  // Before the first age that subtracts anything there is nothing to work out.
  if ((alive0 > 0 && ci[CI.AGE_0]! >= fromAge) || (alive1 > 0 && ci[CI.AGE_1]! >= fromAge)) {
    const ssLimit = joint ? p[LP.CO_SS_AGI_JOINT]! : p[LP.CO_SS_AGI_SINGLE]!;
    const underLimit = agi <= ssLimit;
    const ssRoom = ssLimit - agi;
    const grossSs = pp[CPP.SS_GROSS]! + pp[CPP.REC + CPP.SS_GROSS]!;
    const perGross = grossSs > 0 ? to[TO.TAXABLE_SS]! / f / grossSs : 0;
    const household = pp[CPP.HOUSEHOLD_COLUMN * CPP.REC + CPP.PENSION]! / Math.max(1, alive0 + alive1);
    const fullAge = p[LP.CO_FULL_AGE]!;
    const conversions = p[LP.CO_CONVERSIONS]!;
    let capped = 0;
    for (let i = 0; i < 2; i++) {
      const age = ci[CI.AGE_0 + i]!;
      if (ci[CI.ALIVE_0 + i]! === 0 || age < fromAge) continue;
      const o = i * CPP.REC;
      const full = age >= fullAge;
      const cap = full ? p[LP.CO_FULL_CAP]! : p[LP.CO_CAP]!;
      const ss = perGross * pp[o + CPP.SS_GROSS]!;
      // Benefits above the cap can lose part of their subtraction at the limit.
      capped |= !full && pp[o + CPP.SS_GROSS]! / f > cap ? 1 : 0;
      const s = full || underLimit ? ss : Math.min(ss, cap);
      const income = (pp[o + CPP.PENSION]! + household + pp[o + CPP.TRAD_DIST]! - pp[o + CPP.TRAD_PENALTY]! + conversions * pp[o + CPP.ROTH_CONV]!) / f;
      subSs += s;
      subRetirement += Math.min(Math.max(0, income), Math.max(0, cap - s));
    }
    out[CH.STATE_SS_ROOM] = capped === 1 ? ssRoom : none;
  }

  const taxable = Math.max(0, base + additions - subSs - subRetirement);
  const b = ((off / CT_REC) | 0) * STATE_REC;
  const thr = law.stateThresholds;
  const rates = law.stateRates;
  let tax = 0;
  for (let k = 0; k < STATE_BRACKETS; k++) {
    const from = thr[b + k]!;
    if (from >= taxable) break; // the higher brackets hold nothing
    tax += rates[b + k]! * Math.max(0, Math.min(taxable, thr[b + k + 1]!) - from);
  }
  out[CH.STATE_TAX] = tax * f;
  out[CH.STATE_BASE] = base * f;
  out[CH.STATE_ADDITIONS] = additions * f;
  out[CH.STATE_SUB_SS] = subSs * f;
  out[CH.STATE_SUB_RETIREMENT] = subRetirement * f;
  out[CH.STATE_TAXABLE] = taxable * f;
}
