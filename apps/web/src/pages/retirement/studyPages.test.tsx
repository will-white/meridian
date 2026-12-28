import { QueryClientProvider } from "@tanstack/react-query";
import { ScenarioView, type PlanIssue, type StudyDetail } from "@meridian/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { App } from "../../App.js";
import { exampleComparison } from "../../components/retirement/compareFixtures.js";
import { metaKey, newestStudyKey, profileKey, scenarioKey, scenariosKey, scenarioStudiesKey, studyKey } from "../../components/retirement/queries.js";
import { activeStudy, claimingResult, combinedResult, retirementResult, rothReserveResult, rothResult, sensitivityResult, spendingResult, study } from "../../components/retirement/studyFixtures.js";
import { META, savedProfile, signedIn, text } from "../../components/retirement/testFixtures.js";
import { localToday } from "../../lib/plan.js";

const scenario = exampleComparison().scenarios[0]!.scenario;

function open(url: string, studies: StudyDetail[], o: { role?: "owner" | "viewer"; issues?: PlanIssue[]; none?: boolean; other?: StudyDetail; solo?: boolean } = {}): string {
  const today = localToday();
  const qc = signedIn(o.role ?? "owner");
  const profile = savedProfile();
  qc.setQueryData(metaKey, META);
  qc.setQueryData(profileKey(today), profile);
  qc.setQueryData(scenariosKey, { items: o.none ? [] : [scenario] });
  qc.setQueryData(scenarioKey(scenario.id, today), ScenarioView.parse({ ...scenario, overrides: {}, doc: o.solo ? { ...profile.doc, people: { p1: profile.doc!.people.p1 } } : profile.doc, settings: META.defaultSettings, changes: [], issues: o.issues ?? [], effective: null, inputHash: null, profileRevision: 3 }));
  qc.setQueryData(scenarioStudiesKey(scenario.id), { items: studies });
  qc.setQueryData(newestStudyKey, { items: o.other ? [o.other] : studies.slice(0, 1) });
  for (const s of studies) qc.setQueryData(studyKey(s.id), s);
  const [pathname, search = ""] = url.split("?");
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[{ pathname: pathname!, search: `?${search}` }]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const page = (s: StudyDetail, role: "owner" | "viewer" = "owner") => text(open(`/retirement/decisions/${s.id}`, [s], { role }));
const count = (t: string, what: string) => t.split(what).length - 1;

describe("the Decisions page (optimizers.md §12)", () => {
  it("seven questions without an answer: the owner can run each, the viewer sees no control", () => {
    const owner = open("/retirement/decisions", []);
    expect(count(text(owner), "No answer yet.")).toBe(7);
    expect(count(owner, 'type="submit"')).toBe(7);
    expect(text(owner)).toContain("Futures that must be funded (%)");
    const viewer = open("/retirement/decisions", [], { role: "viewer" });
    expect(count(text(viewer), "No answer yet.")).toBe(7);
    expect(viewer).not.toContain("<form");
    expect(viewer).not.toContain("disabled");
  });

  it("no plan; a plan with an error links to its place and stops every study", () => {
    expect(text(open("/retirement/decisions", [], { none: true }))).toContain("Set up your profile");
    expect(text(open("/retirement/decisions", [], { none: true, role: "viewer" }))).not.toContain("Set up your profile");
    const broken = open("/retirement/decisions", [], { issues: [{ code: "x", severity: "error", path: "settings.paths", message: "Too many paths" }] });
    expect(text(broken)).toContain("This plan cannot be simulated yet. Too many paths Open the run settings");
    expect(count(text(broken), "The plan has an error to fix first")).toBe(7);
  });

  it("the latest answer with its date and stale mark, and one failed since", () => {
    const t = text(open("/retirement/decisions", [study(rothResult(), { id: "e0000000-0000-4000-8000-000000000009", status: "failed", errorCode: "timeout", result: null }), study(rothResult(), { current: false })]));
    expect(t).toContain("beats not converting. 10/14/26 · Most left after tax Your plan or the planner changed since this ran. See the answer");
    expect(t).toContain("longer than its time limit");
  });

  it("the person to ask about comes from the scenario: a plan for one offers no choice, though the profile has two and the last study asked about the other", () => {
    const asked = study(retirementResult(), { question: { kind: "earliest_retirement", params: { who: "p2", targetBp: 9000 } } });
    expect(text(open("/retirement/decisions", [asked]))).toContain("Both, by the same number of years");
    expect(text(open("/retirement/decisions", [asked], { solo: true }))).not.toContain("Both, by the same number of years");
  });

  it("while one runs its card shows it and the others wait, for another scenario's study too", () => {
    const html = open("/retirement/decisions", [activeStudy(rothResult())]);
    expect(text(html)).toContain("Looking at every choice Cancel");
    expect(count(text(html), "One study at a time")).toBe(6);
    expect(text(open("/retirement/decisions", [activeStudy(rothResult())], { role: "viewer" }))).not.toContain("Cancel");
    const other = text(open("/retirement/decisions", [], { other: activeStudy(rothResult(), { scenarioId: "b0000000-0000-4000-8000-000000000002", scenarioName: "Convert" }) }));
    expect(other).toContain("A study of Convert is running.");
    expect(count(other, "One study at a time")).toBe(7);
  });
});

describe("a study's page", () => {
  it("conversions: the verdict, the check, the choices, the taxes, the heirs and the way to keep it", () => {
    const t = page(study(rothResult()));
    for (const part of ["Should I convert to Roth?", "leaves about $1,010,000 more after tax", "Does it hold up?", "Every choice tried", "more futures fail", "Taxes over a lifetime", "If your heirs pay another rate", "Save as a scenario", "1 for the search, 2147483649 for the fresh futures", "Change it in the run settings", "Delete this study"]) expect(t).toContain(part);
  });

  it("a choice that did not hold on fresh futures is told, with the way the next one was checked", () => {
    const t = page(study(rothReserveResult()));
    for (const part of ["led the search, but did not hold on fresh futures", "Did not hold: ", "by a stricter measure", "1 for the search, 2415919105 for the fresh futures, 2147483649 for the choice that did not hold"]) expect(t).toContain(part);
    expect(page(study(rothResult()))).not.toContain("by a stricter measure");
  });

  it("the viewer reads the same and changes nothing", () => {
    const t = page(study(rothResult()), "viewer");
    expect(t).toContain("Every choice tried");
    for (const control of ["Save as a scenario", "Delete", "Run again", "Change it in"]) expect(t).not.toContain(control);
  });

  it("claiming, spending, retirement and sensitivity", () => {
    const html = open(`/retirement/decisions/${study(claimingResult()).id}`, [study(claimingResult())]);
    expect(html).toContain('scope="colgroup"');
    expect(text(html)).toContain("Show all 9");
    expect(text(html)).toContain("Choose the mortality table");
    expect(page(study(spendingResult()))).toContain("What this many paths cannot tell apart");
    expect(page(study(retirementResult()))).toContain("When should we claim?");
    const s = page(study(sensitivityResult()));
    expect(s).toContain("What each change does to the futures funded");
    expect(s).not.toContain("Save as a scenario");
  });

  it("combined: what to change and what each part brings, the check, what it depends on, the rules it rests on", () => {
    const t = page(study(combinedResult()));
    for (const part of ["What works best together?", "What to change", "On its own", "Its share", "All together", "Does it hold up?", "What it depends on", "Returns 1 point lower a year", "The last round", "The search ran 344 combinations", "If your heirs pay another rate", "Social Security received", "not a forecast", "Save as a scenario"]) expect(t).toContain(part);
    expect(t).not.toContain("This study changes one thing");
    expect(open(`/retirement/decisions/${study(combinedResult()).id}`, [study(combinedResult())])).toContain('href="/retirement/rules"');
    const viewer = page(study(combinedResult()), "viewer");
    expect(viewer).toContain("What to change");
    for (const control of ["Save as a scenario", "Delete", "Run again", "Change it in"]) expect(viewer).not.toContain(control);
    expect(page(activeStudy(combinedResult()))).toContain("Searching the combinations");
    // A choice the fresh futures did not confirm is not something to change.
    expect(page(study(combinedResult({ verdict: "not_confirmed" })))).toContain("What led the search");
    const plan = page(study(combinedResult({ winnerKey: "plan", verdict: "naive_best", confirm: undefined, combined: { combinations: 13122, tried: 344, parts: [], conditions: [] } })));
    expect(plan).toContain("No other combination beat your plan as it is.");
    for (const card of ["What to change", "What it depends on"]) expect(plan).not.toContain(card);
  });

  it("running, stalled, failed, cancelled and out of date", () => {
    expect(page(activeStudy(rothResult()))).toContain("Bank syncs go on meanwhile; other runs and studies wait until this finishes.");
    expect(page(activeStudy(rothResult(), { stalled: true }))).toContain("The worker stopped answering Cancel");
    const failed = study(rothResult(), { status: "failed", errorCode: "worker_crashed", result: null });
    expect(page(failed)).toContain("Run again");
    expect(page(failed, "viewer")).not.toContain("Run again");
    expect(page(study(rothResult(), { status: "cancelled", result: null }))).toContain("This study was cancelled.");
    expect(page(study(rothResult(), { current: false }))).toContain("Your plan or the planner changed since this ran.");
  });
});
