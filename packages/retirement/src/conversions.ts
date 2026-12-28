/**
 * Roth conversions made by a rule of the plan (Phase 5 optimizers.md §3.1, §3.3): `level`, the same
 * amount every year in today's dollars, and `fill`, each year as much as fits under the lowest of
 * the named ceilings (the top of a bracket, an IRMAA tier, the marketplace credit's limit). The
 * profile's own list (`schedule`) stays in flows.ts and loop.ts; with a rule it is not used.
 *
 * Who may convert in which year is fixed by `compileConversionRule` (conversionRule.ts). The year's
 * amount is the household's: the person whose RMDs start first converts first (a tie: person 0),
 * each up to their pre-tax money beyond the RMD. A survivor without a Roth account of their own
 * converts into the one they took over.
 *
 * **A fill** depends on the withdrawals, which depend on the conversion's tax, so the year is solved
 * for several amounts (`pass`): the conversion handed out, the balances left, the withdrawal hook,
 * and the record of the year. With `room(c)` the smallest room left under a ceiling after converting
 * `c`, and `share` the part of the room the rule uses:
 *
 * ```
 * target(c) = room(c) − (1 − share) × room(0)
 * pass(0); target(0) ≤ tol: no conversion                 tol = 100 of today's dollars
 * c = target(0) − tol / 2
 * at most FILL_PASSES times:
 *     pass(c)
 *     target(c) ≥ 0: lo = c; done when target(c) ≤ tol or everything is converted
 *     target(c) < 0: hi = c
 *     done when hi − lo ≤ tol / 2
 *     c = the secant's c for target = tol / 2, inside (lo, hi); else the midpoint, or lo + target(lo)
 * the year is left as pass(lo) leaves it
 * ```
 *
 * The result is the largest amount tried that keeps every ceiling; it never passes one and may stay
 * under it (`room` need not fall steadily: the credit's limit makes it jump). A year that ends
 * without meeting `tol` is noted under `WN.CONVERSION_FILL_SHORT`. The room counts as passed when the
 * conversion makes a withdrawal carry a penalty that it did not carry before, or leaves the year
 * short. A year that is short without a conversion converts nothing: the money is needed.
 *
 * - The tax on the conversion is paid by the plan's withdrawal order.
 * - IRMAA is held against this year's thresholds: those of the year after next, which will judge the
 *   income, are not known yet. The tier counts only while someone alive is due Medicare by December of
 *   that year (from the plan's dates, never from the path's deaths).
 * - A year in which no named ceiling applies (a tier alone, before anyone is due) converts nothing.
 *
 * Nothing allocates: the scalars are the fields of one record on the state (`ps.fill`), and no double
 * crosses a call.
 */

import { assessRecord, prepareAssessYear } from "./assess.js";
import { CASH_TOL as CASH_TOL_ } from "./constants.js";
import { CONVERSION_RULE as CONVERSION_RULE_ } from "./conversionRule.js";
import { TREATMENT as TREATMENT_ } from "./prepare.js";
import type { PathState } from "./state.js";
import { CLIFF_NONE as CLIFF_NONE_, CT as CT_, chargeOffset } from "./tax/charges/index.js";
import { RB_REC as RB_REC_, TO as TO_, TR as TR_, WN as WN_, taxOffset } from "./tax/layout.js";
import { addRothConversionFrom } from "./tax/rothBasis.js";
import { noteWarning } from "./tax/warnings.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const CASH_TOL = CASH_TOL_, CONVERSION_RULE = CONVERSION_RULE_, TREATMENT = TREATMENT_, CLIFF_NONE = CLIFF_NONE_,
  CT = CT_, RB_REC = RB_REC_, TO = TO_, TR = TR_, WN = WN_;

const PRE_TAX = TREATMENT.pre_tax;
const ROTH = TREATMENT.roth;

/** Person i's Roth account for a conversion: their own, or the late spouse's that they took over; −1 without one. */
function targetOf(ps: PathState, i: number): number {
  const target = ps.run.conversionRule.target;
  const own = target[i]!;
  if (own >= 0) return own;
  const other = target.length === 2 ? target[1 - i]! : -1;
  return other >= 0 && ps.owner[other] === i ? other : -1;
}

/** Hands `ps.fill.c` dollars out to the people of the year's window, in order: `convOut`, `convIn`, `convTake`, `convTotal`; and the household's capacity. */
export function handOutConversion(ps: PathState, t: number): void {
  const run = ps.run;
  const rule = run.conversionRule;
  const fs = ps.fill;
  const A = run.accountCount;
  const treatment = run.treatment;
  const owner = ps.owner;
  const value = ps.value;
  const rmd = ps.rmd;
  for (let a = 0; a < A; a++) {
    ps.convOut[a] = 0;
    ps.convIn[a] = 0;
  }
  let left = fs.c;
  let total = 0;
  let capacity = 0;
  for (let k = 0; k < run.personCount; k++) {
    const i = rule.order[k]!;
    const into = targetOf(ps, i);
    const may = into >= 0 && ps.alive[i] === 1 && rule.inWindow[i * run.years + t] === 1;
    let own = 0;
    for (let a = 0; a < A; a++) if (treatment[a] === PRE_TAX && owner[a] === i) own += value[a]! - rmd[a]!;
    const room = may && own > 0 ? own : 0;
    const take = left < room ? left : room;
    capacity += room;
    ps.convTake[i] = take;
    if (!(take > 0)) continue;
    for (let a = 0; a < A; a++) {
      if (treatment[a] === PRE_TAX && owner[a] === i) ps.convOut[a] = (take * (value[a]! - rmd[a]!)) / room;
    }
    ps.convIn[into] = ps.convIn[into]! + take;
    left -= take;
    total += take;
  }
  fs.capacity = capacity;
  ps.convTotal = total;
}

/** What the year's RMDs and conversions leave: `available`, the penalty shares and `rothFree` for the view (C33, C34). */
export function yearAvailable(ps: PathState, t: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const treatment = run.treatment;
  const owner = ps.owner;
  const available = ps.available;
  // The person's Roth balance in, what leaves free of tax and penalty out, in the same slot.
  const rothFree = ps.rothFree;
  for (let i = 0; i < run.personCount; i++) rothFree[i] = 0;
  let availableTotal = 0;
  for (let a = 0; a < A; a++) {
    const tr = treatment[a]!;
    const left = ps.value[a]! - ps.rmd[a]! - ps.convOut[a]!;
    available[a] = left > 0 ? left : 0;
    availableTotal += available[a]!;
    if (tr === ROTH) rothFree[owner[a]!] = rothFree[owner[a]!]! + available[a]!;
    if (tr === PRE_TAX) ps.preTaxShare[a] = ps.preTaxShareTable[(owner[a]! * run.years + t) * 2 + run.employerPlan[a]!]!;
  }
  ps.availableTotal = availableTotal;
  for (let i = 0; i < run.personCount; i++) {
    ps.tax.rothFreeAmount(ps.roth, i * RB_REC, rothFree, ps.early, i, ps.year, rothFree);
  }
}

/** The room the year's record leaves under the rule's ceilings, into `ps.fill` (module comment). */
function roomInto(ps: PathState, t: number): void {
  const run = ps.run;
  const rule = run.conversionRule;
  const fs = ps.fill;
  const f = ps.f;
  const r = ps.record.taxResult;
  // A literal: started from the imported constant (`CLIFF_NONE`), V8 keeps `room` as an object and allocates one per call.
  let room = 1e15;
  let bound: 0 | 1 = 0;
  if (rule.bracket >= 0) {
    const top = ps.taxTable[taxOffset(t, ps.status) + TR.THR0 + rule.bracket + 1]! * f;
    room = top - r[TO.ORD_TAXABLE]! + r[TO.UNUSED_DEDUCTION]!;
    bound = 1;
  }
  if (rule.irmaaTier >= 0) {
    let due = 0;
    for (let i = 0; i < run.personCount; i++) due |= ps.alive[i]! & rule.medicareDue[i * run.years + t]!;
    if (due === 1) {
      const thresholds = ps.status === 1 ? CT.THR_JOINT : CT.THR_SINGLE;
      const x = ps.chargeTable[chargeOffset(t) + thresholds + rule.irmaaTier]! * f - r[TO.MAGI_IRMAA]!;
      room = x < room ? x : room;
      bound = 1;
    }
  }
  if (rule.underAcaLimit === 1 && ps.record.cliffRoom < CLIFF_NONE) {
    const x = ps.record.cliffRoom * f;
    room = x < room ? x : room;
    bound = 1;
  }
  fs.room = room;
  fs.bound = bound;
}

/** The year with `ps.fill.c` converted: the conversion, the withdrawals that pay for it, and the year's record. */
function pass(ps: PathState, t: number): void {
  const run = ps.run;
  ps.roth.set(ps.rothBefore);
  handOutConversion(ps, t);
  for (let i = 0; i < run.personCount; i++) addRothConversionFrom(ps.roth, i * RB_REC, ps.convTake, i, ps.year);
  yearAvailable(ps, t);
  prepareAssessYear(ps);
  const w = ps.w;
  for (let a = 0; a < run.accountCount; a++) w[a] = 0;
  ps.calls = 0;
  ps.hooks.planWithdrawals(ps.view, ps.decision, ps.assess, w);
  assessRecord(ps, w);
}

/** `pass`, then `target(c)`; past a ceiling when the conversion brought a penalty or a short year. */
function tryAmount(ps: PathState, t: number): void {
  pass(ps, t);
  roomInto(ps, t);
  const fs = ps.fill;
  const r = ps.record.taxResult;
  const penalized = r[TO.PEN10]! + r[TO.PEN20]! > fs.penalty0 + CASH_TOL;
  const short = ps.record.net < -CASH_TOL;
  const spoiled = penalized || short;
  const room = spoiled ? -1 : fs.room;
  fs.spoiled = spoiled ? 1 : 0;
  fs.target = room - (1 - ps.run.conversionRule.share) * fs.room0;
}

/** The most amounts tried in a year beside 0, and the tolerance in today's dollars. */
const FILL_PASSES = 6;
const FILL_TOL = 100;
/** An upper end that has not been found yet. */
const UNKNOWN = 1e300;

/**
 * A fill year (module comment), called when the year's flows are fixed and before its withdrawals:
 * leaves the conversion, the Roth records, `available` and the fixed part of the tax input for the
 * amount chosen. Does nothing for another rule or outside the window.
 */
export function fillConversions(ps: PathState, t: number): void {
  const rule = ps.run.conversionRule;
  if (rule.kind !== CONVERSION_RULE.fill || rule.anyInWindow[t] === 0) return;
  const fs = ps.fill;
  const tol = FILL_TOL * ps.cpi[t]!;
  ps.rothBefore.set(ps.roth);
  fs.c = 0;
  pass(ps, t);
  roomInto(ps, t);
  const r = ps.record.taxResult;
  fs.penalty0 = r[TO.PEN10]! + r[TO.PEN20]!;
  fs.room0 = fs.room;
  const capacity = fs.capacity;
  const first = rule.share * fs.room;
  const enough = ps.record.net >= -CASH_TOL;
  let left = 0;
  if (enough && fs.bound === 1 && first > tol && capacity > 0) {
    let lo = 0;
    let atLo = first;
    let hi = UNKNOWN;
    // The last amount whose room is known, for the secant.
    let known = 0;
    let atKnown = first;
    let c = first - tol / 2;
    let found = false;
    for (let k = 0; k < FILL_PASSES && !found; k++) {
      c = c < capacity ? c : capacity;
      fs.c = c;
      tryAmount(ps, t);
      const g = fs.target;
      if (g >= 0) {
        lo = c;
        atLo = g;
        found = g <= tol || c >= capacity;
      } else hi = c;
      if (hi - lo <= tol / 2) found = true;
      const slope = (atKnown - g) / (c - known);
      const secant = c + (g - tol / 2) / slope;
      const usable = fs.spoiled === 0 && slope > 0.3 && secant > lo && secant < hi;
      if (fs.spoiled === 0) {
        known = c;
        atKnown = g;
      }
      c = usable ? secant : hi < UNKNOWN ? (lo + hi) / 2 : lo + atLo;
    }
    const gap = hi - lo;
    left = found ? 0 : gap < atLo ? gap : atLo;
    if (fs.c !== lo) {
      fs.c = lo;
      pass(ps, t);
    }
  }
  noteWarning(ps.wn, WN.CONVERSION_FILL_SHORT, left);
}
