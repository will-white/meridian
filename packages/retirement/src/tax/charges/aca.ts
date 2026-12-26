/**
 * The marketplace premium and its tax credit (charges.md §5; IRC § 36B as the IRS describes it).
 *
 * Differences from Form 8962, for the rules view: the ratio to the poverty guideline is not cut to
 * a whole percent (that would put a staircase of small jumps into the year's cash). Below the
 * guideline there is no credit and the full premium is charged; Medicaid is not modelled. There is
 * no repayment cap after 2025, so settling the credit on the year's actual income is exact.
 */

import { TO as TO_ } from "../layout.js";
import type { ChargeLaw } from "./compile.js";
import { ACA_BANDS as ACA_BANDS_, BAND as BAND_, BAND_REC as BAND_REC_, CH as CH_, CI as CI_, CT as CT_, CT_REC as CT_REC_, LP as LP_ } from "./layout.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const TO = TO_, ACA_BANDS = ACA_BANDS_, BAND = BAND_, BAND_REC = BAND_REC_, CH = CH_, CI = CI_, CT = CT_,
  CT_REC = CT_REC_, LP = LP_;

/**
 * Both people's benchmark and enrolled premiums a month at the year's prices into `CI.BENCH_*` and
 * `CI.ENROLLED_*`: the quote × the age curve's step from the quoted age to the year's rating age
 * (both in `law.quotes`) × `CT.PREMIUM_FACTOR`. Allocates nothing.
 */
export function marketplaceYearInto(law: ChargeLaw, table: Float64Array, off: number, ci: Float64Array): void {
  const factor = table[off + CT.PREMIUM_FACTOR]!;
  const q = ((off / CT_REC) | 0) * 4;
  for (let k = 0; k < 4; k++) ci[CI.BENCH_0 + k] = law.quotes[q + k]! * factor;
}

/**
 * The period's premium and credit, and the annual figures behind them, into the `CH` slots from
 * `PREMIUM` to `CONTRIBUTION`, and `POVERTY_ROOM`. `off` is `chargeOffset(t)`. A year without cover, which is most of a
 * plan, writes its zeros and stops: every assessment comes through here. Allocates nothing.
 */
export function marketplaceInto(law: ChargeLaw, table: Float64Array, off: number, ci: Float64Array, to: Float64Array, out: Float64Array): void {
  const p = law.params;
  const both = ci[CI.MKT_BOTH]!;
  const only0 = ci[CI.MKT_ONLY_0]!;
  const only1 = ci[CI.MKT_ONLY_1]!;
  const none = p[LP.CLIFF_NONE]!;
  if (p[LP.ACA_ON]! === 0 || both + only0 + only1 === 0) {
    for (let k = CH.PREMIUM; k <= CH.CREDIT; k++) out[k] = 0;
    out[CH.CLIFF_ROOM] = none;
    out[CH.POVERTY_ROOM] = none;
    for (let k = CH.FPL_RATIO; k <= CH.CONTRIBUTION; k++) out[k] = 0;
    return;
  }
  const f0 = ci[CI.FRACTION]!;
  const f = f0 > 0 && f0 < 1 ? f0 : 1;
  const magi = to[TO.MAGI_ACA]! / f;
  const fpl = table[off + CT.FPL_ONE]! + table[off + CT.FPL_EACH]! * (ci[CI.HOUSEHOLD]! - 1);
  // Prices that fall far enough round the guideline to 0: the ratio is then 0, never 0 ÷ 0.
  const quotient = magi / fpl;
  const ratio = fpl > 0 ? quotient : 0;
  const limit = p[LP.CLIFF_RATIO]! * fpl;
  const hasCliff = p[LP.HAS_CLIFF]!;

  // The band is the last one that starts at or below the ratio; past its end the end rate holds.
  const bands = law.acaBands;
  const b0 = ((off / CT_REC) | 0) * ACA_BANDS * BAND_REC;
  let band = 0;
  for (let k = 1; k < ACA_BANDS; k++) band += ratio >= bands[b0 + k * BAND_REC + BAND.FROM]! ? 1 : 0;
  const b = b0 + band * BAND_REC;
  const from = bands[b + BAND.FROM]!;
  const start = bands[b + BAND.START]!;
  const share = Math.min(1, (ratio - from) / (bands[b + BAND.TO]! - from));
  const bandRate = start + (bands[b + BAND.END]! - start) * share;

  const allowed = magi >= fpl && (hasCliff === 0 || magi <= limit) ? 1 : 0;
  const rate = allowed * bandRate;
  const contribution = rate * magi;
  const monthly = contribution / 12;
  const bench0 = ci[CI.BENCH_0]!;
  const bench1 = ci[CI.BENCH_1]!;
  const enrolled0 = ci[CI.ENROLLED_0]!;
  const enrolled1 = ci[CI.ENROLLED_1]!;
  const credit =
    both * Math.max(0, Math.min(enrolled0 + enrolled1, bench0 + bench1 - monthly)) +
    only0 * Math.max(0, Math.min(enrolled0, bench0 - monthly)) +
    only1 * Math.max(0, Math.min(enrolled1, bench1 - monthly));
  const room = limit - magi;
  out[CH.PREMIUM] = both * (enrolled0 + enrolled1) + only0 * enrolled0 + only1 * enrolled1;
  out[CH.CREDIT] = allowed * credit;
  out[CH.CLIFF_ROOM] = hasCliff === 1 ? room : none;
  out[CH.POVERTY_ROOM] = magi - fpl;
  out[CH.FPL_RATIO] = ratio;
  out[CH.APPLICABLE_RATE] = rate;
  out[CH.CONTRIBUTION] = contribution;
}
