/**
 * Medicare's income-related surcharges (charges.md §4; CMS fact sheets for 2026 and 2027).
 *
 * The income and the filing status are those of the return of two years before, so the joint table
 * still serves in the second year after a death. The first four thresholds are "greater than", the
 * top one "greater than or equal to". Married filing separately and an SSA-44 appeal are not
 * modelled.
 */

import { CARRY_MAGI_2 as CARRY_MAGI_2_, CARRY_STATUS_2 as CARRY_STATUS_2_, CI as CI_, CT as CT_, IRMAA_TIERS as IRMAA_TIERS_ } from "./layout.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const CARRY_MAGI_2 = CARRY_MAGI_2_, CARRY_STATUS_2 = CARRY_STATUS_2_, CI = CI_, CT = CT_, IRMAA_TIERS = IRMAA_TIERS_;

/**
 * The year's tier (`CI.IRMAA_TIER`) and surcharges (`CI.IRMAA_B_*`, `CI.IRMAA_D_*`) from
 * `CARRY.MAGI_2`, already annual, and `CARRY.STATUS_2`. Reads the months of `CI.MONTHS_*`, which
 * lie inside the period, so a partial first year needs no fraction. A year without a known return
 * carries an income of 0 and gives tier 0. `off` is `chargeOffset(t)`. Allocates nothing.
 */
export function irmaaYearFrom(table: Float64Array, off: number, carry: Float64Array, ci: Float64Array): void {
  const magi = carry[CARRY_MAGI_2]!;
  const thr = off + (carry[CARRY_STATUS_2]! === 1 ? CT.THR_JOINT : CT.THR_SINGLE);
  let tier = 0;
  for (let k = 0; k < IRMAA_TIERS - 1; k++) tier += magi > table[thr + k]! ? 1 : 0;
  tier += magi >= table[thr + IRMAA_TIERS - 1]! ? 1 : 0;
  // Tier 0 has no slot: tier 1's amounts are read and multiplied by 0.
  const some = tier > 0 ? 1 : 0;
  const at = off + tier - some;
  const b = some * table[at + CT.IRMAA_B]!;
  const d = some * table[at + CT.IRMAA_D]!;
  ci[CI.IRMAA_TIER] = tier;
  ci[CI.IRMAA_B_0] = ci[CI.MONTHS_B_0]! * b;
  ci[CI.IRMAA_B_1] = ci[CI.MONTHS_B_1]! * b;
  ci[CI.IRMAA_D_0] = ci[CI.MONTHS_D_0]! * d;
  ci[CI.IRMAA_D_1] = ci[CI.MONTHS_D_1]! * d;
}
