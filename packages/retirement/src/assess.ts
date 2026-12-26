/**
 * `assess(w, out)`: the year's tax and net cash for a candidate withdrawal vector (engine-and-returns
 * §3.9 with seams §2.6, C17, C18, C23, C27, C30, C31, F1, F2). The engine owns the assembly of the
 * tax input; the tax area owns the functions it calls (through the injectable `TaxFunctions`
 * record); the strategies area owns the order and the solver that call `assess`.
 *
 * For a candidate `w[a]` (dollars per account):
 *
 * 1. Each account's flow is `netOut = w + rmd + convOut − deposit − convIn`. A taxable account's
 *    trades are previewed with `planTrades(…, apply = false)`: the gain they realize and the
 *    post-trade balances and basis, on which `taxableYieldsInto` gives the period's dividends (and
 *    their qualified part), taxable and tax-exempt bond interest (`max(0, billRef + spread)`, C18)
 *    and gain distributions (C17).
 * 2. Distributions by owner, into per-person scratch (F1: person 0, person 1 and the household,
 *    `PP` slots, summed into the `TI` slots so a state-tax hook can later read them per person):
 *    pre-tax `rmd + w` to `TRAD_DIST` with the 10% base of `preTaxPenaltyBase` (withdrawals only;
 *    RMDs and conversions never enter a penalty base); the person's Roth withdrawals through
 *    `rothWithdraw` on a scratch copy of the person's `RB` record (`ROTH_TAXABLE`, the Roth part of
 *    `PEN10_BASE`); the person's HSA withdrawals through `hsaWithdraw` with the year's qualified
 *    medical spending shared in proportion to the withdrawals (`HSA_TAXABLE`, `PEN20_BASE`), the
 *    Medicare costs only an owner of 65 may count first to that person (withdrawals/tiers.ts, C35).
 * 3. The other slots (§2.6): `WAGES` = gross wages less the year's employee contributions to
 *    pre-tax and HSA accounts after the caps (per person, at least 0); `PENSION` = pensions and
 *    annuities × `taxableBp` (per person, the household column for a household stream);
 *    `INTEREST` = last year's bill and cash interest (carried) plus this year's taxable bond
 *    interest; `TAX_EXEMPT_INTEREST`; `ORD_DIV` and `QUAL_DIV`; `ST_GAIN` = 0; `LT_GAIN` = the
 *    previewed trades' gains plus gain distributions; `LOSS_CARRY_IN`; `ROTH_CONV` = the scheduled
 *    conversions (per person); `SS_GROSS` = the period's benefits (per person); `RENTAL` and
 *    `OTHER_ORD` from the streams; `ADJUSTMENTS` = 0; `N_AGED`; `YEAR_FRACTION` = f. Every amount is
 *    the period's: nothing is divided by f here (C23, inside `federalTaxInto` only).
 * 4. The charges beside the federal tax (`chargesInto`; charges.md §2.2): IRMAA, which the year's
 *    look-back income has already fixed, the marketplace premium less its credit and state income
 *    tax, which follow this candidate's income. Their sum is `otherCharges`.
 * 5. `net` (F2):
 *    - drawdown: `cash income + Σ rmd + Σ w − employee contributions − payroll tax − need − tax − otherCharges`
 *      (C27: the payroll tax is a cash use beside the federal tax); in the first drawdown year with
 *      months before `spending.startMonth`, those months are accumulation months (the Stage A
 *      review's engine-01, plan decision 7): `− (tax − taxBaseline) − (otherCharges −
 *      otherBaseline) − preStartCash`, where the baselines are the tax and the charges of those
 *      months alone and `preStartCash` their take-home (loop.ts `preStartYear`); all three are 0 in
 *      every other drawdown year;
 *    - accumulation: `Σ rmd + Σ w − need − (tax − taxBaseline) − (otherCharges − otherBaseline)`,
 *      where the baseline is the same assessment with no RMD and no withdrawal (wages pay it, and
 *      with it the tax on dividends, conversions and the rebalancing of contributions). Charges that
 *      exist without a withdrawal (IRMAA past 65, a spouse's marketplace premium, state tax on
 *      wages) are paid out of pay in the same way.
 *
 * `assessInto` writes the scratch of `PathState` (the per-account `gain` and `yields`, `taxIn`,
 * `pp`, `rothW`, `hsaW`), which therefore holds the last evaluation: the loop's record call is the
 * last one before the trades are applied. Nothing is allocated.
 *
 * `assessYear` is `assessInto` for the year's own candidates (the hook's and the record call), and
 * answers a repeat of the last evaluation from its result: the record call mostly repeats the last
 * amount the solver tried, and in an accumulation year without an RMD the baseline, the hook's first
 * call and the record call are one evaluation. A path-year so costs about two evaluations in place
 * of three, with the same bits. The scratch still holds that evaluation, as every other one clears
 * the memory of it (`ps.lastEval`).
 */

import { EngineInvariantError } from "./errors.js";
import { INCOME as INCOME_, IY as IY_ } from "./flows.js";
import { ASSESS_MAX_CALLS as ASSESS_MAX_CALLS_, type AssessFn, type Assessment } from "./hooks.js";
import { BONDS as BONDS_, STOCKS as STOCKS_ } from "./models/index.js";
import { TREATMENT as TREATMENT_ } from "./prepare.js";
import type { PathState } from "./state.js";
import { CH as CH_, CH_REC as CH_REC_, chargeOffset } from "./tax/charges/index.js";
import { HW as HW_, RB_REC as RB_REC_, RW as RW_, SO as SO_, TAX_OUT as TAX_OUT_, TI as TI_, TO as TO_, TY as TY_, TYI as TYI_, TY_REC as TY_REC_, accountDragOffset, taxOffset } from "./tax/layout.js";
import { planTradesFrom } from "./trades.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const INCOME = INCOME_, IY = IY_, ASSESS_MAX_CALLS = ASSESS_MAX_CALLS_, BONDS = BONDS_, STOCKS = STOCKS_,
  TREATMENT = TREATMENT_, CH = CH_, CH_REC = CH_REC_, HW = HW_, RB_REC = RB_REC_, RW = RW_, SO = SO_,
  TAX_OUT = TAX_OUT_, TI = TI_, TO = TO_, TY = TY_, TYI = TYI_, TY_REC = TY_REC_;

/** Slots of `PathState.carry`: tax state carried from one plan year to the next (engine-and-returns §3.9). */
export const CARRY = {
  /** Bill interest of taxable and cash accounts earned last year, taxed this year (C17 item 5). */
  BILL_INTEREST: 0,
  /** The capital loss carried into this year (`TO.LOSS_CARRY_OUT` of last year; `lossCarryIn` in year 0). */
  LOSS: 1,
  /** `TO.MAGI_IRMAA ÷ f` of the last two years (seams F3, C23), for IRMAA's look-back; before the plan, the returns entered. */
  MAGI_1: 2,
  MAGI_2: 3,
  /** The filing status of those two returns: 0 single, 1 joint. */
  STATUS_1: 4,
  STATUS_2: 5,
} as const;
export const CARRY_REC = 6;

/** Per-person scratch slots (seams F1), one record per column: person 0, person 1, the household. */
export const PP = {
  /** Gross wages less pre-tax and HSA employee contributions, at least 0. */
  WAGES: 0,
  /** The taxable part of pensions and annuities. */
  PENSION: 1,
  /** Pre-tax distributions: RMDs and withdrawals. */
  TRAD_DIST: 2,
  /** The period's Social Security benefits. */
  SS_GROSS: 3,
  /** Scheduled conversions out of the person's pre-tax accounts. */
  ROTH_CONV: 4,
  ROTH_TAXABLE: 5,
  HSA_TAXABLE: 6,
  PEN10_BASE: 7,
  PEN20_BASE: 8,
  /** The pre-tax part alone of `PEN10_BASE`: a penalized distribution earns no state retirement subtraction. Not summed into `TI`. */
  TRAD_PENALTY: 9,
} as const;
export const PP_REC = 10;
/** Columns of the per-person scratch: person 0, person 1 and the household (household streams). */
export const PP_COLUMNS = 3;
export const PP_HOUSEHOLD = 2;

const TAXABLE = TREATMENT.taxable;
const PRE_TAX = TREATMENT.pre_tax;
const ROTH = TREATMENT.roth;
const HSA = TREATMENT.hsa;

/**
 * The year's fixed part of the tax input, once a year after the flows of steps 1 to 3b (the loop
 * calls it): the per-person wages, pensions, benefits and conversions; in an accumulation year the
 * baseline assessment too.
 */
export function prepareAssessYear(ps: PathState): void {
  const run = ps.run;
  ps.hasLastEval = 0;
  const fixed = ps.pp;
  for (let k = 0; k < PP_COLUMNS * PP_REC; k++) fixed[k] = 0;
  const P = run.personCount;
  for (let i = 0; i < P; i++) {
    const wages = ps.grossWages[i]! - ps.preTaxDeferral[i]!;
    fixed[i * PP_REC + PP.WAGES] = wages > 0 ? wages : 0;
    fixed[i * PP_REC + PP.SS_GROSS] = ps.so[SO.BENEFIT + i]!;
  }
  // Pensions and annuities by recipient: the owner while alive, the survivor after (survivor share), the household column for a household stream.
  const inc = run.incomes;
  const amounts = ps.streamAmounts;
  for (let s = 0; s < inc.count; s++) {
    const x = amounts[s]!;
    if (x === 0 || inc.kind[s] !== INCOME.PENSION) continue;
    const owner = inc.person[s]!;
    const column = owner < 0 ? PP_HOUSEHOLD : ps.alive[owner] === 1 ? owner : 1 - owner;
    fixed[column * PP_REC + PP.PENSION] = fixed[column * PP_REC + PP.PENSION]! + x * inc.taxableShare[s]!;
  }
  const A = run.accountCount;
  for (let a = 0; a < A; a++) {
    const out = ps.convOut[a]!;
    if (out > 0) {
      const o = ps.owner[a]!;
      fixed[o * PP_REC + PP.ROTH_CONV] = fixed[o * PP_REC + PP.ROTH_CONV]! + out;
    }
  }
  if (ps.drawdown) {
    // 0, or in the first drawdown year the tax and charges its months before spending.startMonth pay themselves (engine-01).
    ps.taxBaseline = ps.preStartTax;
    ps.otherBaseline = ps.preStartCharges;
  } else {
    assessInto(ps, ps.zeroW, false, ps.baseline);
    ps.taxBaseline = ps.baseline.tax;
    ps.otherBaseline = ps.baseline.otherCharges;
    // Without an RMD this was the evaluation of "no withdrawal"; only its net differs, which a repeat works out anew.
    if (ps.rmdTotal === 0) rememberEval(ps, ps.zeroW, ps.baseline);
  }
}

/**
 * One assessment of the candidate `w` into `out`. `includeRmd` is false only for the accumulation
 * baseline (no RMD, no withdrawal). Writes the scratch of `ps` (module comment).
 */
export function assessInto(ps: PathState, w: Float64Array, includeRmd: boolean, out: Assessment): void {
  const run = ps.run;
  const tax = ps.tax;
  const A = run.accountCount;
  const P = run.personCount;
  const t = ps.t;
  const f = ps.f;
  ps.hasLastEval = 0;
  const year = ps.year;
  const treatment = run.treatment;
  const owner = ps.owner;
  const rmd = ps.rmd;
  // The slots a candidate adds to; the others are the year's (prepareAssessYear), the household
  // column holds pensions alone, and an account that is withdrawn from has an owner.
  const pp = ps.pp;
  for (let o = 0; o <= PP_REC; o += PP_REC) {
    pp[o + PP.TRAD_DIST] = 0;
    pp[o + PP.ROTH_TAXABLE] = 0;
    pp[o + PP.HSA_TAXABLE] = 0;
    pp[o + PP.PEN10_BASE] = 0;
    pp[o + PP.PEN20_BASE] = 0;
    pp[o + PP.TRAD_PENALTY] = 0;
  }
  const rothW = ps.rothW;
  const hsaW = ps.hsaW;
  rothW[0] = 0;
  rothW[1] = 0;
  hsaW[0] = 0;
  hsaW[1] = 0;

  let withdrawn = 0;
  let gains = 0;
  let dividends = 0;
  let qualified = 0;
  let interest = 0;
  let exempt = 0;
  const yields = ps.yields;
  for (let a = 0; a < A; a++) {
    const x = w[a]!;
    const r = includeRmd ? rmd[a]! : 0;
    withdrawn += x;
    const tr = treatment[a]!;
    if (tr === TAXABLE) {
      ps.netOut[a] = x + r + ps.convOut[a]! - ps.deposit[a]! - ps.convIn[a]!;
      previewTaxable(ps, a);
      const yo = a * TY_REC;
      gains += ps.gain[a]! + yields[yo + TY.GAIN_DISTRIBUTIONS]!;
      dividends += yields[yo + TY.DIVIDENDS]!;
      qualified += yields[yo + TY.QUALIFIED_DIVIDENDS]!;
      interest += yields[yo + TY.INTEREST]!;
      exempt += yields[yo + TY.TAX_EXEMPT_INTEREST]!;
    } else if (tr === PRE_TAX) {
      const o = owner[a]! * PP_REC;
      pp[o + PP.TRAD_DIST] = pp[o + PP.TRAD_DIST]! + x + r;
      // preTaxPenaltyBase(x, …) = x × the year's share (the record's function at one dollar, state.ts).
      if (x > 0) {
        const penalized = x * ps.preTaxShare[a]!;
        pp[o + PP.PEN10_BASE] = pp[o + PP.PEN10_BASE]! + penalized;
        pp[o + PP.TRAD_PENALTY] = pp[o + PP.TRAD_PENALTY]! + penalized;
      }
    } else if (tr === ROTH) {
      rothW[owner[a]!] = rothW[owner[a]!]! + x;
    } else if (tr === HSA) {
      hsaW[owner[a]!] = hsaW[owner[a]!]! + x;
    }
  }

  // Roth: the ordering on a scratch copy of the person's record (the real record changes only when the year is applied).
  const scratch = ps.rothScratch;
  for (let i = 0; i < 2; i++) {
    const amount = i < P ? rothW[i]! : 0;
    if (!(amount > 0)) continue;
    const so = i * RB_REC;
    for (let k = 0; k < RB_REC; k++) scratch[k] = ps.roth[so + k]!;
    tax.rothWithdraw(scratch, 0, rothW, ps.early, i, year, ps.rwScratch);
    pp[i * PP_REC + PP.ROTH_TAXABLE] = pp[i * PP_REC + PP.ROTH_TAXABLE]! + ps.rwScratch[RW.TAXABLE]!;
    pp[i * PP_REC + PP.PEN10_BASE] = pp[i * PP_REC + PP.PEN10_BASE]! + ps.rwScratch[RW.PENALTY_BASE]!;
  }

  // HSA: the year's qualified medical spending, shared in proportion to each person's withdrawal.
  const older = ps.medicareOwner;
  const olderW = older === 0 ? hsaW[0]! : older === 1 ? hsaW[1]! : 0;
  const medicare = ps.medicareMedical < olderW ? ps.medicareMedical : olderW;
  const hsaLeft = hsaW[0]! + hsaW[1]! - medicare;
  for (let i = 0; i < 2; i++) {
    const amount = hsaW[i]!;
    if (!(amount > 0)) continue;
    const first = i === older ? medicare : 0;
    ps.hsaQualified[i] = hsaLeft > 0 ? first + (ps.qualifiedMedical * (amount - first)) / hsaLeft : first;
    tax.hsaWithdraw(hsaW, ps.hsaQualified, ps.early65, i, ps.hwScratch);
    pp[i * PP_REC + PP.HSA_TAXABLE] = pp[i * PP_REC + PP.HSA_TAXABLE]! + ps.hwScratch[HW.TAXABLE]!;
    pp[i * PP_REC + PP.PEN20_BASE] = pp[i * PP_REC + PP.PEN20_BASE]! + ps.hwScratch[HW.PENALTY_BASE]!;
  }

  // The tax input (seams §2.6): every slot written, the per-person columns summed.
  // Written out: the record is filled twice a path-year.
  const ti = ps.taxIn;
  ti[TI.WAGES] = pp[PP.WAGES]! + pp[PP_REC + PP.WAGES]! + pp[2 * PP_REC + PP.WAGES]!;
  ti[TI.PENSION] = pp[PP.PENSION]! + pp[PP_REC + PP.PENSION]! + pp[2 * PP_REC + PP.PENSION]!;
  ti[TI.TRAD_DIST] = pp[PP.TRAD_DIST]! + pp[PP_REC + PP.TRAD_DIST]! + pp[2 * PP_REC + PP.TRAD_DIST]!;
  ti[TI.SS_GROSS] = pp[PP.SS_GROSS]! + pp[PP_REC + PP.SS_GROSS]! + pp[2 * PP_REC + PP.SS_GROSS]!;
  ti[TI.ROTH_CONV] = pp[PP.ROTH_CONV]! + pp[PP_REC + PP.ROTH_CONV]! + pp[2 * PP_REC + PP.ROTH_CONV]!;
  ti[TI.ROTH_TAXABLE] = pp[PP.ROTH_TAXABLE]! + pp[PP_REC + PP.ROTH_TAXABLE]! + pp[2 * PP_REC + PP.ROTH_TAXABLE]!;
  ti[TI.HSA_TAXABLE] = pp[PP.HSA_TAXABLE]! + pp[PP_REC + PP.HSA_TAXABLE]! + pp[2 * PP_REC + PP.HSA_TAXABLE]!;
  ti[TI.PEN10_BASE] = pp[PP.PEN10_BASE]! + pp[PP_REC + PP.PEN10_BASE]! + pp[2 * PP_REC + PP.PEN10_BASE]!;
  ti[TI.PEN20_BASE] = pp[PP.PEN20_BASE]! + pp[PP_REC + PP.PEN20_BASE]! + pp[2 * PP_REC + PP.PEN20_BASE]!;
  ti[TI.ST_GAIN] = 0;
  ti[TI.NII_OTHER] = 0;
  ti[TI.ADJUSTMENTS] = 0;
  ti[TI.RESERVED0] = 0;
  ti[TI.RESERVED0 + 1] = 0;
  const iy = ps.iy;
  ti[TI.INTEREST] = ps.carry[CARRY.BILL_INTEREST]! + interest;
  ti[TI.TAX_EXEMPT_INTEREST] = exempt;
  ti[TI.ORD_DIV] = dividends;
  ti[TI.QUAL_DIV] = qualified;
  ti[TI.LT_GAIN] = gains;
  ti[TI.LOSS_CARRY_IN] = ps.carry[CARRY.LOSS]!;
  ti[TI.RENTAL] = iy[IY.RENTAL]!;
  ti[TI.OTHER_ORD] = iy[IY.OTHER_ORD]!;
  ti[TI.N_AGED] = ps.nAged;
  ti[TI.YEAR_FRACTION] = f;
  tax.federalTaxInto(ps.taxTable, taxOffset(t, ps.status), ti, out.taxResult);

  const ch = out.charges;
  tax.chargesInto(run.charges.law, ps.chargeTable, chargeOffset(t), ps.chargeIn, pp, out.taxResult, ti, ch);

  const total = out.taxResult[TO.TOTAL]!;
  const other = ch[CH.TOTAL]!;
  out.tax = total;
  out.otherCharges = other;
  out.cliffRoom = ch[CH.CLIFF_ROOM]!;
  netInto(ps, withdrawn, out);
}

/** The net cash of an assessment whose tax and charges are known (module comment, item 5). Small enough for V8 to inline, so `withdrawn` is not boxed. */
function netInto(ps: PathState, withdrawn: number, out: Assessment): void {
  const total = out.tax;
  const other = out.otherCharges;
  out.net = ps.drawdown
    ? ps.cashIncome + ps.rmdTotal + withdrawn - ps.employeeTotal - ps.payrollTotal - ps.need - (total - ps.taxBaseline) - (other - ps.otherBaseline) - ps.preStartCash
    : ps.rmdTotal + withdrawn - ps.need - (total - ps.taxBaseline) - (other - ps.otherBaseline);
}

/** The evaluation of `w` just made into `out` is the one a repeat may be answered from. */
function rememberEval(ps: PathState, w: Float64Array, out: Assessment): void {
  const last = ps.lastEvalW;
  for (let a = 0; a < last.length; a++) last[a] = w[a]!;
  ps.lastEval = out;
  ps.hasLastEval = 1;
}

/**
 * The year's record call: `assessYear` into `ps.record`. When it repeats the last evaluation, that
 * result itself becomes the record (`ps.record` then names the hook's probe or the baseline, which
 * nothing writes before the next year's first evaluation), so it is not copied.
 */
export function assessRecord(ps: PathState, w: Float64Array): void {
  const lastW = ps.lastEvalW;
  let same = ps.hasLastEval === 1;
  let withdrawn = 0;
  for (let a = 0; a < lastW.length; a++) {
    const x = w[a]!;
    withdrawn += x;
    if (x !== lastW[a]!) same = false;
  }
  if (!same) {
    assessInto(ps, w, true, ps.record);
    rememberEval(ps, w, ps.record);
    return;
  }
  ps.record = ps.lastEval;
  netInto(ps, withdrawn, ps.record);
}

/** `assessInto(ps, w, true, out)`, answered from the last evaluation when that was of the same `w` (module comment). */
export function assessYear(ps: PathState, w: Float64Array, out: Assessment): void {
  const lastW = ps.lastEvalW;
  const A = lastW.length;
  let same = ps.hasLastEval === 1;
  let withdrawn = 0;
  for (let a = 0; a < A; a++) {
    const x = w[a]!;
    withdrawn += x;
    if (x !== lastW[a]!) same = false;
  }
  if (!same) {
    assessInto(ps, w, true, out);
    rememberEval(ps, w, out);
    return;
  }
  const last = ps.lastEval;
  if (last !== out) {
    const r = last.taxResult;
    const ch = last.charges;
    for (let k = 0; k < TAX_OUT; k++) out.taxResult[k] = r[k]!;
    for (let k = 0; k < CH_REC; k++) out.charges[k] = ch[k]!;
    out.tax = last.tax;
    out.otherCharges = last.otherCharges;
    out.cliffRoom = last.cliffRoom;
    ps.lastEval = out;
  }
  netInto(ps, withdrawn, out);
}

/**
 * A taxable account's previewed trade for the flow `ps.netOut[a]` (`planTradesFrom`, apply =
 * false): the gain it realizes into `ps.gain[a]` and, on the post-trade balances and basis, the
 * period's yields into `ps.yields` (`TY` at `a × TY_REC`). The yields' inputs go through the `TYI`
 * record `ps.tyIn`, so no double crosses the call into the tax area.
 */
function previewTaxable(ps: PathState, a: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const t = ps.t;
  const bal = ps.bal;
  const basis = ps.basis;
  const trade = ps.trade;
  const off = a * 3;
  planTradesFrom(bal, basis, off, run.weights, (t * A + a) * 3, ps.netOut, a, run.tradeMode, true, false, trade);
  // The basis after the previewed trade (planTrades' arithmetic).
  const bS = bal[off + STOCKS]!;
  const sS = trade.sell[STOCKS]!;
  let stockBasis = basis[off + STOCKS]!;
  if (bS > 0 && sS > 0) stockBasis = sS >= bS ? 0 : stockBasis - (sS * stockBasis) / bS;
  stockBasis += trade.buy[STOCKS]!;
  const bB = bal[off + BONDS]!;
  const sB = trade.sell[BONDS]!;
  let bondBasis = basis[off + BONDS]!;
  if (bB > 0 && sB > 0) bondBasis = sB >= bB ? 0 : bondBasis - (sB * bondBasis) / bB;
  bondBasis += trade.buy[BONDS]!;
  // taxableYieldsInto reads its inputs from the TYI record and writes the account's TY record.
  const x = ps.tyIn;
  x[TYI.BILL_REF] = ps.billRef;
  x[TYI.YEAR_FRACTION] = ps.f;
  x[TYI.STOCK] = trade.post[STOCKS]!;
  x[TYI.BOND] = trade.post[BONDS]!;
  x[TYI.STOCK_BASIS] = stockBasis;
  x[TYI.BOND_BASIS] = bondBasis;
  ps.tax.taxableYieldsInto(run.accountDrag, accountDragOffset(t, a, A), x, 0, ps.yields, a * TY_REC);
  ps.gain[a] = trade.realizedGain;
}

/**
 * The `assess` handed to the withdrawal hook: counts the year's calls (`ps.calls`, reset by the
 * loop) and raises `EngineInvariantError("assess_calls")` on call `ASSESS_MAX_CALLS + 1`. Created
 * once per thread.
 */
export function createAssessFn(ps: PathState): AssessFn {
  return (w: Float64Array, out: Assessment): void => {
    ps.calls += 1;
    if (ps.calls > ASSESS_MAX_CALLS) {
      throw new EngineInvariantError("assess_calls", `a withdrawal hook may call assess at most ${ASSESS_MAX_CALLS} times a year (plan year ${ps.t}, path ${ps.pathIndex})`);
    }
    assessYear(ps, w, out);
  };
}

