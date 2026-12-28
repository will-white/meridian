/**
 * Slot layouts of the charges' typed-array records (docs/design/phase-5/charges.md §3.2 to §3.4):
 * IRMAA, the marketplace premium with its tax credit, and state income tax. As in `../layout.ts`,
 * records hold dollars, fractions, months or counts, and the hot-path functions read and write
 * these slots and allocate nothing.
 */

/** Slots of one plan year of the per-path charge table, `Float64Array(years × CT_REC)` at `chargeOffset(t)`. */
export const CT = {
  /** Part B surcharge per person-month, tiers 1 to 5 (0 when IRMAA is switched off). */
  IRMAA_B: 0,
  /** Part D surcharge per person-month, tiers 1 to 5 (0 when IRMAA is switched off). */
  IRMAA_D: 5,
  /** The five income thresholds of a single return; filled whether IRMAA is on or off. */
  THR_SINGLE: 10,
  /** The five income thresholds of a joint return. */
  THR_JOINT: 15,
  /** Poverty guideline of the coverage year: one person, and each additional person. */
  FPL_ONE: 20,
  FPL_EACH: 21,
  /** Price level × (1 + real healthcare growth)^t: today's marketplace quote to the year's premium. */
  PREMIUM_FACTOR: 22,
  /** 23 to 31 reserved. */
  RESERVED0: 23,
} as const;
export const CT_REC = 32;
export const IRMAA_TIERS = 5;

/** Offset of plan year `yearIndex` in the per-path charge table. */
export function chargeOffset(yearIndex: number): number {
  return yearIndex * CT_REC;
}

/** The year's inputs, `Float64Array(CI_REC)`; a slot ending in `_0` is person 0's, person 1's follows it. */
export const CI = {
  /** Age attained at year end. */
  AGE_0: 0,
  AGE_1: 1,
  /** 1 while alive (the whole year of death included), else 0. */
  ALIVE_0: 2,
  ALIVE_1: 3,
  /** The period's IRMAA surcharges, dollars (written by `irmaaYearFrom`). */
  IRMAA_B_0: 4,
  IRMAA_B_1: 5,
  IRMAA_D_0: 6,
  IRMAA_D_1: 7,
  /** Months of the period with marketplace cover: both, only person 0, only person 1. */
  MKT_BOTH: 8,
  MKT_ONLY_0: 9,
  MKT_ONLY_1: 10,
  /** Benchmark and enrolled premiums, dollars a month at this year's prices (written by `marketplaceYearInto`). */
  BENCH_0: 11,
  BENCH_1: 12,
  ENROLLED_0: 13,
  ENROLLED_1: 14,
  /** Tax family size. */
  HOUSEHOLD: 15,
  /** 0 single, 1 joint. */
  STATUS: 16,
  /** The year fraction f; outside (0, 1) a full year. */
  FRACTION: 17,
  /** 0 to 5 (written by `irmaaYearFrom`). */
  IRMAA_TIER: 18,
  /** Months of the period on Medicare Part B and, 0 for a person without it, on Part D: read by `irmaaYearFrom`. */
  MONTHS_B_0: 19,
  MONTHS_B_1: 20,
  MONTHS_D_0: 21,
  MONTHS_D_1: 22,
  /** 23 reserved. */
  RESERVED0: 23,
} as const;
export const CI_REC = 24;

/** The result, `Float64Array(CH_REC)`: the period's dollars, except where a slot says annual. */
export const CH = {
  /** IRMAA + PREMIUM − CREDIT + STATE_TAX. */
  TOTAL: 0,
  IRMAA_B_0: 1,
  IRMAA_B_1: 2,
  IRMAA_D_0: 3,
  IRMAA_D_1: 4,
  /** The full premium of the plans bought. */
  PREMIUM: 5,
  /** The premium tax credit, at least 0; subtracted. */
  CREDIT: 6,
  STATE_TAX: 7,
  /** Annual MAGI left below the 400% limit, negative above it; `CLIFF_NONE` when no credit is at stake. */
  CLIFF_ROOM: 8,
  /** Annual MAGI ÷ poverty guideline; 0 in a year without cover. */
  FPL_RATIO: 9,
  /** The applicable percentage as a fraction; 0 when no credit is allowed. */
  APPLICABLE_RATE: 10,
  /** Annual: the household's expected contribution; 0 when no credit is allowed. */
  CONTRIBUTION: 11,
  /** Colorado: federal taxable income, the additions, both subtractions, and what is taxed. */
  STATE_BASE: 12,
  STATE_ADDITIONS: 13,
  STATE_SUB_SS: 14,
  STATE_SUB_RETIREMENT: 15,
  STATE_TAXABLE: 16,
  /**
   * Annual AGI left below the state's two income steps, negative above; `CLIFF_NONE` when crossing
   * one costs nothing. Colorado: the full Social Security subtraction from 55 to 64, and the
   * addback of the standard deduction.
   */
  STATE_SS_ROOM: 17,
  STATE_ADDBACK_ROOM: 18,
  /** Annual MAGI above the poverty guideline, negative below it, where the credit is lost; `CLIFF_NONE` in a year without cover. */
  POVERTY_ROOM: 19,
  /** 20 to 23 reserved. */
  RESERVED0: 20,
} as const;
export const CH_REC = 24;

/** A room slot of `CH` when no credit is at stake: finite, because an infinity gives NaN in false position. */
export const CLIFF_NONE = 1e15;

/**
 * Slots of the loop's own records the charges read. They are repeated here because assess.ts and
 * state.ts import the tax area; `layout.test.ts` asserts that they equal `PP` and `CARRY`.
 */
export const CPP = {
  PENSION: 1,
  TRAD_DIST: 2,
  SS_GROSS: 3,
  ROTH_CONV: 4,
  /** The pre-tax part alone of the 10% base (`PP.TRAD_PENALTY`). */
  TRAD_PENALTY: 9,
  /** Slots per column; column 2 is the household. */
  REC: 10,
  HOUSEHOLD_COLUMN: 2,
} as const;
export const CARRY_MAGI_2 = 3;
/** `CARRY.STATUS_2`, the filing status of the return of two years before (charges.md §2.3). */
export const CARRY_STATUS_2 = 5;

/** Slots of `ChargeLaw.params`: the run's figures that do not change from year to year. */
export const LP = {
  /** 1 or 0. */
  ACA_ON: 0,
  STATE_ON: 1,
  /** The income limit of the credit as a multiple of the guideline, and 1 when the rule set has one. */
  CLIFF_RATIO: 2,
  HAS_CLIFF: 3,
  /** Colorado (co.ts). */
  CO_FROM_AGE: 4,
  CO_CAP: 5,
  CO_FULL_AGE: 6,
  CO_FULL_CAP: 7,
  CO_SS_AGI_SINGLE: 8,
  CO_SS_AGI_JOINT: 9,
  CO_CONVERSIONS: 10,
  CO_ADDBACK_AGI: 11,
  CO_KEEP_SINGLE: 12,
  CO_KEEP_JOINT: 13,
  /** The share of tax-exempt interest that comes from the state's own bonds: 0, the engine does not know it. */
  CO_IN_STATE_MUNI: 14,
  /** `CLIFF_NONE`, read from here: a module constant chosen against a computed double boxes the double. */
  CLIFF_NONE: 15,
} as const;
export const LP_REC = 16;

/** One applicable-percentage band in `ChargeLaw.acaBands`: ratios and rates as fractions. */
export const ACA_BANDS = 6;
export const BAND = { FROM: 0, TO: 1, START: 2, END: 3 } as const;
export const BAND_REC = 4;

/**
 * State brackets a year: `STATE_REC` slots in `ChargeLaw.stateThresholds` and `stateRates`, the last
 * one the end of the top bracket. Unused ones start at `NO_BRACKET` with rate 0.
 */
export const STATE_BRACKETS = 8;
export const STATE_REC = STATE_BRACKETS + 1;
export const NO_BRACKET = 1e15;
