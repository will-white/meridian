import { pathStory, SimSummary, type PathStory } from "@meridian/shared";
import { exampleSimSummary } from "@meridian/shared/src/retirement/testFixtures.js";
import { describe, expect, it } from "vitest";
import { R1_YEAR_TABLE } from "./retirementFixtures.js";
import {
  clampPercentile,
  fanLegend,
  fanTableRows,
  fundedTest,
  modelText,
  pathCaption,
  pathStoryText,
  percentileChoices,
  runHeaderText,
  runStaleText,
  summaryView,
  typicalShortfallPercentile,
} from "./retirementSummary.js";

/** The ten-path run of the shared fixture: 8 successes, Wilson [4902, 9433], depletions in 2028 and 2029. */
const TEN = exampleSimSummary();

/** R3's 50% run (strategies §7.8, D16): 64 of 69 complete cohorts, 1928 to 1996, failing 1964, 1965, 1966, 1968, 1969. */
function r3Like(): SimSummary {
  return SimSummary.parse({
    ...TEN,
    paths: 69,
    successPaths: 64,
    fullPlanPaths: 64,
    successCi95Bp: undefined,
    failure: { paths: 5, firstDepletionYear: 2051, medianDepletionYear: 2053, byYear: [...Array(24).fill(0), 1, 0, 2, 2] },
    model: { kind: "historical", requestedPaths: 100, cohortMode: "complete", cohortCount: 69, firstStartYear: 1928, lastStartYear: 1996 },
    startYear: 2027,
  });
}

describe("summaryView (strategies-outputs-web §5.5 item 2)", () => {
  it("a run with charges and an after-tax ending says both; what it left out is named, never shown as 0", () => {
    const charges = { irmaa: true, aca: "current_law", stateTax: { state: "CO", modelled: true }, lifetimeIrmaaRealP50: "320000", lifetimeMarketplaceNetRealP50: "4000000", lifetimeStateTaxRealP50: "5000000", lifetimeTotalRealP50: "9100000" } as const;
    const tiles = (patch: Partial<SimSummary>) => summaryView(SimSummary.parse({ ...TEN, ...patch })).tiles.slice(2, -1);
    expect(tiles({ charges, endingAfterTaxReal: { p10: "0", p50: "90000000", p90: "1", mean: "1" }, heirTaxBp: 2200 })).toEqual([
      { label: "Median ending wealth after heirs' tax", value: "$900,000.00", note: "pre-tax money taxed at 22%, today's dollars" },
      { label: "Median lifetime federal tax", value: "$120,000.00", note: "today's dollars" },
      { label: "Median lifetime state tax and charges", value: "$91,000.00", note: "state tax, IRMAA and net marketplace premiums" },
    ]);
    const texas = { ...charges, aca: "off", stateTax: { state: "TX", modelled: false } } as const;
    expect(tiles({ charges: texas }).at(-1)!.note).toBe("without state tax and marketplace premiums: not modelled");
    expect(tiles({ charges: { ...texas, irmaa: false } }).map((t) => t.label)).toEqual(["Median lifetime federal tax"]);
  });

  it("the fixture's ten paths: 80% in the warning tone, Wilson's bounds, the test in use, tiles, the failure line and bars, the coarse note", () => {
    const view = summaryView(TEN, [{ birthYear: 1975 }]);
    expect(view.hero).toBe("80%");
    expect(view.tone).toBe("warn");
    expect(view.countText).toBe("8 of 10 simulated futures funded the plan");
    // 4902 bp → 49.0%, 9433 bp → 94.3% (one decimal of the stored bounds).
    expect(view.intervalText).toBe("between 49.0% and 94.3% with this many paths");
    expect(view.testText).toBe("Funded means your planned spending was paid every year.");
    expect(view.modelText).toBe("Block bootstrap of the historical record, mean block 10 years");
    expect(view.tiles).toEqual([
      { label: "Median ending wealth", value: "$980,000.00", note: "today's dollars" },
      { label: "10th percentile ending wealth", value: "$0.00", note: "today's dollars" },
      { label: "Median shortfall of the futures that fell short", value: "$45,000.00", note: "today's dollars" },
    ]);
    // byYear [0, 0, 1, 1] from 2026: one first failure in 2028 (Alex 53) and one in 2029 (54).
    expect(view.failure).toEqual({
      text: "In the futures that fell short, half had run out by 2028 (age 53); the earliest in 2028",
      bars: [
        { year: 2028, ages: "age 53", count: 1, widthBp: 10000 },
        { year: 2029, ages: "age 54", count: 1, widthBp: 10000 },
      ],
    });
    expect(view.coarseNote).toBe("Percentiles from 10 paths are coarse");
  });

  it("bounds that round to the same figure are left out: 10,000 of 10,000 has a Wilson interval of 99.96% to 100%", () => {
    expect(summaryView({ ...exampleSimSummary(), paths: 10000, successPaths: 10000, successCi95Bp: [9996, 10000] }).intervalText).toBeUndefined();
    expect(summaryView({ ...exampleSimSummary(), successCi95Bp: [9981, 10000] }).intervalText).toBe("between 99.8% and 100.0% with this many paths");
  });

  it("the historical model: start years instead of futures, no interval, no coarse note, the cohort mode stated (plan decision 7)", () => {
    const view = summaryView(r3Like(), [{ birthYear: 1962 }]);
    // 64 × 10000 ÷ 69 = 9275.36 → 9275 bp (OUT-2) → "92%".
    expect(view.hero).toBe("92%");
    expect(view.tone).toBe("ok");
    expect(view.countText).toBe("64 of 69 historical start years funded the plan");
    expect(view.intervalText).toBeUndefined();
    expect(view.coarseNote).toBeUndefined();
    expect(view.modelText).toBe("Historical sequences, start years 1928 to 1996, each a complete stretch of history");
    expect(view.failure!.text).toBe("In the futures that fell short, half had run out by 2053 (age 91); the earliest in 2051");
    expect(view.failure!.bars.map((b) => [b.year, b.count, b.widthBp])).toEqual([
      [2051, 1, 5000],
      [2053, 2, 10000],
      [2054, 2, 10000],
    ]);
    const wrap = SimSummary.parse({ ...r3Like(), model: { kind: "historical", requestedPaths: 10000, cohortMode: "wrap", cohortCount: 98, firstStartYear: 1928, lastStartYear: 2025 } });
    expect(modelText(wrap.model)).toBe("Historical sequences, start years 1928 to 2025; a sequence that runs past the last year of the record continues from its first year (wrap-around)");
  });

  it("no failures: the failure line, bars and shortfall tile are omitted; two people's ages are both named", () => {
    const funded = SimSummary.parse({ ...TEN, successPaths: 10, fullPlanPaths: 10, failure: { paths: 0, byYear: [0, 0, 0, 0] }, shortfallRealP50OfFailures: undefined });
    const view = summaryView(funded);
    expect(view.failure).toBeUndefined();
    expect(view.tiles.map((t) => t.label)).toEqual(["Median ending wealth", "10th percentile ending wealth"]);
    expect(summaryView(TEN, [{ birthYear: 1975 }, { birthYear: 1977 }]).failure!.text).toContain("(ages 53 / 51)");
  });

  it("strategies other than constant spending add the full-plan rate, and say what funded means", () => {
    const guardrails = SimSummary.parse({ ...TEN, strategy: "guardrails", fullPlanPaths: 6 });
    expect(summaryView(guardrails).tiles.find((t) => t.label === "Never below plan")).toEqual({ label: "Never below plan", value: "60%" });
    expect(fundedTest("guardrails")).toBe("Funded means the spending the rule called for was paid every year.");
    expect(fundedTest("floor_ceiling")).toBe(fundedTest("guardrails"));
    expect(fundedTest("vpw")).toBe("Funded means your essential spending, healthcare and goals were paid every year.");
    expect(fundedTest("fixed_percentage")).toBe(fundedTest("vpw"));
  });

  it("parametric presets in words", () => {
    expect(modelText({ kind: "parametric", requestedPaths: 10000, preset: "historical" })).toBe("Parametric, long-run history");
    expect(modelText({ kind: "parametric", requestedPaths: 10000, preset: "conservative" })).toBe("Parametric, conservative future");
    expect(modelText({ kind: "parametric", requestedPaths: 10000, preset: "custom" })).toBe("Parametric, your own returns and volatilities");
    expect(modelText({ kind: "fixed", requestedPaths: 100 })).toBe("Fixed (test model)");
  });
});

describe("the run header and its banner (§5.5 item 1)", () => {
  const run = { finishedAt: "2026-11-08", createdAt: "2026-11-08", paths: 10000, seed: 1, current: true, engineVersion: "1.0.1", dataVersion: "2026.11.1" };
  const meta = { engineVersion: "1.0.1", dataVersion: "2026.11.1" };

  it("'run 11/08/26 · 10,000 paths · seed 1'", () => {
    expect(runHeaderText(run)).toBe("run 11/08/26 · 10,000 paths · seed 1");
  });

  it("stale: the engine or data moved, or the inputs changed; nothing when current", () => {
    expect(runStaleText(run, meta)).toBeNull();
    expect(runStaleText({ ...run, current: false }, meta)).toBe("Your accounts, profile or this scenario changed since this run");
    expect(runStaleText({ ...run, dataVersion: "2026.11.0" }, meta)).toBe("The engine or its data was updated");
    expect(runStaleText({ ...run, engineVersion: "1.0.0", current: false }, meta)).toBe("The engine or its data was updated");
  });
});

describe("the percentile picker (§5.5 item 4)", () => {
  it("chips 5 to 95 are the stored percentiles; Worst, Best and Typical shortfall", () => {
    const { chips, shortcuts } = percentileChoices(TEN, 50);
    expect(chips.map((c) => c.percentile)).toEqual([5, 10, 25, 50, 75, 90, 95]);
    expect(chips.filter((c) => c.selected).map((c) => c.percentile)).toEqual([50]);
    expect(chips.every((c) => c.stored)).toBe(true);
    // 2 failures of 10 paths: round(100 × 2 ÷ 2 ÷ 10) = 10.
    expect(shortcuts).toEqual([
      { label: "Worst", percentile: 1, selected: false, stored: false },
      { label: "Best", percentile: 99, selected: false, stored: false },
      { label: "Typical shortfall", percentile: 10, selected: false, stored: true },
    ]);
    expect(percentileChoices({ paths: 10, failure: { paths: 0, byYear: [] } }, 50).shortcuts.map((s) => s.label)).toEqual(["Worst", "Best"]);
    // The 1st percentile of 10,000 paths is the 100th worst: 99 failures are all below it, 100 reach it.
    const of10000 = (failures: number) => percentileChoices({ paths: 10000, failure: { paths: failures, byYear: [] } }, 50).shortcuts.map((s) => s.label);
    expect(of10000(99)).toEqual(["Worst", "Best"]);
    expect(of10000(100)).toEqual(["Worst", "Best", "Typical shortfall"]);
  });

  it("typical shortfall: max(1, round(100 × failures ÷ 2 ÷ paths))", () => {
    expect(typicalShortfallPercentile(598, 10000)).toBe(3); // 59,800 ÷ 20,000 = 2.99 → 3
    expect(typicalShortfallPercentile(1, 10000)).toBe(1); // 0.005 → 0 → at least 1
    expect(typicalShortfallPercentile(5, 69)).toBe(4); // 500 ÷ 138 = 3.62 → 4
    expect(typicalShortfallPercentile(25, 1000)).toBe(1); // 2,500 ÷ 2,000 = 1.25 → 1
    expect(typicalShortfallPercentile(30, 1000)).toBe(2); // 1.5 → 2 (half away from zero)
  });

  it("the URL's percentile is an integer 1 to 99, else 50", () => {
    expect(clampPercentile("37")).toBe(37);
    expect(clampPercentile("0")).toBe(50);
    expect(clampPercentile("100")).toBe(50);
    expect(clampPercentile("4.5")).toBe(50);
    expect(clampPercentile(null)).toBe(50);
    expect(clampPercentile(99)).toBe(99);
  });

  it("the caption: 'Path #4,312, ranked 1,000th of 10,000 by ending wealth…'; a historical path by its start year", () => {
    expect(pathCaption({ pathIndex: 4312, rank: 999, source: "stored", table: {} }, 10000)).toBe(
      "Path #4,312, ranked 1,000th of 10,000 by ending wealth. One simulated future, not a forecast, and not the same percentile of every column.",
    );
    expect(pathCaption({ pathIndex: 38, rank: 2, source: "resimulated", table: { historicalStartYear: 1966 } }, 69)).toBe(
      "The path that starts in 1966, ranked 3rd of 69 by ending wealth. One simulated future, not a forecast, and not the same percentile of every column. Re-simulated from the run's frozen input.",
    );
  });
});

describe("the path story in sentences (§3.12, §5.5 item 5)", () => {
  it("the design's failing story: ran out in 2053 at 91 and 88, the first ten years against the median, the order the buckets emptied", () => {
    const story: PathStory = {
      outcome: "failed",
      failureYear: 2053,
      failureAges: [91, 88],
      endingRealCents: "0",
      depletion: [
        { bucket: "taxable", year: 2037 },
        { bucket: "pre_tax", year: 2049 },
        { bucket: "roth", year: 2053 },
      ],
      first10: { realReturnBp: -180, medianRealReturnBp: 310 },
      events: { cuts: 2, raises: 1, freezes: 3, topUps: 0, bandFloors: 0, bandCeilings: 0 },
      belowPlanYears: 7,
      peakTax: { year: 2041, cents: "2345600" },
    };
    expect(pathStoryText(story, "guardrails")).toEqual([
      "The money ran out in 2053, at ages 91 and 88.",
      "Markets returned \u22121.8% a year after inflation over the first 10 retirement years; the median path had +3.1%.",
      "The taxable accounts were empty by 2037, the pre-tax accounts by 2049, the Roth accounts by 2053.",
      "The guardrails cut spending twice, raised it once and skipped the inflation raise 3 times.",
      "Spending was below the plan in 7 years.",
      "The largest federal tax bill was $23,456, in 2041.",
    ]);
    expect(pathStoryText({ ...story, events: { ...story.events, cuts: 0, freezes: 0 } }, "guardrails")).toContain("The guardrails raised spending once.");
  });

  it("R1 through the shared pathStory (OUT-11): funded; cash empty in 2027 and taxable in 2031; no year below plan", () => {
    // R1's fixed model returns 5% at 2.5% inflation: 1.05 ÷ 1.025 = 1.0243902, 243.9 bp, truncated 243 → "+2.4%".
    const lines = pathStoryText(pathStory(R1_YEAR_TABLE), "constant_dollar");
    expect(lines.slice(0, 3)).toEqual([
      "Every year of spending was funded; the plan ended with $1,114,681 in today's dollars.",
      "Markets returned +2.4% a year after inflation over the first 10 retirement years.",
      "The cash accounts were empty by 2027, the taxable accounts by 2031.",
    ]);
    expect(lines.some((l) => l.startsWith("Spending was below the plan"))).toBe(false);
    expect(lines.at(-1)).toMatch(/^The largest federal tax bill was \$[\d,]+, in 20\d\d\.$/);
  });
});

describe("fewer than ten years of markets (RP-2)", () => {
  const story = (first10: PathStory["first10"]) => pathStoryText({ ...pathStory(R1_YEAR_TABLE), first10 }).find((l) => l.startsWith("Markets"));
  it("says how many years the figure covers, and the median's own when they differ", () => {
    expect(story({ realReturnBp: 700, years: 5, medianRealReturnBp: 310, medianYears: 10 })).toBe("Markets returned +7% a year after inflation over the first 5 retirement years; the median path had +3.1% over its first 10.");
    expect(story({ realReturnBp: -180, years: 1, medianRealReturnBp: 310, medianYears: 1 })).toBe("Markets returned \u22121.8% a year after inflation over the first retirement year; the median path had +3.1%.");
    expect(story({ realReturnBp: 700, years: 7 })).toBe("Markets returned +7% a year after inflation over the first 7 retirement years.");
    expect(story({})).toBeUndefined();
  });
});

describe("ages after a death (RP-9)", () => {
  // Person 1, born 1975, fixed age 78: last year 2053. Person 2, born 1977, on the table to 110.
  const people = [
    { birthYear: 1975, longevity: { mode: "fixed", age: 78 } },
    { birthYear: 1977, longevity: { mode: "mortality", sex: "female", adjustYears: 0, maxAge: 110 } },
  ] as const;
  it("a person past their last year has no age, in the summary and the fan's table", () => {
    const at = (medianDepletionYear: number) => summaryView(SimSummary.parse({ ...TEN, failure: { ...TEN.failure, medianDepletionYear } }), people).failure!.text;
    expect(at(2053)).toContain("by 2053 (ages 78 / 76)");
    expect(at(2054)).toContain("by 2054 (ages — / 77)");
    const chart = { labels: ["2053", "2054"], years: [2053, 2054], bands: { p10: [], p25: [], p50: [], p75: [], p90: [] }, axis: "year" as const };
    expect(fanTableRows(chart, people).map((r) => r.ages)).toEqual(["78 / 76", "— / 77"]);
  });
});

describe("the fan's legend and table (§5.5 item 3)", () => {
  it("the legend with and without the path; the table from the chart input", () => {
    expect(fanLegend(false).map((l) => l.label)).toEqual(["10th to 90th percentile", "25th to 75th percentile", "Median"]);
    expect(fanLegend(true).at(-1)).toEqual({ key: "path", label: "This path" });
    const chart = {
      labels: ["66", "67"],
      years: [2028, 2029],
      bands: { p10: ["100000", "100000"], p25: ["150000", "150000"], p50: ["225000", "225000"], p75: ["300000", "300000"], p90: ["500000", "500000"] },
      fundedBp: [10000, 9425],
    };
    expect(fanTableRows(chart)).toEqual([
      { year: 2028, ages: "66", p10: "$1,000.00", p25: "$1,500.00", p50: "$2,250.00", p75: "$3,000.00", p90: "$5,000.00", funded: "100%" },
      { year: 2029, ages: "67", p10: "$1,000.00", p25: "$1,500.00", p50: "$2,250.00", p75: "$3,000.00", p90: "$5,000.00", funded: "94%" },
    ]);
    // By year, the ages come from the people.
    expect(fanTableRows({ ...chart, labels: ["2028", "2029"], axis: "year" }, [{ birthYear: 1962 }, { birthYear: 1964 }])[1]!.ages).toBe("67 / 65");
  });
});
