import { RetirementProfileDoc } from "@meridian/shared";
import { fixtureBaseline, fixtureProfileDoc, IDS } from "@meridian/shared/src/retirement/testFixtures.js";
import { describe, expect, it } from "vitest";
import { changeLabel } from "./retirement.js";
import { changeNames } from "./retirementScenario.js";

const doc = RetirementProfileDoc.parse(fixtureProfileDoc());
const names = changeNames(doc, fixtureBaseline());

/** A zod 3 schema's own definition, as far as the walk needs it. */
interface Def {
  typeName: string;
  schema?: Schema;
  innerType?: Schema;
  valueType?: Schema;
  type?: Schema;
  options?: Iterable<Schema>;
  values?: readonly unknown[];
  value?: unknown;
  checks?: ReadonlyArray<{ kind: string; value?: unknown }>;
}
interface Schema {
  _def: Def;
  shape?: Record<string, Schema>;
}

/** Every path of the schema with a sample value; a map gets the id of something the fixture has. */
function walk(schema: Schema, path: string, out: Array<{ path: string; value: unknown }>): unknown {
  const def = schema._def;
  let value: unknown;
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
      return walk(def.innerType!, path, out);
    case "ZodEffects":
      return walk(def.schema!, path, out);
    case "ZodObject":
      value = Object.fromEntries(Object.entries(schema.shape!).map(([k, s]) => [k, walk(s, path === "" ? k : `${path}.${k}`, out)]));
      break;
    case "ZodDiscriminatedUnion":
      for (const option of def.options!) value = walk(option, path, out);
      return value;
    case "ZodRecord": {
      const id = { accounts: IDS.K, contributions: IDS.K, incomes: "pen1", rothConversions: "conv1", priorMagi: "2025", "spending.goals": "roof", "spending.excludedCategoryIds": "none" }[path];
      if (id === undefined) throw new Error(`no sample id for ${path}`);
      value = { [id]: walk(def.valueType!, `${path}.${id}`, out) };
      return value;
    }
    case "ZodArray":
      value = [];
      break;
    case "ZodEnum":
      value = def.values![0];
      break;
    case "ZodLiteral":
      value = def.value;
      break;
    case "ZodBoolean":
      value = true;
      break;
    case "ZodNumber":
      value = def.checks?.find((c) => c.kind === "min")?.value ?? 7;
      break;
    case "ZodString":
      value = /Cents$/.test(path) ? "123456" : /Month$/.test(path) ? "2031-04" : "Text";
      break;
    default:
      throw new Error(`${def.typeName} at ${path}`);
  }
  if (path !== "" && path !== "schemaVersion") out.push({ path, value });
  return value;
}

describe("every field of the profile has words (RP-3)", () => {
  const fields: Array<{ path: string; value: unknown }> = [];
  walk(RetirementProfileDoc as unknown as Schema, "", fields);
  // The containers that are always there never change as a whole.
  const always = new Set(["people", "allocation", "socialSecurity", "spending"]);

  it("a path is never shown, nor a stored name, whatever is set, changed or removed", () => {
    expect(fields.length).toBeGreaterThan(120);
    for (const { path, value } of fields.filter((f) => !always.has(f.path))) {
      for (const label of [changeLabel(path, value, value, names), changeLabel(path, undefined, value, names), changeLabel(path, value, undefined, names), changeLabel(path, value, undefined), changeLabel(path, undefined, value)]) {
        expect(label, path).not.toContain(path);
        // No "annualCents", "part_time", "p1", JSON, unknown value, or ISO month.
        expect(label, `${path}: ${label}`).not.toMatch(/[a-z][A-Z](?!A\b)|\w_\w|\bp[12]\b|[{}"[\]]|undefined|NaN|\u2192 |\d{4}-\d{2}/);
      }
    }
  });
});

describe("changes by hand", () => {
  const says = (path: string, before: unknown, after: unknown) => changeLabel(path, before, after, names);
  it("amounts, rates, dates, people and mixes read as people write them", () => {
    expect(says("incomes.pen1.monthlyCents", "100000", "110000")).toBe("Sam's pension, amount a month: $1,100.00 instead of $1,000.00");
    expect(says("incomes.salary_p2.realRaiseBp", 0, 125)).toBe("Sam's salary, yearly raise above inflation: 1.25% instead of 0%");
    expect(says("incomes.pen1.start", { at: "age", personId: "p2", age: 62 }, { at: "retirement", personId: "p2" })).toBe("Sam's pension, starts: at Sam's retirement instead of when Sam is 62");
    expect(says("incomes.pen1.cola.mode", "none", "cpi")).toBe("Sam's pension, yearly increase: inflation instead of none");
    expect(says("socialSecurity.p2.monthlyAtFraCents", "190000", "210000")).toBe("Sam, Social Security a month at full retirement age: $2,100.00 instead of $1,900.00");
    expect(says("socialSecurity.p2", undefined, { mode: "estimate", monthlyAtFraCents: "190000", asOfYear: 2026, claimAge: { years: 67, months: 6 } })).toBe("Sam, Social Security: $1,900.00 a month at full retirement age, claimed at 67 and 6 months");
    expect(says("socialSecurity.adjustment", undefined, { fromYear: 2034, factorBp: 7700 })).toBe("Social Security benefit change: 77% paid from 2034");
    expect(says(`accounts.${IDS.K}.owner`, "p1", "p2")).toBe("Acme 401(k), owner: Sam instead of Alex");
    // 270 ppm = 0.027%.
    expect(says(`accounts.${IDS.K}.expenseRatioPpm`, undefined, 270)).toBe("Acme 401(k), yearly fund cost: 0.027%");
    expect(says(`contributions.${IDS.K}`, undefined, { employee: { mode: "pct_salary", bp: 1000 }, employer: { mode: "formula", matchBp: 5000, capBpOfSalary: 600 } })).toBe(
      "Acme 401(k), contributions: yours 10% of pay, employer's 50% of what you put in, up to 6% of pay",
    );
    expect(says("allocation.unclassified.bonds", 2000, 4000)).toBe("Mix for unclassified accounts, Bonds: 40% instead of 20%");
    expect(says("allocation.unclassified", undefined, { us_stock: 6000, intl_stock: 0, bonds: 4000, cash: 0, real_estate: 0, other: 0 })).toBe("Mix for unclassified accounts: US stock 60%, Bonds 40%");
    expect(says("spending.healthcare.preMedicareAnnualCents", "0", "900000")).toBe("Healthcare a year before Medicare, each person: $9,000.00 instead of $0.00");
    expect(says("spending.healthcare.marketplace.p2.benchmarkMonthlyCents", "90000", "110000")).toBe("Sam, marketplace benchmark premium a month: $1,100.00 instead of $900.00");
    expect(says("spending.healthcare.medicare.enrollment", "at_65", "at_retirement")).toBe("Medicare starts: at retirement, if later than 65 instead of at 65");
    expect(says("priorMagi.2025", undefined, { filingStatus: "married_joint", magiCents: "25000000" })).toBe("2025, tax return: tax return filed as married filing jointly, income on the tax return $250,000.00");
    expect(says("priorMagi.2025.magiCents", "25000000", "21000000")).toBe("2025, income on the tax return: $210,000.00 instead of $250,000.00");
    expect(says("otherHouseholdMembers", 0, 2)).toBe("Other household members: 2 instead of 0");
    expect(says("spending.goals.roof.amountCents", "1800000", "2500000")).toBe("Roof, amount: $25,000.00 instead of $18,000.00");
    expect(says("rothConversions.conv1.toYear", 2036, 2040)).toBe("Roth conversion, last year: 2040 instead of 2036");
    expect(says("people.p1.birthMonth", 6, 7)).toBe("Alex, birth month: July instead of June");
    expect(says("people.p2", { name: "Sam" }, undefined)).toBe("Leaves Sam out of the plan");
    expect(says("incomes.salary_p2", { kind: "salary", personId: "p2" }, undefined)).toBe("Removes income: Sam's salary");
  });

  it("a category left out is named", () => {
    const c = fixtureBaseline().spending.byCategory[0]!;
    expect(says(`spending.excludedCategoryIds.${c.categoryId}`, undefined, true)).toBe(`${c.name}: left out of spending`);
  });
});
