/**
 * Compile the charges of a run and fill the per-path table (charges.md §3, §4.2, §5.1, §8).
 *
 * `compileChargeLaw` runs once per run. Figures that do not depend on prices (applicable
 * percentages, state schedules, caps, the age curve's steps) are flattened by plan year; the last
 * published ones hold for later years. `fillChargeTables` runs once per path and indexes the rest
 * from the last published year `L` with the path's own price factor `F(y)` (`PR.CPI_FACTOR`, 1
 * through `L`):
 *
 * - IRMAA thresholds, single: nearest(base, F, 1,000); joint: twice the single one, and 1.5 times
 *   at the top tier, which is frozen through 2027;
 * - IRMAA surcharges: nearest(base, F × (1 + g)^(y − L), 0.10), g the real healthcare growth;
 * - poverty guidelines: nearest(base, F, 10).
 */

import { PR as PR_, PROG_REC as PROG_REC_ } from "../layout.js";
import { TaxDataError } from "../taxData.js";
import { type AcaRuleSetId, type ChargeData, CURVE_FIRST_AGE as CURVE_FIRST_AGE_, CURVE_LAST_AGE as CURVE_LAST_AGE_, type Guideline, entryForYear } from "./chargeData.js";
import { ACA_BANDS as ACA_BANDS_, BAND as BAND_, BAND_REC as BAND_REC_, CLIFF_NONE as CLIFF_NONE_, CT as CT_, CT_REC as CT_REC_, IRMAA_TIERS as IRMAA_TIERS_, LP as LP_, LP_REC as LP_REC_, STATE_REC as STATE_REC_ } from "./layout.js";
import { STATE_NONE as STATE_NONE_, stateModule } from "./state.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const PR = PR_, PROG_REC = PROG_REC_, CURVE_FIRST_AGE = CURVE_FIRST_AGE_, CURVE_LAST_AGE = CURVE_LAST_AGE_,
  ACA_BANDS = ACA_BANDS_, BAND = BAND_, BAND_REC = BAND_REC_, CLIFF_NONE = CLIFF_NONE_, CT = CT_, CT_REC = CT_REC_,
  IRMAA_TIERS = IRMAA_TIERS_, LP = LP_, LP_REC = LP_REC_, STATE_REC = STATE_REC_, STATE_NONE = STATE_NONE_;

/** The run settings' `charges` block (charges.md §9.2). */
export interface ChargeSettings {
  readonly irmaa: boolean;
  readonly aca: "off" | AcaRuleSetId;
  readonly stateTax: boolean;
  readonly stateRuleSet: string;
  readonly taborRateCutBp: number;
}

/** A person's marketplace quote, dollars a month at today's prices for a stated rating age. */
export interface MarketplaceQuote {
  readonly benchmarkMonthly: number;
  readonly enrolledMonthly: number;
  readonly quotedAtAge: number;
}

export interface CompileChargeLawOptions {
  /** Calendar year of plan year 0. */
  readonly startYear: number;
  readonly years: number;
  /** Two-letter code of the household's state. */
  readonly state: string;
  readonly charges: ChargeSettings;
  /** The first person's `healthcare.realGrowthBp`: surcharges and marketplace premiums outgrow prices by it. */
  readonly realGrowthBp: number;
  /** One or two people, in order. */
  readonly people: ReadonlyArray<{ readonly birthYear: number; readonly marketplace?: MarketplaceQuote | undefined }>;
}

/** A run's charges, flattened (charges.md decision C12). Treat every array as read-only. */
export interface ChargeLaw {
  readonly startYear: number;
  readonly years: number;
  /** 0 no module, 1 Colorado (state.ts). */
  readonly stateKind: number;
  /** `LP` slots. */
  readonly params: Float64Array;
  /** years × ACA_BANDS × BAND_REC. */
  readonly acaBands: Float64Array;
  /** years × STATE_REC each. */
  readonly stateThresholds: Float64Array;
  readonly stateRates: Float64Array;
  /** years × 4: benchmark of person 0 and 1, enrolled of person 0 and 1, at the year's rating ages and today's prices. */
  readonly quotes: Float64Array;
  /** years × CT_REC: the published amount each table slot starts from. */
  readonly tableBase: Float64Array;
  /** 1 for a plan year after the last published one. */
  readonly indexed: Uint8Array;
  /** (1 + g)^(y − L) after the last published year `L`; 1 through `L`. */
  readonly surchargeGrowth: Float64Array;
  /** (1 + g)^t. */
  readonly premiumGrowth: Float64Array;
  /** Rounding: the threshold step, steps a dollar of surcharge, the joint share of the top tier, the guideline step. */
  readonly rounding: Float64Array;
  /** 1 or 0: whether the surcharges are charged (the thresholds are filled either way). */
  readonly irmaaOn: number;
}

const ROUND = { THRESHOLD: 0, SURCHARGE_PER_DOLLAR: 1, TOP_JOINT: 2, POVERTY: 3 } as const;
const MAX_YEARS = 200;

/** The age attained in the year before the coverage year (the age on 1 January), within the curve. */
export function ratingAge(birthYear: number, year: number): number {
  return Math.min(CURVE_LAST_AGE, Math.max(CURVE_FIRST_AGE, year - 1 - birthYear));
}

/** The guidelines of a coverage year. Alaska and Hawaii have figures of their own; a missing one is refused. */
function guideline(data: ChargeData, state: string, year: number, needed: boolean): Guideline {
  const table = data.aca.povertyByCoverageYear;
  const entry = entryForYear(table, year);
  if (state !== "AK" && state !== "HI") return entry.contiguous;
  const own = entry[state];
  if (own) return own;
  if (needed) throw new TaxDataError("tax_data_invalid", `tax/aca.json: no poverty guideline of ${state} for coverage year ${year}`);
  // Nobody has marketplace cover in this run, so the slot is never read.
  return entry.contiguous;
}

/**
 * The run's charges. Throws `TaxDataError("unknown_rule_set")` for a rule set the state's module
 * lacks and `TaxDataError("tax_data_invalid")` when a run with a marketplace quote needs a
 * guideline the data does not hold; a malformed option is a caller fault and throws `RangeError`.
 * A state without a module gives `stateKind` 0 and a tax of 0, which the caller must report as not
 * modelled.
 */
export function compileChargeLaw(data: ChargeData, o: CompileChargeLawOptions): ChargeLaw {
  const { startYear, years, charges } = o;
  const L = data.lastPublishedYear;
  if (!Number.isInteger(startYear) || startYear < data.firstTaxYear) throw new RangeError(`startYear must be an integer year from ${data.firstTaxYear}, got ${startYear}`);
  if (!Number.isInteger(years) || years < 1 || years > MAX_YEARS) throw new RangeError(`years must be an integer from 1 to ${MAX_YEARS}, got ${years}`);
  if (!Number.isInteger(charges.taborRateCutBp) || charges.taborRateCutBp < 0) throw new RangeError("taborRateCutBp must be an integer of at least 0");
  if (!Number.isFinite(o.realGrowthBp) || o.realGrowthBp <= -10000) throw new RangeError("realGrowthBp must be above -10000");
  if (o.people.length < 1 || o.people.length > 2) throw new RangeError("one or two people are needed");

  const params = new Float64Array(LP_REC);
  const acaOn = charges.aca !== "off";
  const aca = data.aca.ruleSets[charges.aca === "off" ? "current_law" : charges.aca];
  params[LP.ACA_ON] = acaOn ? 1 : 0;
  params[LP.HAS_CLIFF] = aca.cliffRatioBp === undefined ? 0 : 1;
  params[LP.CLIFF_NONE] = CLIFF_NONE;
  params[LP.CLIFF_RATIO] = (aca.cliffRatioBp ?? 0) / 10000;

  const module = charges.stateTax ? stateModule(o.state) : undefined;
  params[LP.STATE_ON] = module ? 1 : 0;
  const state = module?.compile(data, charges.stateRuleSet, { startYear, years, taborRateCutBp: charges.taborRateCutBp }, params) ?? {
    thresholds: new Float64Array(years * STATE_REC),
    rates: new Float64Array(years * STATE_REC),
  };

  const acaBands = new Float64Array(years * ACA_BANDS * BAND_REC);
  const quotes = new Float64Array(years * 4);
  const tableBase = new Float64Array(years * CT_REC);
  const indexed = new Uint8Array(years);
  const surchargeGrowth = new Float64Array(years);
  const premiumGrowth = new Float64Array(years);
  const curve = data.aca.ageCurve;
  o.people.forEach((p, i) => {
    const q = p.marketplace;
    if (!q) return;
    const at = curve[q.quotedAtAge];
    if (at === undefined) throw new RangeError(`quotedAtAge must be from ${CURVE_FIRST_AGE} to ${CURVE_LAST_AGE}, got ${q.quotedAtAge}`);
    for (let t = 0; t < years; t++) {
      const step = curve[ratingAge(p.birthYear, startYear + t)]!;
      quotes[t * 4 + i] = (q.benchmarkMonthly * step) / at;
      quotes[t * 4 + 2 + i] = (q.enrolledMonthly * step) / at;
    }
  });
  const quoted = acaOn && o.people.some((p) => p.marketplace !== undefined);
  const g = 1 + o.realGrowthBp / 10000;
  let real = 1;
  for (let y = L + 1; y < startYear; y++) real *= g;
  let premium = 1;
  for (let t = 0; t < years; t++) {
    const year = startYear + t;
    if (year > L) {
      indexed[t] = 1;
      real *= g;
    }
    surchargeGrowth[t] = real;
    premiumGrowth[t] = premium;
    premium *= g;

    const bands = entryForYear(aca.bandsByYear, year);
    for (let k = 0; k < ACA_BANDS; k++) {
      const b = (t * ACA_BANDS + k) * BAND_REC;
      const band = bands[k];
      // An unused band starts above any ratio the function can meet.
      acaBands[b + BAND.FROM] = band ? band.fromBp / 10000 : Number.MAX_VALUE;
      acaBands[b + BAND.TO] = band ? band.toBp / 10000 : Number.MAX_VALUE;
      acaBands[b + BAND.START] = band ? band.startBp / 10000 : 0;
      acaBands[b + BAND.END] = band ? band.endBp / 10000 : 0;
    }

    const irmaa = entryForYear(data.irmaa.years, year);
    const c = t * CT_REC;
    for (let k = 0; k < IRMAA_TIERS; k++) {
      tableBase[c + CT.IRMAA_B + k] = irmaa.partB[k]!;
      tableBase[c + CT.IRMAA_D + k] = irmaa.partD[k]!;
      tableBase[c + CT.THR_SINGLE + k] = irmaa.thresholds.single[k]!;
      tableBase[c + CT.THR_JOINT + k] = irmaa.thresholds.mfj[k]!;
    }
    const poverty = guideline(data, o.state, year, quoted);
    tableBase[c + CT.FPL_ONE] = poverty.one;
    tableBase[c + CT.FPL_EACH] = poverty.each;
  }
  // The frozen top tier ends with the published years, so one rule serves every indexed year.
  if (data.irmaa.indexing.topFrozenThrough > L) throw new TaxDataError("tax_data_invalid", "tax/irmaa.json: the top tier is frozen past the last published year");

  const ix = data.irmaa.indexing;
  return Object.freeze({
    startYear,
    years,
    stateKind: module?.kind ?? STATE_NONE,
    params,
    acaBands,
    stateThresholds: state.thresholds,
    stateRates: state.rates,
    quotes,
    tableBase,
    indexed,
    surchargeGrowth,
    premiumGrowth,
    rounding: Float64Array.of(ix.step, Math.round(1 / ix.surchargeStep), ix.topJointRatioBp / 10000, data.aca.povertyStep),
    irmaaOn: charges.irmaa ? 1 : 0,
  });
}

/**
 * One path's charge table (`years × CT_REC`), every slot written. `priceFactor[t]` is the period's
 * price factor of plan year t (`market.priceFactor`), from which the price level at the start of
 * each year is built as the loop builds `ps.cpi`; `prog` is the path's filled program table, read
 * for `F(y)`. Allocates nothing.
 */
export function fillChargeTables(law: ChargeLaw, priceFactor: Float64Array, prog: Float64Array, out: Float64Array): void {
  const { years, tableBase, indexed, surchargeGrowth, premiumGrowth, rounding, irmaaOn } = law;
  const step = rounding[ROUND.THRESHOLD]!;
  const perDollar = rounding[ROUND.SURCHARGE_PER_DOLLAR]!;
  const topJoint = rounding[ROUND.TOP_JOINT]!;
  const povertyStep = rounding[ROUND.POVERTY]!;
  let level = 1;
  for (let t = 0; t < years; t++) {
    const c = t * CT_REC;
    const F = prog[t * PROG_REC + PR.CPI_FACTOR]!;
    const later = indexed[t]! === 1;
    const S = F * surchargeGrowth[t]!;
    for (let k = 0; k < IRMAA_TIERS; k++) {
      const b = tableBase[c + CT.IRMAA_B + k]!;
      const d = tableBase[c + CT.IRMAA_D + k]!;
      const single = tableBase[c + CT.THR_SINGLE + k]!;
      const joint = tableBase[c + CT.THR_JOINT + k]!;
      const b1 = Math.floor(b * S * perDollar + 0.5) / perDollar;
      const d1 = Math.floor(d * S * perDollar + 0.5) / perDollar;
      const single1 = Math.floor((single * F) / step + 0.5) * step;
      const joint1 = single1 * (k === IRMAA_TIERS - 1 ? topJoint : 2);
      out[c + CT.IRMAA_B + k] = (later ? b1 : b) * irmaaOn;
      out[c + CT.IRMAA_D + k] = (later ? d1 : d) * irmaaOn;
      out[c + CT.THR_SINGLE + k] = later ? single1 : single;
      out[c + CT.THR_JOINT + k] = later ? joint1 : joint;
    }
    const one = tableBase[c + CT.FPL_ONE]!;
    const each = tableBase[c + CT.FPL_EACH]!;
    const one1 = Math.floor((one * F) / povertyStep + 0.5) * povertyStep;
    const each1 = Math.floor((each * F) / povertyStep + 0.5) * povertyStep;
    out[c + CT.FPL_ONE] = later ? one1 : one;
    out[c + CT.FPL_EACH] = later ? each1 : each;
    out[c + CT.PREMIUM_FACTOR] = level * premiumGrowth[t]!;
    for (let k = CT.RESERVED0; k < CT_REC; k++) out[c + k] = 0;
    level = level * priceFactor[t]!;
  }
}
