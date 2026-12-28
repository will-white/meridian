import { QueryClientProvider } from "@tanstack/react-query";
import { SimRunDetail, type ComparisonResponse, type ScenarioSummary } from "@meridian/shared";
import { exampleFanSeries } from "@meridian/shared/src/retirement/testFixtures.js";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { App } from "../../App.js";
import { COMPARE_IDS as ID, exampleComparison, unpaired } from "../../components/retirement/compareFixtures.js";
import { comparisonKey, metaKey, profileKey, runKey, scenariosKey } from "../../components/retirement/queries.js";
import { META, savedProfile, signedIn, text } from "../../components/retirement/testFixtures.js";
import { localToday } from "../../lib/plan.js";
import { compareHref } from "../../lib/retirementCompare.js";

const TWO = [ID.base, ID.convert];
function open(url: string, c: ComparisonResponse = exampleComparison(), role: "owner" | "viewer" = "owner", items: ScenarioSummary[] = c.scenarios.map((s) => s.scenario)): string {
  const today = localToday();
  const qc = signedIn(role);
  qc.setQueryData(metaKey, META);
  qc.setQueryData(profileKey(today), savedProfile());
  qc.setQueryData(scenariosKey, { items });
  qc.setQueryData(comparisonKey(TWO, today), c);
  for (const s of c.scenarios) if (s.run) qc.setQueryData(runKey(s.run.id), SimRunDetail.parse({ ...s.run, summary: s.summary, fan: exampleFanSeries(), warnings: [], storedPercentiles: [50] }));
  const [pathname, search = ""] = url.split("?");
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[{ pathname: pathname!, search: `?${search}` }]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the comparison page (optimizers.md §11, §12)", () => {
  it("what changed, the figures and the medians of two paired runs, without a warning or a Run button", () => {
    const t = text(open(compareHref(TWO)));
    expect(t).toContain("Convert against Base plan");
    expect(t).toContain("Funded in 24 more futures of 10,000.");
    expect(t).toContain("Ending wealth, median $2,000,000 $2,310,000");
    expect(t).toContain("Median portfolio at the end of each year");
    expect(t).not.toContain("Run all on the same balances");
  });

  it("different balances: the reason and, for the owner only, one run for all", () => {
    const c = unpaired([{ code: "baseline_differs", first: "2026-11-08", other: "2026-12-20" }]);
    const owner = text(open(compareHref(TWO), c));
    expect(owner).toContain("Convert: different starting balances: 11/08/26 and 12/20/26");
    expect(owner).toContain("Run all on the same balances");
    expect(owner).not.toContain("on average");
    const viewer = text(open(compareHref(TWO), c, "viewer"));
    expect(viewer).toContain("different starting balances");
    expect(viewer).not.toContain("Run all");
  });

  it("fewer than two chosen; one scenario only; none", () => {
    expect(text(open("/retirement/compare"))).toContain("Choose 2 to 4 scenarios to compare.");
    const c = exampleComparison();
    expect(text(open("/retirement/compare", c, "owner", [c.scenarios[0]!.scenario]))).toContain("There is one scenario.");
    expect(text(open("/retirement/compare", c, "owner", []))).toContain("Set up your retirement profile");
  });

  it("the Scenarios page links to it when there is something to compare", () => {
    expect(open("/retirement/scenarios")).toContain('href="/retirement/compare"');
    expect(open("/retirement/scenarios", undefined, "viewer")).toContain('href="/retirement/compare"');
    expect(open("/retirement/scenarios", undefined, "owner", [exampleComparison().scenarios[0]!.scenario])).not.toContain('href="/retirement/compare"');
  });
});
