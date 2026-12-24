import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { PLANNER_DISCLAIMER, RetirementCard as CardData } from "@meridian/shared";
import { text } from "../retirement/testFixtures.js";
import { RetirementCard } from "./RetirementCard.js";

const SCENARIO = "b0000000-0000-4000-8000-000000000001";
const RUN = "d0000000-0000-4000-8000-000000000001";
const done = { id: RUN, finishedAt: "2026-11-08", paths: 10000, successPaths: 9402, successBp: 9402, medianEndingRealCents: "120000000", p10EndingRealCents: "0", baselineAsOf: "2026-11-08", ageDays: 0, stale: { inputsChanged: false, engineChanged: false } };
const card = (patch: Partial<CardData> = {}): CardData => CardData.parse({ state: "ready", scenarioId: SCENARIO, scenarioName: "Base plan", active: null, run: done, issues: 0, ...patch });

const html = (retirement: CardData | null, isViewer = false) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <RetirementCard retirement={retirement} isViewer={isViewer} />
    </MemoryRouter>,
  );

describe("the dashboard's retirement card (§5.8)", () => {
  it("no profile: the owner is asked to set one up, the viewer sees no card", () => {
    expect(html(null)).toMatch(/Plan your retirement.*href="\/retirement\/profile"[^>]*>Set up your retirement profile/);
    expect(html(null, true)).toBe("");
  });

  it("no run yet: the scenario, and how much is to be fixed first", () => {
    const h = html(card({ state: "no_run", run: null, issues: 2 }));
    expect(text(h)).toContain("No simulation yet 2 things to fix before a run Base plan");
    expect(h).toContain(`href="/retirement/scenarios/${SCENARIO}"`);
    expect(text(html(card({ state: "no_run", run: null })))).not.toContain("to fix");
  });

  it("ready: the rate, what it counts, the wealth and the run, with the disclaimer as its title", () => {
    const h = html(card());
    expect(h).toContain('class="dash-hero tone-ok">94%');
    expect(text(h)).toContain("9,402 of 10,000 simulated futures funded the plan Median ending wealth $1.2M, 10th percentile $0 (today's dollars) Base plan · run 11/08/26");
    expect(text(h.replaceAll('title="', ">"))).toContain(PLANNER_DISCLAIMER);
    expect(h).toContain(`href="/retirement?scenario=${SCENARIO}"`);
  });

  it("stale: the reason", () => {
    const h = html(card({ run: { ...done, stale: { inputsChanged: true, engineChanged: false } } }));
    expect(text(h)).toContain("Your accounts, profile or this scenario changed since this run");
  });

  it("running: the progress, with the previous run's figures when there is one", () => {
    const active = { runId: RUN, status: "running" as const, progressBp: 6200 };
    const h = html(card({ state: "running", active }));
    expect(h).toMatch(/<progress[^>]*max="10000" value="6200"/);
    expect(text(h)).toContain("Simulating: 62% Previous run 94%");
    expect(text(html(card({ state: "running", active, run: null })))).not.toContain("Previous run");
  });

  it("failed: a link to the history", () => {
    expect(html(card({ state: "failed", run: null }))).toMatch(/The last run failed.*href="\/retirement\/history"/);
  });
});
