import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditEntryView, defaultRunSettings, RetirementProfileDoc, RunPathResponse, ScenarioSummary, ScenarioView, SimRunDetail, type SimRunView } from "@meridian/shared";
import { exampleFanSeries, exampleSimSummary, exampleYearTable, fixtureProfileDoc, fixtureSimInput, IDS } from "@meridian/shared/src/retirement/testFixtures.js";
import { App } from "../../App.js";
import { deletedScenariosKey, historyKey, metaKey, profileKey, runInputKey, runKey, runPathKey, scenarioHistoryKey, scenarioKey, scenarioRunsKey, scenariosKey } from "../../components/retirement/queries.js";
import { META, savedProfile, signedIn, text, TODAY } from "../../components/retirement/testFixtures.js";
import { YearDetail } from "../../components/retirement/YearDrawer.js";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 14, 12) });
});
afterAll(() => {
  vi.useRealTimers();
});

const RUN = "d0000000-0000-4000-8000-000000000001";
const OLDER = "d0000000-0000-4000-8000-000000000002";
const OTHER = "b0000000-0000-4000-8000-0000000000aa";

function run(patch: Partial<SimRunDetail> = {}): SimRunDetail {
  return SimRunDetail.parse({
    id: RUN,
    scenarioId: IDS.scenario,
    scenarioName: "Base plan",
    status: "done",
    cancelRequested: false,
    stalled: false,
    paths: 10,
    pathsDone: 10,
    progressBp: 10000,
    seed: 1,
    returnModel: "bootstrap",
    strategy: "constant_dollar",
    taxRuleSet: "current_law",
    baselineAsOf: "2026-10-13",
    dataVersion: "2026.11.1",
    engineVersion: "1.0.1",
    threads: 2,
    inputHash: "0".repeat(64),
    successPaths: 8,
    successBp: 8000,
    medianEndingRealCents: "98000000",
    p10EndingRealCents: "0",
    errorCode: null,
    errorMessage: null,
    pinned: false,
    note: null,
    createdAt: "2026-10-14T12:00:00.000Z",
    startedAt: "2026-10-14T12:00:00.000Z",
    finishedAt: "2026-10-14T12:00:02.000Z",
    durationMs: 1900,
    current: true,
    summary: exampleSimSummary(),
    fan: exampleFanSeries(),
    warnings: [{ code: "x", message: "The engine says a word" }],
    storedPercentiles: [5, 10, 25, 50, 75, 90, 95],
    ...patch,
  });
}
const unfinished = { summary: null, fan: null, warnings: [], successBp: null, successPaths: null, medianEndingRealCents: null, p10EndingRealCents: null, finishedAt: null, durationMs: null } satisfies Partial<SimRunDetail>;

function summary(patch: Partial<ScenarioSummary> = {}): ScenarioSummary {
  return ScenarioSummary.parse({ id: IDS.scenario, name: "Base plan", notes: null, isDefault: true, archived: false, position: 0, revision: 2, updatedAt: "2026-10-14T12:00:00.000Z", changeCount: 0, latestRun: null, activeRunId: null, ...patch });
}
function view(patch: Partial<ScenarioView> = {}): ScenarioView {
  return ScenarioView.parse({ ...summary(), overrides: {}, doc: RetirementProfileDoc.parse(fixtureProfileDoc()), changes: [], settings: defaultRunSettings(), issues: [], inputHash: null, profileRevision: 3, ...patch });
}

interface Loaded {
  role?: "owner" | "viewer";
  scenarios?: ScenarioSummary[];
  deletions?: AuditEntryView[];
  scenario?: ScenarioView;
  runs?: SimRunDetail[];
  state?: unknown;
}

function open(url: string, o: Loaded = {}): string {
  const qc = signedIn(o.role);
  qc.setQueryData(metaKey, META);
  qc.setQueryData(profileKey(TODAY), savedProfile());
  qc.setQueryData(scenariosKey, { items: o.scenarios ?? [summary()] });
  qc.setQueryData(deletedScenariosKey, { items: o.deletions ?? [], nextCursor: null });
  const s = o.scenario ?? view();
  qc.setQueryData(scenarioKey(s.id, TODAY), s);
  const runs = o.runs ?? [];
  qc.setQueryData(scenarioRunsKey(IDS.scenario), { items: runs as SimRunView[], nextCursor: null });
  qc.setQueryData(historyKey, { pages: [{ items: runs, nextCursor: null }], pageParams: [undefined] });
  for (const r of runs) {
    qc.setQueryData(runKey(r.id), r);
    qc.setQueryData(runInputKey(r.id), fixtureSimInput());
    for (const p of [10, 50]) qc.setQueryData(runPathKey(r.id, p), RunPathResponse.parse({ percentile: p, rank: 5, pathIndex: 4, endingRealCents: "98341463", depletionYear: null, source: "stored", table: exampleYearTable() }));
  }
  const [pathname, search] = url.split("?");
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[{ pathname: pathname!, search: search ? `?${search}` : "", state: o.state }]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the Results page (§5.5)", () => {
  it("is the Retirement section's first page: without a profile a link to set one up", () => {
    expect(text(open("/retirement", { scenarios: [] }))).toContain("Set up your retirement profile to run a plan. Set up your profile");
    const viewer = text(open("/retirement", { role: "viewer", scenarios: [] }));
    expect(viewer).toContain("No retirement plan has been set up yet");
    expect(viewer).not.toContain("Set up your profile");
  });

  it("without a run: a link to the run settings", () => {
    expect(open("/retirement")).toMatch(new RegExp(`No run yet for this scenario\\. <a href="/retirement/scenarios/${IDS.scenario}\\?tab=settings"[^>]*>Run settings`));
  });

  it("a finished run: the summary, chart, percentiles, story, years and assumptions", () => {
    const html = open("/retirement", { runs: [run()] });
    const t = text(html);
    expect(html).toMatch(/class="ret-hero tone-\w+">80%/);
    expect(t).toContain("8 of 10");
    expect(t).toContain("Portfolio at the end of each year, today's dollars");
    expect(t).toMatch(/Show as table.*10th to 90th percentile 25th to 75th percentile Median This path/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Median<\/button>/);
    expect(t).toContain("What happened on this path");
    expect(t).toContain("Export CSV");
    expect(t).toContain("$983,415"); // the year's ending portfolio in today's dollars
    expect(t).toContain("Balances as of 10/13/26 · engine 1.0.1 · data 2026.11.1");
    expect(t).toContain("The engine says a word");
    expect(t).toContain("Run again");
    expect(t).not.toContain("Previous run");
  });

  it("the unit and the percentile come from the address", () => {
    const html = open("/retirement?dollars=nominal&p=10", { runs: [run()] });
    expect(text(html)).toContain("$1,008,000");
    expect(html).toMatch(/aria-pressed="true"[^>]*>10th<\/button>/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Nominal<\/button>/);
  });

  it("an active run shows its progress and Cancel, with the last finished run below", () => {
    const active = run({ ...unfinished, status: "running", pathsDone: 4, progressBp: 4000 });
    const t = text(open("/retirement", { runs: [active, run({ id: OLDER })] }));
    expect(t).toMatch(/Simulating Cancel 40% · 4 of 10 paths · .*Previous run.*80%/);
    const viewer = text(open("/retirement", { role: "viewer", runs: [active, run({ id: OLDER })] }));
    expect(viewer).toMatch(/Simulating 40%/);
    expect(viewer).not.toMatch(/\bCancel\b|Run again/);
  });

  it("a failed run says why; a cancelled one that it was", () => {
    const failed = text(open("/retirement", { runs: [run({ ...unfinished, status: "failed", errorCode: "worker_crashed", errorMessage: "exit 137" }), run({ id: OLDER })] }));
    expect(failed).toContain("The worker stopped while it was simulating this plan");
    expect(failed).toContain("Run again");
    expect(failed).toContain("Previous run");
    expect(text(open("/retirement", { runs: [run({ ...unfinished, status: "cancelled" })] }))).toContain("This run was cancelled.");
  });

  it("after Run: a reused run says so, and the refreshed balances are listed", () => {
    const state = { runNotice: { reusedText: "Identical inputs, showing the run from 10/14/26", changes: ["Brokerage +$120"] } };
    const t = text(open(`/retirement/runs/${RUN}`, { runs: [run()], state }));
    expect(t).toContain("Identical inputs, showing the run from 10/14/26.");
    expect(t).toContain("The starting balances were refreshed: 1 change Brokerage +$120");
    expect(text(open(`/retirement/runs/${RUN}`, { runs: [run()], state: { runNotice: "x" } }))).toContain("80%");
  });

  it("RP-5: a stale run says what changed; while a new run is under way it does not ask for one", () => {
    const stale = run({ id: OLDER, current: false });
    expect(text(open(`/retirement/runs/${OLDER}`, { runs: [stale] }))).toContain("Your accounts, profile or this scenario changed since this run. Run the plan again to bring it up to date.");
    const t = text(open("/retirement", { runs: [run({ ...unfinished, status: "running", pathsDone: 4, progressBp: 4000 }), stale], scenarios: [summary({ activeRunId: RUN })] }));
    expect(t).toContain("changed since this run.");
    expect(t).not.toContain("Run the plan again");
  });

  it("the year's drawer lists where the money came from and went", () => {
    const table = exampleYearTable();
    const t = text(renderToStaticMarkup(<YearDetail row={table.rows[0]!} accounts={table.accounts} people={["Alex"]} dollars="nominal" />));
    expect(t).toMatch(/Came from .*\$40,000\.00.*Total \$40,000\.00.*Went to .*\$40,000\.00.*Total \$40,000\.00/);
    expect(t).toContain("What you were taxed on");
    expect(t).toContain("filing single · nominal dollars");
  });
});

describe("the scenario list (§5.3)", () => {
  const other = summary({ id: OTHER, name: "Retire at 62", isDefault: false, changeCount: 2, notes: "Early" });

  it("the default alone comes with what a scenario is; others can be made default, archived and deleted", () => {
    expect(text(open("/retirement/scenarios"))).toMatch(/New scenario A scenario is a set of changes.*Base plan default.*No changes · No run yet Duplicate Rename (?!Make default)/);
    const t = text(open("/retirement/scenarios", { scenarios: [summary(), other, summary({ id: OLDER, name: "Old idea", isDefault: false, archived: true })] }));
    expect(t).toContain("Retire at 62 Results 2 changes · No run yet Early Duplicate Rename Make default Archive Delete");
    expect(t).toMatch(/Archived \(1\) Old idea Results .* Duplicate Restore Delete/);
  });

  it("a deleted scenario is offered back to the owner, not to a viewer", () => {
    const deletions = [AuditEntryView.parse({ id: RUN, at: "2026-10-14T12:00:00.000Z", userId: null, username: "robin", batchId: RUN, entity: "scenario", entityId: OLDER, action: "delete", before: { name: "Old idea" }, after: null })];
    expect(text(open("/retirement/scenarios", { deletions }))).toMatch(/Deleted \(1\) Restoring brings back .* not its runs or studies\. Old idea Deleted .* by robin Restore/);
    expect(text(open("/retirement/scenarios"))).not.toContain("Deleted (");
    expect(text(open("/retirement/scenarios", { role: "viewer", deletions }))).not.toContain("Old idea");
  });

  it("without a profile there is none to list", () => {
    expect(text(open("/retirement/scenarios", { scenarios: [] }))).toContain("Set up your profile");
  });

  it("the viewer only opens them", () => {
    const t = text(open("/retirement/scenarios", { role: "viewer", scenarios: [summary(), other] }));
    expect(t).toContain("Retire at 62");
    expect(t).not.toMatch(/New scenario|Duplicate|Rename|Make default|Archive|Delete/);
  });
});

describe("the scenario editor (§5.3, §5.4)", () => {
  const url = `/retirement/scenarios/${IDS.scenario}`;
  const changed = () => {
    const doc = RetirementProfileDoc.parse(fixtureProfileDoc());
    const age = doc.people.p1.retirementAge - 3;
    return view({ doc: { ...doc, people: { ...doc.people, p1: { ...doc.people.p1, retirementAge: age } } }, overrides: { people: { p1: { retirementAge: age } } }, changeCount: 1 });
  };

  it("each change is a chip with Reset, and its field shows the profile's value", () => {
    const html = open(url, { scenario: changed() });
    expect(text(html)).toMatch(/What this scenario changes .*Reset Reset everything to the profile/);
    expect(html).toMatch(/Profile: .*Reset to profile/);
    expect(html).toMatch(/<button type="button" disabled="">Save<\/button>/);
    expect(text(open(url))).toContain("Nothing: it is your profile as it stands.");
  });

  it("the viewer reads the changes and the settings without a control", () => {
    const html = open(url, { role: "viewer", scenario: changed() });
    expect(html).not.toMatch(/<input\b|<select\b/);
    expect(text(html)).not.toMatch(/\bReset\b|\bSave\b|Keep the starting values|Name and notes/);
    const settings = open(`${url}?tab=settings`, { role: "viewer" });
    expect(settings).not.toMatch(/<input\b|<select\b/);
    expect(text(settings)).toMatch(/Paths 10,000 Seed 1/);
  });

  it("run settings: the models, five strategies with their hints, the order, the rule set and the threads", () => {
    const html = open(`${url}?tab=settings`, { scenario: view({ latestRun: run() }) });
    const t = text(html);
    for (const s of ["Historical sequences", "Block bootstrap", "Parametric", "Constant inflation-adjusted", "Fixed percentage", "Guardrails", "Variable percentage", "Floor and ceiling"]) expect(t).toContain(s);
    expect(t).toContain("Your plan spends");
    expect(t).toContain("Cash, then taxable, then pre-tax, then Roth; penalties last.");
    expect(t).toContain("Current law");
    expect(t).toContain("2 in the latest run (set by the server)");
    expect(html).toMatch(/name="ret-model" checked=""\/?>.*Block bootstrap/);
  });

  it("historical: the cohort choice, and no path count to type; custom returns: every mean and volatility", () => {
    const historical = open(`${url}?tab=settings`, { scenario: view({ settings: { ...defaultRunSettings(), returnModel: { kind: "historical", cohorts: "complete" } } }) });
    expect(historical).toMatch(/name="ret-cohorts" checked=""\/?> Complete stretches of history only/);
    expect(historical).toMatch(/id="ret-set-paths"[^>]*disabled=""/);
    const custom = open(`${url}?tab=settings`, { scenario: view({ settings: { ...defaultRunSettings(), returnModel: { kind: "parametric", preset: "custom", params: META.returnModels.historyStartParams } } }) });
    for (const a of ["stocks", "bonds", "bills", "inflation"]) for (const f of ["mean", "vol"]) expect(custom).toContain(`id="ret-set-custom-${a}-${f}"`);
  });

  it("Run is refused with the plan's first error", () => {
    const html = open(url, { scenario: view({ issues: [{ code: "no_accounts", severity: "error", path: "accounts", message: "No account is included in the plan" }] }) });
    expect(html).toMatch(/<button type="button" disabled="">Run<\/button>/);
    expect(text(html)).toContain("No account is included in the plan");
  });

  it("changes that no longer fit the profile are said, and can be replaced", () => {
    const html = open(url, { scenario: view({ doc: null, overrides: { people: { p1: { retirementAge: "soon" } } } }) });
    expect(text(html)).toContain("This scenario's changes no longer fit the profile");
    expect(html).toMatch(/<button type="button">Save<\/button>/);
  });

  it("the history lists each change with Revert for the owner", () => {
    const open2 = (role: "owner" | "viewer") => {
      const qc = signedIn(role);
      qc.setQueryData(metaKey, META);
      qc.setQueryData(profileKey(TODAY), savedProfile());
      qc.setQueryData(scenarioKey(IDS.scenario, TODAY), view());
      const at = (seed: number) => ({ name: "Base plan", notes: null, isDefault: true, archived: false, position: 0, overrides: {}, settings: { ...defaultRunSettings(), seed } });
      qc.setQueryData(scenarioHistoryKey(IDS.scenario), { pages: [{ items: [{ id: RUN, at: "2026-10-14T12:00:00.000Z", username: "robin", entity: "scenario", entityId: IDS.scenario, action: "update", before: at(1), after: at(2), batchId: null }], nextCursor: null }], pageParams: [undefined] });
      return text(
        renderToStaticMarkup(
          <QueryClientProvider client={qc}>
            <MemoryRouter initialEntries={[`${url}?tab=history`]}>
              <App />
            </MemoryRouter>
          </QueryClientProvider>,
        ),
      );
    };
    expect(open2("owner")).toMatch(/robin Revert to before this Seed: 1 → 2/);
    expect(open2("viewer")).toMatch(/robin Seed: 1 → 2/);
  });
});

describe("the run history (§5.6)", () => {
  it("one row a run with its note and actions; a failure says why; empty it says so", () => {
    const failed = run({ ...unfinished, id: OLDER, status: "failed", errorCode: "result_invalid", errorMessage: "x" });
    const t = text(open("/retirement/history", { runs: [run({ pinned: true, note: "Before the raise" }), failed] }));
    expect(t).toMatch(/Base plan pinned Before the raise Done 80% \$980,000 .*engine 1\.0\.1, data 2026\.11\.1 Pin and note Delete/);
    expect(t).toContain("its result failed a check and was not saved");
    expect(text(open("/retirement/history"))).toContain("No runs yet.");
  });

  it("RP-6, RP-7: runs of one day differ by their time of day, for a screen reader too; an active one has its bar", () => {
    const at = (h: number, m: number) => new Date(2026, 9, 14, h, m).toISOString();
    const html = open("/retirement/history", { runs: [run({ ...unfinished, id: OLDER, status: "running", pathsDone: 4, progressBp: 4000, startedAt: at(15, 7) }), run({ startedAt: at(9, 30) })] });
    expect(text(html)).toMatch(/10\/14\/26 3:07 PM .*10\/14\/26 9:30 AM/);
    for (const label of ["10/14/26 9:30 AM: open the Base plan run", "Pin and note: Base plan run of 10/14/26 9:30 AM", "Delete: Base plan run of 10/14/26 9:30 AM", "Cancel: Base plan run of 10/14/26 3:07 PM"]) expect(html).toContain(`aria-label="${label}"`);
    expect(html.match(/<progress/g)).toHaveLength(1);
    expect(html).toMatch(/<progress[^>]*max="10000" value="4000"/);
  });

  it("an active run can be cancelled, not deleted; the viewer has no action", () => {
    const active = run({ ...unfinished, status: "running", pathsDone: 4, progressBp: 4000 });
    const t = text(open("/retirement/history", { runs: [active] }));
    expect(t).toContain("Running 40%");
    expect(t).toMatch(/Pin and note Cancel/);
    expect(t).not.toContain("Delete");
    expect(text(open("/retirement/history", { role: "viewer", runs: [active] }))).not.toMatch(/Pin and note|Cancel|Actions/);
  });
});
