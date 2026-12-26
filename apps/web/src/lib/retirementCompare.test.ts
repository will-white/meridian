import { describe, expect, it } from "vitest";
import { COMPARE_IDS as ID, exampleComparison, pairedMoney, unpaired } from "../components/retirement/compareFixtures.js";
import { changesView, compareChoices, compareHref, comparisonFigures, measureAgainst, outcomeSentences, outdatedText, pairingNotice, parseCompareIds, runAllWarnings, toggleCompared } from "./retirementCompare.js";

const NAMES = { setting: { rates: [0.1, 0.12, 0.22] } };

describe("the page's address", () => {
  it("keeps the order, drops repeats and what is not an id, and stops at four", () => {
    const id = (n: number) => `b0000000-0000-4000-8000-00000000000${n}`;
    expect(parseCompareIds(`?scenarios=${[id(2), id(1), id(2), "x", id(3), id(4), id(5)].join(",")}`)).toEqual([id(2), id(1), id(3), id(4)]);
    expect(parseCompareIds("")).toEqual([]);
    expect(parseCompareIds(compareHref([id(1), id(2)]).split("?")[1]!)).toEqual([id(1), id(2)]);
    expect(toggleCompared(["a", "b"], "c")).toEqual(["a", "b", "c"]);
    expect(toggleCompared(["a", "b"], "a")).toEqual(["b"]);
    expect(measureAgainst(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
  });

  it("offers an archived scenario only when it is already chosen", () => {
    const [a, b] = exampleComparison().scenarios.map((s) => s.scenario);
    const items = [a!, { ...b!, archived: true }];
    expect(compareChoices(items, []).map((s) => s.id)).toEqual([ID.base]);
    expect(compareChoices(items, [ID.convert])).toHaveLength(2);
  });
});

describe("what changed (optimizers.md §11)", () => {
  it("the inputs in words and one sentence per measure, a verdict only from distinct differences", () => {
    // Won 31, lost 7: 24 more. Medians: tax 316,000 − 400,000 = −84,000; IRMAA 8,200 − 5,000 = +3,200; the premiums are the same; state tax 25,000 − 30,000 = −5,000.
    expect(changesView(exampleComparison(), NAMES)).toEqual([
      {
        id: ID.convert,
        name: "Convert",
        inputs: ["Fill the 12% bracket with conversions until 74"],
        outcomes: [
          "Funded in 24 more futures of 10,000.",
          "Ending wealth $310,000 higher on average; higher in 71% of futures.",
          "Ending wealth after heirs' tax $450,000 higher on average; higher in 99% of futures.",
          "Taxes and charges over a lifetime $85,800 lower on average; higher in 12% of futures.",
          "Between the medians: federal tax $84,000 lower, IRMAA $3,200 higher, state tax $5,000 lower.",
        ],
      },
    ]);
  });

  it("a difference within chance is said to be that, with the futures on each side; no parts of the taxes then", () => {
    const c = exampleComparison();
    const [a, b] = c.scenarios;
    const none = { ...c.pairs[0]!, success: { won: 31, lost: 27, distinct: false }, ending: pairedMoney("-100", 4900, false), afterTax: null, taxesAndCharges: pairedMoney("5000", 5100, false) };
    expect(outcomeSentences(none, a!, b!)).toEqual([
      "Success: no difference this simulation can show (31 futures better, 27 worse).",
      "Ending wealth: no difference this simulation can show.",
      "Taxes and charges over a lifetime: no difference this simulation can show.",
    ]);
    expect(outcomeSentences({ ...none, success: { won: 0, lost: 0, distinct: false } }, a!, b!)[0]).toBe("Success: the same futures are funded.");
    expect(outcomeSentences({ ...none, success: { won: 7, lost: 31, distinct: true } }, a!, b!)[0]).toBe("Funded in 24 fewer futures of 10,000.");
  });

  it("no change, several changes, and plans that cannot be compared", () => {
    const only = (plan: unknown[] | null, settings: unknown[]) => changesView(exampleComparison({ changes: [{ scenarioId: ID.convert, plan, settings }] as never }), NAMES)[0]!;
    expect(only([], []).note).toBe("The plans are the same.");
    const two = only([{ path: "people.p1.retirementAge", before: 65, after: 62 }], [{ path: "wealth.heirTaxBp", before: 2200, after: 1200 }]);
    expect(two.inputs).toEqual(["Retire at 62 instead of 65", "Tax on heirs 12% instead of 22%"]);
    expect(two.note).toMatch(/^These changes were made together/);
    expect(only(null, []).note).toMatch(/^The plans cannot be compared/);
  });
});

describe("runs that do not pair", () => {
  it("names what differs, with both values; offers a new run only when it helps", () => {
    const one = (r: Parameters<typeof unpaired>[0][number]) => {
      const n = pairingNotice(unpaired([r]))!;
      return [n.reasons[0], n.runHelps, n.settingsText !== undefined];
    };
    expect(one({ code: "baseline_differs", first: "2026-11-08", other: "2026-12-20" })).toEqual(["Convert: different starting balances: 11/08/26 and 12/20/26", true, false]);
    expect(one({ code: "baseline_differs", first: "2026-12-20", other: "2026-12-20" })[0]).toBe("Convert: different starting balances, both of 12/20/26");
    expect(one({ code: "start_differs", first: "2026-12", other: "2027-01" })[0]).toBe("Convert: different start months: December 2026 and January 2027");
    expect(one({ code: "seed_differs", first: "1", other: "7" })).toEqual(["Convert: different seeds: 1 and 7", false, true]);
    expect(one({ code: "paths_differ", first: "10000", other: "2000" })).toEqual(["Convert: different numbers of simulated futures: 10,000 and 2,000", false, true]);
    expect(one({ code: "return_model_differs", first: "bootstrap", other: "bootstrap" })[0]).toMatch(/^Convert: different settings of the return model/);
    expect(one({ code: "engine_differs", first: "1.0.1", other: "2.0.0" })).toEqual(["Convert: different versions of the engine: 1.0.1 and 2.0.0", true, false]);
    expect(one({ code: "run_missing" })).toEqual(["Convert: no finished run yet", true, false]);
    expect(pairingNotice(unpaired([{ code: "run_missing" }]))!.text).toBe("A scenario without a finished run has no figures to compare.");
    expect(pairingNotice(unpaired([{ code: "seed_differs", first: "1", other: "7" }]))!.text).toMatch(/^These runs did not see the same simulated futures/);
    expect(pairingNotice(exampleComparison())).toBeNull();
  });

  it("gives no outcome sentence", () => {
    expect(changesView(unpaired([{ code: "seed_differs", first: "1", other: "7" }]), NAMES)[0]!.outcomes).toEqual([]);
  });

  it("a run made before the last change is said to be old", () => {
    const c = exampleComparison();
    expect(outdatedText(c)).toBeNull();
    c.scenarios[1]!.run!.current = false;
    expect(outdatedText(c)).toMatch(/^Convert: the plan, the settings or the planner changed since the last run/);
  });
});

describe("what Run all answers beside its runs", () => {
  const seed = [{ scenarioId: ID.convert, code: "seed_differs" as const, first: "1", other: "7" }];

  it("settings that will keep the new runs apart, by scenario, and what to do", () => {
    expect(runAllWarnings(exampleComparison(), seed)).toEqual([
      "Convert will not pair with the first: different seeds: 1 and 7.",
      "Give the scenarios the same seed, return model and number of futures in their run settings, then run them again.",
    ]);
    expect(runAllWarnings(exampleComparison(), [])).toEqual([]);
    expect(runAllWarnings(exampleComparison(), undefined)).toEqual([]);
  });

  it("not a second time when the finished runs already say it", () => {
    expect(runAllWarnings(unpaired([{ code: "seed_differs", first: "1", other: "7" }]), seed)).toEqual([]);
    expect(runAllWarnings(unpaired([{ code: "baseline_differs", first: "2026-11-08", other: "2026-12-20" }]), seed)).toHaveLength(2);
  });
});

describe("the figures side by side", () => {
  const cells = (c = exampleComparison()) => Object.fromEntries(comparisonFigures(c.scenarios).map((r) => [r.label, r.cells]));
  it("success, wealth, spending and each tax and charge", () => {
    expect(cells()).toMatchObject({
      "Futures funded": ["91% of 10,000", "91.2% of 10,000"],
      "Ending wealth, median": ["$2,000,000", "$2,310,000"],
      "Median after heirs' tax (22%)": ["$1,700,000", "$2,150,000"],
      "Lifetime federal tax, median": ["$400,000", "$316,000"],
      "Lifetime IRMAA, median": ["$5,000", "$8,200"],
      "Lifetime state tax, median": ["$30,000", "$25,000"],
    });
  });

  it("an older run's missing figures, a charge switched off, a missing run: said, never 0", () => {
    const c = exampleComparison();
    const old = c.scenarios[0]!.summary!;
    delete old.charges;
    delete old.endingAfterTaxReal;
    c.scenarios[1]!.summary!.charges!.irmaa = false;
    const t = cells(c);
    expect(t["Lifetime IRMAA, median"]).toEqual(["not in this run", "not modelled"]);
    expect(t["Median after heirs' tax (22%)"]![0]).toBe("not in this run");
    c.scenarios[1]!.run = null;
    c.scenarios[1]!.summary = null;
    expect(new Set(Object.values(cells(c)).map((r) => r[1]))).toEqual(new Set(["no run yet"]));
  });

  it("heirs' rates that differ stand in their cells", () => {
    const c = exampleComparison();
    c.scenarios[1]!.summary!.heirTaxBp = 1200;
    expect(cells(c)["Median after heirs' tax"]).toEqual(["$1,700,000 at 22%", "$2,150,000 at 12%"]);
  });
});
