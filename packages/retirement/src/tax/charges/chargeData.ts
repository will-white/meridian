/**
 * The charges' data files (charges.md §8): `tax/irmaa.json`, `tax/aca.json`, `tax/states/*.json`.
 * Imported statically and checked like the files of `../taxData.ts`, with the same conventions:
 * strict schemas, a verification mark per figure, a source entry per document. Rates are integer
 * basis points and amounts plain dollars.
 */

import { RuleSetId, TaxDataSource } from "@meridian/shared";
import { z } from "zod";
import acaJson from "../../../data/tax/aca.json" with { type: "json" };
import irmaaJson from "../../../data/tax/irmaa.json" with { type: "json" };
import coloradoJson from "../../../data/tax/states/CO.json" with { type: "json" };
import { DATA_MANIFEST, type DataManifest } from "../../version.js";
import { FigureVerification, TaxDataError, type TaxDataSourceRef } from "../taxData.js";

const YearKey = z.string().regex(/^\d{4}$/);
const StateCode = z.string().regex(/^[A-Z]{2}$/);
const Dollars = z.number().finite().nonnegative();
const Bp = z.number().int().min(0).max(10000);
const RatioBp = z.number().int().min(0).max(100000);
const Five = z.array(z.number().finite().positive()).length(5);
const PerStatus = z.object({ single: Dollars, mfj: Dollars }).strict();
const Figures = { verification: z.record(z.string().min(1), FigureVerification), sources: z.array(TaxDataSource).min(1) };

export const IrmaaYear = z
  .object({ standardPartB: z.number().positive(), thresholds: z.object({ single: Five, mfj: Five }).strict(), partB: Five, partD: Five })
  .strict();
export type IrmaaYear = z.infer<typeof IrmaaYear>;

export const IrmaaFile = z
  .object({
    schemaVersion: z.literal(1),
    years: z.record(YearKey, IrmaaYear),
    indexing: z
      .object({ step: z.number().positive(), topFrozenThrough: z.number().int(), topJointRatioBp: z.number().int().positive(), surchargeStep: z.number().positive() })
      .strict(),
    ...Figures,
  })
  .strict();
export type IrmaaFile = z.infer<typeof IrmaaFile>;

const Guideline = z.object({ one: z.number().positive(), each: z.number().positive() }).strict();
export type Guideline = z.infer<typeof Guideline>;
export const AcaBand = z.object({ fromBp: RatioBp, toBp: RatioBp, startBp: Bp, endBp: Bp }).strict();
export type AcaBand = z.infer<typeof AcaBand>;
export const AcaRuleSet = z
  .object({
    label: z.string().min(1),
    illustrative: z.boolean(),
    /** Absent: no income limit. */
    cliffRatioBp: RatioBp.optional(),
    bandsByYear: z.record(YearKey, z.array(AcaBand).min(1).max(6)),
  })
  .strict();
export type AcaRuleSet = z.infer<typeof AcaRuleSet>;
export const ACA_RULE_SETS = ["current_law", "enhanced_restored"] as const;
export type AcaRuleSetId = (typeof ACA_RULE_SETS)[number];

export const AcaFile = z
  .object({
    schemaVersion: z.literal(1),
    povertyByCoverageYear: z.record(YearKey, z.object({ contiguous: Guideline, AK: Guideline.optional(), HI: Guideline.optional() }).strict()),
    povertyStep: z.number().positive(),
    ruleSets: z.object({ current_law: AcaRuleSet, enhanced_restored: AcaRuleSet }).strict(),
    /** Thousandths of the premium at 21, by rating age 21 to 64. */
    ageCurve: z.record(z.string().regex(/^\d{2}$/), z.number().int().positive()),
    statesWithOwnCurve: z.array(StateCode),
    ...Figures,
  })
  .strict();
export type AcaFile = z.infer<typeof AcaFile>;

/** `[lower bound in dollars, rate in basis points]`. */
const Schedule = z.array(z.tuple([Dollars, Bp])).min(1).max(8);
export const ColoradoFile = z
  .object({
    schemaVersion: z.literal(1),
    code: StateCode,
    name: z.string().min(1),
    /** `disputed`: a court case is pending over the schedule. */
    ruleSets: z.record(RuleSetId, z.object({ label: z.string().min(1), disputed: z.boolean(), schedules: z.record(YearKey, Schedule) }).strict()),
    retirement: z
      .object({ fromAge: z.number().int(), cap: Dollars, fullAge: z.number().int(), fullCap: Dollars, ssFullAgi: PerStatus, conversionsQualify: z.boolean() })
      .strict(),
    deductionAddback: z.object({ fromYear: z.number().int(), agiOver: Dollars, keep: PerStatus }).strict(),
    ...Figures,
  })
  .strict();
export type ColoradoFile = z.infer<typeof ColoradoFile>;

export interface RawChargeData {
  manifest: DataManifest;
  irmaa: unknown;
  aca: unknown;
  colorado: unknown;
}

export interface ChargeData {
  /** The last year of the published tax tables; prices index every later year. */
  readonly lastPublishedYear: number;
  readonly firstTaxYear: number;
  readonly irmaa: IrmaaFile;
  readonly aca: AcaFile;
  readonly colorado: ColoradoFile;
  readonly sources: readonly TaxDataSourceRef[];
}

const IRMAA = "tax/irmaa.json";
const ACA = "tax/aca.json";
const COLORADO = "tax/states/CO.json";
/** The youngest and oldest rating ages of the curve. */
export const CURVE_FIRST_AGE = 21;
export const CURVE_LAST_AGE = 64;

function invalid(file: string, why: string): never {
  throw new TaxDataError("tax_data_invalid", `${file}: ${why}`);
}

function parseFile<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: unknown, file: string): T {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const first = r.error.issues[0];
  return invalid(file, `${first?.path.join(".") || "(root)"}: ${first?.message ?? "invalid"}`);
}

const ascending = (v: readonly number[]) => v.every((x, i) => i === 0 || x > v[i - 1]!);
const yearsOf = (table: Readonly<Record<string, unknown>>) => Object.keys(table).map(Number).sort((a, b) => a - b);

/** The figures that need a verification mark, by file. */
export function chargeFigureKeys(d: Pick<ChargeData, "irmaa" | "aca" | "colorado">): Record<string, string[]> {
  return {
    [IRMAA]: [
      ...yearsOf(d.irmaa.years).map((y) => `years.${y}`),
      "bounds", "lookBackStatus", "indexing.step", "indexing.topFrozenThrough", "indexing.topJointRatioBp", "indexing.surchargeStep",
    ],
    [ACA]: [
      ...yearsOf(d.aca.povertyByCoverageYear).map((y) => `povertyByCoverageYear.${y}`),
      "povertyStep", "guidelineYear", "current_law.cliffRatioBp",
      ...yearsOf(d.aca.ruleSets.current_law.bandsByYear).map((y) => `current_law.bandsByYear.${y}`),
      "current_law.noExtension", "enhanced_restored.bandsByYear", "ageCurve", "statesWithOwnCurve", "ratingAge",
    ],
    [COLORADO]: [
      ...yearsOf(d.colorado.ruleSets.current_law!.schedules).map((y) => `schedules.${y}`),
      "disputed", "flat_4_40", "oneScheduleForAllStatuses", "bracketsNotIndexed", "retirement.ages", "retirement.caps", "retirement.ssFullAgi",
      "retirement.notIndexed", "retirement.conversionsQualify", "deductionAddback", "deductionAddback.seniorDeduction", "additions.exemptInterest",
    ],
  };
}

function checkVerification(file: string, keys: readonly string[], f: Pick<IrmaaFile, "verification" | "sources">): void {
  const titles = new Set(f.sources.map((s) => s.title));
  if (titles.size !== f.sources.length) invalid(file, "source titles must be unique");
  for (const key of keys) {
    const v = f.verification[key];
    if (!v) invalid(file, `figure ${key} has no verification mark`);
    for (const s of v.sources) if (!titles.has(s)) invalid(file, `verification of ${key} names an unknown source ${s}`);
    if (v.status === "primary" && v.sources.length < 1) invalid(file, `${key} is primary but names no source`);
    if (v.status === "secondary" && new Set(v.sources).size < 2) invalid(file, `${key} is secondary but names fewer than two sources`);
  }
  for (const key of Object.keys(f.verification)) if (!keys.includes(key)) invalid(file, `verification mark for unknown figure ${key}`);
}

/** One entry per year from the first tax year to the last published one: later years are indexed from the last. */
function checkYears(file: string, what: string, table: Readonly<Record<string, unknown>>, m: DataManifest): void {
  const want = Array.from({ length: m.lastPublishedYear - m.firstTaxYear + 1 }, (_, i) => m.firstTaxYear + i);
  if (yearsOf(table).join() !== want.join()) invalid(file, `${what} must cover ${want.join(", ")}`);
}

/** A table that holds its last entry for later years: it starts with the data and has no gap to fear. */
function checkHeldYears(file: string, what: string, table: Readonly<Record<string, unknown>>, m: DataManifest): void {
  if (yearsOf(table)[0] !== m.firstTaxYear) invalid(file, `${what} must start in ${m.firstTaxYear}`);
}

function checkIrmaa(f: IrmaaFile, m: DataManifest): void {
  checkYears(IRMAA, "years", f.years, m);
  for (const [year, y] of Object.entries(f.years)) {
    const { single, mfj } = y.thresholds;
    for (const v of [single, mfj, y.partB, y.partD]) if (!ascending(v)) invalid(IRMAA, `${year}: thresholds and surcharges must strictly ascend`);
    for (let k = 0; k < 4; k++) if (mfj[k] !== 2 * single[k]!) invalid(IRMAA, `${year}: joint threshold ${k + 1} must be twice the single one`);
    if (mfj[4]! * 10000 !== single[4]! * f.indexing.topJointRatioBp) invalid(IRMAA, `${year}: the joint top threshold must be the single one times topJointRatioBp`);
  }
}

function checkAca(f: AcaFile, m: DataManifest): void {
  checkYears(ACA, "povertyByCoverageYear", f.povertyByCoverageYear, m);
  for (const id of ACA_RULE_SETS) {
    const set = f.ruleSets[id];
    checkHeldYears(ACA, `${id}.bandsByYear`, set.bandsByYear, m);
    for (const [year, bands] of Object.entries(set.bandsByYear)) {
      const at = `${id}.bandsByYear.${year}`;
      if (bands[0]!.fromBp !== 0) invalid(ACA, `${at} must start at 0`);
      bands.forEach((b, i) => {
        if (!(b.fromBp < b.toBp) || b.startBp > b.endBp) invalid(ACA, `${at}: band ${i + 1} must ascend`);
        if (i > 0 && (b.fromBp !== bands[i - 1]!.toBp || b.startBp < bands[i - 1]!.endBp)) invalid(ACA, `${at}: band ${i + 1} must continue the one before`);
      });
      if (set.cliffRatioBp !== undefined && bands[bands.length - 1]!.toBp !== set.cliffRatioBp) invalid(ACA, `${at} must end at the income limit`);
    }
  }
  if (f.ruleSets.current_law.cliffRatioBp === undefined) invalid(ACA, "current_law must have an income limit");
  const ages = yearsOf(f.ageCurve);
  if (ages.length !== CURVE_LAST_AGE - CURVE_FIRST_AGE + 1 || ages[0] !== CURVE_FIRST_AGE || ages[ages.length - 1] !== CURVE_LAST_AGE) {
    invalid(ACA, `ageCurve must have every age from ${CURVE_FIRST_AGE} to ${CURVE_LAST_AGE}`);
  }
  if (!ages.every((a, i) => i === 0 || f.ageCurve[a]! >= f.ageCurve[a - 1]!)) invalid(ACA, "ageCurve must not decrease");
}

function checkColorado(f: ColoradoFile, m: DataManifest): void {
  if (f.code !== "CO") invalid(COLORADO, "code must be CO");
  if (!f.ruleSets.current_law) invalid(COLORADO, "current_law must be present");
  for (const [id, set] of Object.entries(f.ruleSets)) {
    checkHeldYears(COLORADO, `${id}.schedules`, set.schedules, m);
    for (const [year, s] of Object.entries(set.schedules)) {
      if (s[0]![0] !== 0 || !ascending(s.map((r) => r[0])) || !ascending(s.map((r) => r[1]))) invalid(COLORADO, `${id}.schedules.${year} must start at 0 and ascend in both columns`);
    }
  }
  const r = f.retirement;
  if (!(r.fromAge < r.fullAge && r.cap <= r.fullCap)) invalid(COLORADO, "retirement: ages and caps must ascend");
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** Parses and checks the raw modules; throws `TaxDataError("tax_data_invalid")` naming the file. */
export function validateChargeData(raw: RawChargeData): ChargeData {
  const m = raw.manifest;
  const irmaa = parseFile(IrmaaFile, raw.irmaa, IRMAA);
  checkIrmaa(irmaa, m);
  const aca = parseFile(AcaFile, raw.aca, ACA);
  checkAca(aca, m);
  const colorado = parseFile(ColoradoFile, raw.colorado, COLORADO);
  checkColorado(colorado, m);
  const files = { [IRMAA]: irmaa, [ACA]: aca, [COLORADO]: colorado };
  const listed = new Set(m.files.map((f) => f.path));
  const keys = chargeFigureKeys({ irmaa, aca, colorado });
  const sources: TaxDataSourceRef[] = [];
  for (const [file, f] of Object.entries(files)) {
    if (!listed.has(file)) invalid("manifest.json", `${file} is not listed`);
    checkVerification(file, keys[file]!, f);
    for (const s of f.sources) sources.push({ file, ...s });
  }
  return deepFreeze({ lastPublishedYear: m.lastPublishedYear, firstTaxYear: m.firstTaxYear, irmaa, aca, colorado, sources });
}

/** The bundled modules, unvalidated (for tests that edit a copy and expect a refusal). */
export function rawChargeData(): RawChargeData {
  return { manifest: DATA_MANIFEST, irmaa: irmaaJson, aca: acaJson, colorado: coloradoJson };
}

let cached: ChargeData | undefined;

/** The bundled JSON, parsed, validated and frozen (once per process). */
export function loadChargeData(): ChargeData {
  cached ??= validateChargeData(rawChargeData());
  return cached;
}

/** The entry of a by-year table for `year`; the last one holds for later years. */
export function entryForYear<T>(table: Readonly<Record<string, T>>, year: number): T {
  let best: number | undefined;
  for (const y of yearsOf(table)) if (y <= year) best = y;
  if (best === undefined) throw new RangeError(`no entry for ${year}`);
  return table[best]!;
}
