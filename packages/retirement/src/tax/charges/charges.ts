/**
 * The year's charges beside federal tax (charges.md §2.2, §3): IRMAA, known before the withdrawal
 * is solved, the marketplace premium less its credit, and state income tax. The last two depend on
 * the candidate withdrawal, so `chargesInto` runs in every assessment.
 */

import { marketplaceInto } from "./aca.js";
import { coloradoInto } from "./co.js";
import type { ChargeLaw } from "./compile.js";
import { CH as CH_, CI as CI_ } from "./layout.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const CH = CH_, CI = CI_;

/**
 * Credit, state tax and total into a `CH` record. `table` is the path's charge table, `off`
 * `chargeOffset(t)`; `ci` the year's inputs; `pp` the per-person columns of assess.ts; `to` and
 * `ti` the federal result and inputs of the same assessment. The period's dollars. Pure apart from
 * `out`, never throws on finite inputs, allocates nothing.
 */
export function chargesInto(
  law: ChargeLaw,
  table: Float64Array,
  off: number,
  ci: Float64Array,
  pp: Float64Array,
  to: Float64Array,
  ti: Float64Array,
  out: Float64Array,
): void {
  marketplaceInto(law, table, off, ci, to, out);
  coloradoInto(law, off, ci, pp, to, ti, out);
  let irmaa = 0;
  for (let k = 0; k < 4; k++) {
    const x = ci[CI.IRMAA_B_0 + k]!;
    out[CH.IRMAA_B_0 + k] = x;
    irmaa += x;
  }
  out[CH.TOTAL] = irmaa + (out[CH.PREMIUM]! - out[CH.CREDIT]!) + out[CH.STATE_TAX]!;
}
