import { defaultRunSettings, diffPatch, overrideChanges, settingsChanges, RunSettings, type RunSettingsInput } from "@meridian/shared";
import { describe, expect, it } from "vitest";
import { settingLabel, settingLabels } from "./retirement.js";
import { conversionText, orderText, stateTaxText } from "./retirementChoices.js";
import { settingsRows } from "./retirementScenario.js";

/** The ordinary rates of the published tables, as `GET /rules` gives them. */
const NAMES = { rates: [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37], ruleSets: [{ id: "current_law", label: "Current law" }, { id: "x", label: "Benefit cut" }] };
const base = defaultRunSettings();
const settings = (patch: Partial<RunSettingsInput>): RunSettings => RunSettings.parse({ ...base, ...patch });
const listed = (a: RunSettings, b: RunSettings) => settingLabels(settingsChanges(a, b), NAMES);
const between = (a: RunSettings, b: RunSettings) => settingLabels(overrideChanges(a, diffPatch(a, b)), NAMES);

describe("settingLabel (optimizers.md §11)", () => {
  it("the design's three examples", () => {
    expect(settingLabel("conversions", { kind: "schedule" }, { kind: "fill", bracket: 1, underAcaLimit: false, shareBp: 10000, window: { lastAge: 74 } }, NAMES)).toBe("Fill the 12% bracket with conversions until 74");
    expect(settingLabel("withdrawalOrder", { kind: "default", cashReserveCents: "0" }, { kind: "proportional", cashReserveCents: "0" }, NAMES)).toBe("Order: proportional instead of taxable first");
    expect(settingLabel("wealth.heirTaxBp", 2200, 1200)).toBe("Tax on heirs 12% instead of 22%");
  });

  it("the changes between two settings: a changed kind is one label, a changed field its own", () => {
    const fill = settings({ conversions: { kind: "fill", bracket: 1, window: { lastAge: 74 } }, withdrawalOrder: { kind: "proportional", cashReserveCents: "5000000" }, wealth: { heirTaxBp: 1200 } });
    expect(between(base, fill)).toEqual(["Fill the 12% bracket with conversions until 74", "Tax on heirs 12% instead of 22%", "Cash to keep on hand: $50,000.00 instead of $0.00", "Order: proportional instead of taxable first"]);
    expect(between(fill, settings({ ...fill, conversions: { kind: "fill", bracket: 2, irmaaTier: 0, window: { lastAge: 74 } } }))).toEqual([
      "Bracket filled with conversions: the 22% bracket instead of the 12% bracket",
      "Conversions limited to: no IRMAA surcharge instead of any IRMAA tier",
    ]);
    expect(between(fill, base)).toContain("Roth conversions as listed in the plan instead of by a rule");
    expect(between(base, settings({ charges: { stateRuleSet: "flat_4_40", aca: "off" }, taxRuleSet: "x", strategy: { kind: "vpw" } }))).toEqual([
      "Marketplace premiums and credit: not counted instead of current law",
      "State tax rules: a flat 4.4% instead of the law as it stands",
      "Strategy: Variable percentage instead of Constant inflation-adjusted",
      "Tax rule set: Benefit cut instead of Current law",
    ]);
    expect(between(base, settings({ returnShift: { stocksBp: -100, bondsBp: 0, billsBp: 50 } }))).toEqual(["Returns: stocks −1%, bills +0.5% a year"]);
    expect(between(base, base)).toEqual([]);
  });

  it("every field of the settings has words: no path, no stored name", () => {
    const fields: Array<[string, unknown, unknown]> = [];
    const walk = (at: string, v: unknown) => {
      if (typeof v === "object" && v !== null && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) walk(at === "" ? k : `${at}.${k}`, x);
      else fields.push([at, v, v]);
    };
    const samples: Array<Partial<RunSettingsInput>> = [
      { returnModel: { kind: "historical" }, strategy: { kind: "fixed_percentage" }, tax: { taxDrag: { bonds: { dividendYieldBp: 10 } } }, returnShift: { stocksBp: 1, bondsBp: 1, billsBp: 1 } },
      { returnModel: { kind: "parametric", preset: "conservative" }, strategy: { kind: "guardrails" }, conversions: { kind: "level", annualCents: "100" }, withdrawalOrder: { kind: "bracket_fill", bracket: 1 } },
      { returnModel: { kind: "fixed", series: [{ stocksPpm: 1, bondsPpm: 1, billsPpm: 1, inflationPpm: 1 }] }, strategy: { kind: "vpw" }, conversions: { kind: "fill", bracket: 1, irmaaTier: 2, window: { fromYear: 2028, lastAge: 70 } } },
      { strategy: { kind: "floor_ceiling", rateBp: 400 } },
    ];
    for (const s of samples) walk("", settings(s));
    for (const [path, value] of fields.filter(([p]) => p !== "schemaVersion" && !p.endsWith(".kind"))) {
      for (const label of [settingLabel(path, value, value, NAMES), settingLabel(path, undefined, value, NAMES), settingLabel(path, value, undefined, NAMES)]) {
        expect(label, path).not.toBe("Changes another run setting");
        expect(label, path).not.toMatch(/undefined|NaN|[a-z][A-Z](?!A\b)|\w_\w|[{}[\]]/);
      }
    }
    expect(fields.length).toBeGreaterThan(80);
  });

  it("without the published rates a bracket is named by its place, not by a remembered rate", () => {
    expect(settingLabel("withdrawalOrder.bracket", 1, 2)).toBe("Bracket filled with pre-tax money first: tax bracket 3 instead of tax bracket 2");
  });
});

describe("the choices in sentences", () => {
  it("orders, conversion rules and state tax", () => {
    expect(orderText({ kind: "bracket_fill", bracket: 1, cashReserveCents: "0" }, NAMES)).toBe("Pre-tax money up to the top of the 12% bracket, then cash and taxable, then Roth, then the rest of pre-tax; penalties last");
    expect(conversionText({ kind: "level", annualCents: "4000000", window: { fromYear: 2028 } })).toBe("Convert $40,000.00 a year (today's dollars) from 2028");
    expect(conversionText({ kind: "fill", irmaaTier: 0, underAcaLimit: true, shareBp: 8000, window: {} })).toBe("Convert 80% of the room before any IRMAA surcharge, under the marketplace income limit");
    expect(stateTaxText({ stateTax: true, stateRuleSet: "current_law", taborRateCutBp: 15 })).toBe("Counted, with the law as it stands, every rate lowered by 0.15%");
  });

  it("the settings a viewer reads name all of them", () => {
    const rows = Object.fromEntries(settingsRows(base, NAMES.ruleSets, NAMES).map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({
      "Withdrawal order": "Cash, then taxable, then pre-tax, then Roth; penalties last",
      "Roth conversions": "Roth conversions as listed in the plan",
      "State tax": "Counted, with the law as it stands",
      "Medicare surcharges (IRMAA)": "Counted",
      "Marketplace premiums and credit": "Current law: no credit above 400% of the poverty line",
      "Tax heirs would owe": "22% of pre-tax and HSA money",
    });
  });
});

describe("choices listed whole, as the comparison sends them (settingsChanges)", () => {
  const base = RunSettings.parse(defaultRunSettings());
  const make = (patch: object) => RunSettings.parse({ ...base, ...patch });

  it("a changed kind is one label; the reserve of the order keeps its own", () => {
    expect(listed(base, make({ withdrawalOrder: { kind: "proportional", cashReserveCents: "2500000" } }))).toEqual(["Order: proportional instead of taxable first", "Cash to keep on hand: $25,000.00 instead of $0.00"]);
    expect(listed(base, make({ conversions: { kind: "fill", bracket: 1, window: { lastAge: 74 } } }))).toEqual(["Fill the 12% bracket with conversions until 74"]);
  });

  it("the same kind with another figure names the figure, not the kind", () => {
    expect(listed(base, make({ withdrawalOrder: { kind: "default", cashReserveCents: "2500000" } }))).toEqual(["Cash to keep on hand: $25,000.00 instead of $0.00"]);
    expect(listed(make({ withdrawalOrder: { kind: "bracket_fill", bracket: 1 } }), make({ withdrawalOrder: { kind: "bracket_fill", bracket: 2 } }))).toEqual(["Bracket filled with pre-tax money first: the 22% bracket instead of the 12% bracket"]);
    expect(listed(make({ strategy: { kind: "guardrails" } }), make({ strategy: { kind: "guardrails", cutBp: 1500 } }))).toEqual(["Guardrail cut: 15% instead of 10%"]);
  });

  it("no difference, no label", () => {
    expect(listed(base, base)).toEqual([]);
  });
});
