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

import { TI, TO } from "../layout.js";
import { TaxDataError } from "../taxData.js";
import { type ChargeData, entryForYear } from "./chargeData.js";
import type { ChargeLaw } from "./compile.js";
import { CH, CI, CPP, CT_REC, LP, NO_BRACKET, STATE_BRACKETS, STATE_REC } from "./layout.js";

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
 * Computed on annual amounts (÷ f) and scaled back; everything × `LP.STATE_ON`. Allocates nothing.
 */
export function coloradoInto(law: ChargeLaw, off: number, ci: Float64Array, pp: Float64Array, to: Float64Array, ti: Float64Array, out: Float64Array): void {
  const p = law.params;
  const f0 = ci[CI.FRACTION]!;
  const f = f0 > 0 && f0 < 1 ? f0 : 1;
  const joint = ci[CI.STATUS]! === 1;
  const agi = to[TO.AGI]! / f;
  const base = to[TO.TAXABLE_INCOME]! / f;

  const keepSingle = p[LP.CO_KEEP_SINGLE]!;
  const keepJoint = p[LP.CO_KEEP_JOINT]!;
  const excess = Math.max(0, to[TO.STD_DEDUCTION]! / f - (joint ? keepJoint : keepSingle));
  const addback = agi > p[LP.CO_ADDBACK_AGI]! ? excess : 0;
  const additions = (ti[TI.TAX_EXEMPT_INTEREST]! / f) * (1 - p[LP.CO_IN_STATE_MUNI]!) + addback;

  const limitSingle = p[LP.CO_SS_AGI_SINGLE]!;
  const limitJoint = p[LP.CO_SS_AGI_JOINT]!;
  const underLimit = agi <= (joint ? limitJoint : limitSingle);
  const taxableSs = to[TO.TAXABLE_SS]! / f;
  const grossSs = pp[CPP.SS_GROSS]! + pp[CPP.REC + CPP.SS_GROSS]!;
  const perGross = taxableSs / Math.max(grossSs, 1e-9);
  const living = Math.max(1, ci[CI.ALIVE_0]! + ci[CI.ALIVE_1]!);
  const household = pp[CPP.HOUSEHOLD_COLUMN * CPP.REC + CPP.PENSION]! / living;
  const fromAge = p[LP.CO_FROM_AGE]!;
  const fullAge = p[LP.CO_FULL_AGE]!;
  const capPart = p[LP.CO_CAP]!;
  const capFull = p[LP.CO_FULL_CAP]!;
  let subSs = 0;
  let subRetirement = 0;
  for (let i = 0; i < 2; i++) {
    const o = i * CPP.REC;
    const age = ci[CI.AGE_0 + i]!;
    const alive = ci[CI.ALIVE_0 + i]!;
    const ss = perGross * pp[o + CPP.SS_GROSS]!;
    const income =
      (pp[o + CPP.PENSION]! + household + pp[o + CPP.TRAD_DIST]! - pp[o + CPP.TRAD_PENALTY]! + p[LP.CO_CONVERSIONS]! * pp[o + CPP.ROTH_CONV]!) / f;
    const full = age >= fullAge ? 1 : 0;
    const part = age >= fromAge ? 1 - full : 0;
    const cap = full * capFull + part * capPart;
    const capped = Math.min(ss, cap);
    const partSs = underLimit ? ss : capped;
    const s = alive * (full * ss + part * partSs);
    subSs += s;
    subRetirement += alive * Math.min(Math.max(0, income), Math.max(0, cap - s));
  }

  const taxable = Math.max(0, base + additions - subSs - subRetirement);
  const b = ((off / CT_REC) | 0) * STATE_REC;
  const thr = law.stateThresholds;
  const rates = law.stateRates;
  let tax = 0;
  for (let k = 0; k < STATE_BRACKETS; k++) {
    const from = thr[b + k]!;
    tax += rates[b + k]! * Math.max(0, Math.min(taxable, thr[b + k + 1]!) - from);
  }
  const scale = f * p[LP.STATE_ON]!;
  out[CH.STATE_TAX] = tax * scale;
  out[CH.STATE_BASE] = base * scale;
  out[CH.STATE_ADDITIONS] = additions * scale;
  out[CH.STATE_SUB_SS] = subSs * scale;
  out[CH.STATE_SUB_RETIREMENT] = subRetirement * scale;
  out[CH.STATE_TAXABLE] = taxable * scale;
}
