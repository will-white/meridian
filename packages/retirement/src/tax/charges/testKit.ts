/** Builders for the charges' tests: tables at chosen prices, records by slot name, one evaluation. */

import { PR, PROG_REC, TAX_IN, TAX_OUT, TI, TO } from "../layout.js";
import { loadChargeData } from "./chargeData.js";
import { chargesInto } from "./charges.js";
import { type ChargeLaw, type ChargeSettings, type CompileChargeLawOptions, compileChargeLaw, fillChargeTables } from "./compile.js";
import { CARRY_MAGI_2, CARRY_STATUS_2, CH, CH_REC, CI, CI_REC, CPP, CT_REC, chargeOffset } from "./layout.js";

type Slots<T> = Partial<Record<Exclude<keyof T, "RESERVED0" | "REC" | "HOUSEHOLD_COLUMN">, number>>;

export const ALL_ON: ChargeSettings = { irmaa: true, aca: "current_law", stateTax: true, stateRuleSet: "current_law", taborRateCutBp: 0 };

export function law(over: Partial<Omit<CompileChargeLawOptions, "charges">> & { charges?: Partial<ChargeSettings> } = {}): ChargeLaw {
  const { charges, ...rest } = over;
  return compileChargeLaw(loadChargeData(), {
    startYear: 2027, years: 1, state: "CO", realGrowthBp: 0, people: [{ birthYear: 1965 }, { birthYear: 1965 }], ...rest, charges: { ...ALL_ON, ...charges },
  });
}

/** The path table at a constant inflation: `F(y) = (1 + inflation)^(y − 2027)` after 2027. */
export function table(l: ChargeLaw, inflation = 0): Float64Array {
  const prog = new Float64Array(l.years * PROG_REC);
  let F = 1;
  for (let y = 2028; y <= l.startYear + l.years - 1; y++) {
    F *= 1 + inflation;
    if (y >= l.startYear) prog[(y - l.startYear) * PROG_REC + PR.CPI_FACTOR] = F;
  }
  for (let t = 0; t < l.years; t++) if (l.startYear + t <= 2027) prog[t * PROG_REC + PR.CPI_FACTOR] = 1;
  const out = new Float64Array(l.years * CT_REC).fill(NaN);
  fillChargeTables(l, new Float64Array(l.years).fill(1 + inflation), prog, out);
  return out;
}

export function record<T extends Record<string, number>>(size: number, slots: T, values: Slots<T>): Float64Array {
  const r = new Float64Array(size);
  for (const [k, v] of Object.entries(values)) r[slots[k]!] = v as number;
  return r;
}

export const carry = (magi: number, status: 0 | 1): Float64Array => {
  const c = new Float64Array(6);
  c[CARRY_MAGI_2] = magi;
  c[CARRY_STATUS_2] = status;
  return c;
};

export interface Case {
  law: ChargeLaw;
  table?: Float64Array;
  t?: number;
  ci: Slots<typeof CI>;
  to: Slots<typeof TO>;
  ti?: Slots<typeof TI>;
  /** Person 0, person 1 and the household column. */
  pp?: Array<Slots<typeof CPP>>;
}

/** One evaluation of `chargesInto`: the result by slot name. */
export function charge(c: Case): Record<keyof typeof CH, number> {
  const pp = new Float64Array(3 * CPP.REC);
  (c.pp ?? []).forEach((p, i) => pp.set(record(CPP.REC, CPP, p), i * CPP.REC));
  const out = new Float64Array(CH_REC);
  chargesInto(
    c.law, c.table ?? table(c.law), chargeOffset(c.t ?? 0), record(CI_REC, CI, { FRACTION: 1, HOUSEHOLD: 2, STATUS: 1, ALIVE_0: 1, ALIVE_1: 1, ...c.ci }),
    pp, record(TAX_OUT, TO, c.to), record(TAX_IN, TI, c.ti ?? {}), out,
  );
  return Object.fromEntries(Object.entries(CH).map(([k, slot]) => [k, out[slot]!])) as Record<keyof typeof CH, number>;
}
