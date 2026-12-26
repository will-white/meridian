import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import type {
  AuditList,
  BaselinePreviewResponse,
  CompareRunsResponse,
  ComparisonResponse,
  ProfileResponse,
  RetirementMeta,
  RetirementRulesView,
  RunListResponse,
  RunPathResponse,
  ScenarioListResponse,
  ScenarioView,
  SimInput,
  SimRunDetail,
  SimRunView,
  StudyDetail,
  StudyListResponse,
  StudyQuestion,
  StudyRequestResponse,
} from "@meridian/shared";
import { MIN_COMPARED_SCENARIOS } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { retirementKey } from "../../lib/retirementStates.js";
import { isActiveStudy } from "../../lib/retirementStudies.js";

/**
 * Query conventions of the retirement pages (strategies-outputs-web §5.1): keys live under
 * `['retirement', view, params]` (`retirementKey`), and every write calls `invalidateRetirement`.
 */

export const RETIREMENT_STALE_MS = 30_000;

/** After any planner write: every retirement view and the dashboard, whose card shows the default scenario's run. */
export function invalidateRetirement(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: ["retirement"] });
  void qc.invalidateQueries({ queryKey: ["dashboard"] });
}

export const metaKey = retirementKey("meta");
export const profileKey = (today: string) => retirementKey("profile", { today });
export const baselinePreviewKey = (today: string) => retirementKey("baseline-preview", { today });
export const rulesKey = (today: string) => retirementKey("rules", { today });

/** Route 1: versions, rule sets, the return models' facts. It changes only with a new build. */
export function useRetirementMeta(): UseQueryResult<RetirementMeta> {
  return useQuery({ queryKey: metaKey, queryFn: () => api<RetirementMeta>("/retirement/meta"), staleTime: 60 * 60_000 });
}

/** Route 2. The last answer stays while a new date loads, so a form open past midnight keeps its edits. */
export function useRetirementProfile(today: string): UseQueryResult<ProfileResponse> {
  return useQuery({ queryKey: profileKey(today), queryFn: () => api<ProfileResponse>(`/retirement/profile${query({ today })}`), staleTime: RETIREMENT_STALE_MS, placeholderData: keepPreviousData });
}

/** Route 5: what a refresh would change, computed afresh each time the dialog opens. */
export function useBaselinePreview(today: string, enabled: boolean): UseQueryResult<BaselinePreviewResponse> {
  return useQuery({ queryKey: baselinePreviewKey(today), queryFn: () => api<BaselinePreviewResponse>(`/retirement/baseline/preview${query({ today })}`), enabled, staleTime: 0, gcTime: 0 });
}

/** Route 22. */
export function useRetirementRules(today: string): UseQueryResult<RetirementRulesView> {
  return useQuery({ queryKey: rulesKey(today), queryFn: () => api<RetirementRulesView>(`/retirement/rules${query({ today })}`), staleTime: 60 * 60_000 });
}

// ---- Scenarios and runs ----

/** An active run is read again this often on its own page (inputs §5), and this often in a list. */
export const RUN_POLL_MS = 1000;
const LIST_POLL_MS = 2000;
/** One page holds every run retention keeps of a scenario: 20 finished, 20 pinned and the last failed ones. */
const SCENARIO_RUNS = 100;

export const isActiveRun = (run: Pick<SimRunView, "status"> | null | undefined): boolean => run?.status === "queued" || run?.status === "running";

export const scenariosKey = retirementKey("scenarios", { includeArchived: true });
export const scenarioKey = (id: string, today: string) => retirementKey("scenario", { id, today });
export const scenarioHistoryKey = (id: string) => retirementKey("scenario-history", { id });
export const scenarioRunsKey = (scenarioId: string) => retirementKey("runs", { scenarioId });
export const historyKey = retirementKey("runs");
export const comparisonKey = (ids: readonly string[], today: string) => retirementKey("compare", { scenarios: ids.join(","), today });
export const runKey = (id: string) => retirementKey("run", { id });
export const runInputKey = (id: string) => retirementKey("run-input", { id });
export const runPathKey = (id: string, percentile: number) => retirementKey("run-path", { id, percentile });

/** Route 7, archived ones included; empty before a profile exists. */
export function useScenarios(): UseQueryResult<ScenarioListResponse> {
  return useQuery({
    queryKey: scenariosKey,
    queryFn: () => api<ScenarioListResponse>(`/retirement/scenarios${query({ includeArchived: true })}`),
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (q.state.data?.items.some((s) => s.activeRunId !== null) ? LIST_POLL_MS : false),
  });
}

/** Route 9. */
export function useScenario(id: string | undefined, today: string): UseQueryResult<ScenarioView> {
  return useQuery({
    queryKey: scenarioKey(id ?? "", today),
    queryFn: () => api<ScenarioView>(`/retirement/scenarios/${id}${query({ today })}`),
    enabled: id !== undefined,
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (q.state.data?.activeRunId ? LIST_POLL_MS : false),
  });
}

/** Route 31, read again while one of the scenarios is being simulated. The last answer stays while the choice changes. */
export function useComparison(ids: readonly string[], today: string): UseQueryResult<ComparisonResponse> {
  return useQuery({
    queryKey: comparisonKey(ids, today),
    queryFn: () => api<ComparisonResponse>(`/retirement/compare${query({ scenarios: ids.join(","), today })}`),
    enabled: ids.length >= MIN_COMPARED_SCENARIOS,
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (q.state.data?.scenarios.some((s) => s.scenario.activeRunId !== null) ? LIST_POLL_MS : false),
  });
}

/** Route 32 (optimizers.md §8): a run of each scenario on one fresh set of balances. */
export function useRunAll(ids: readonly string[], today: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<CompareRunsResponse>("/retirement/compare/runs", { method: "POST", body: { scenarioIds: ids, today } }),
    onSettled: () => invalidateRetirement(qc),
  });
}

/** The scenario's changes, newest first (`GET /audit`). */
export function useScenarioHistory(id: string) {
  return useInfiniteQuery({
    queryKey: scenarioHistoryKey(id),
    queryFn: ({ pageParam }) => api<AuditList>(`/audit${query({ entity: "scenario", entityId: id, limit: 50, cursor: pageParam })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: RETIREMENT_STALE_MS,
  });
}

export const deletedScenariosKey = retirementKey("deleted-scenarios");

/** The latest deletions of scenarios, for the owner's Deleted list. */
export function useScenarioDeletions(enabled: boolean): UseQueryResult<AuditList> {
  return useQuery({
    queryKey: deletedScenariosKey,
    queryFn: () => api<AuditList>(`/audit${query({ entity: "scenario", action: "delete", limit: 200 })}`),
    enabled,
    staleTime: RETIREMENT_STALE_MS,
  });
}

/** Route 15 for one scenario: every run it still has, newest first. */
export function useScenarioRuns(scenarioId: string | undefined): UseQueryResult<RunListResponse> {
  return useQuery({
    queryKey: scenarioRunsKey(scenarioId ?? ""),
    queryFn: () => api<RunListResponse>(`/retirement/runs${query({ scenarioId, limit: SCENARIO_RUNS })}`),
    enabled: scenarioId !== undefined,
    staleTime: RETIREMENT_STALE_MS,
  });
}

/** Route 15 for every scenario, a page at a time. */
export function useRunHistory() {
  return useInfiniteQuery({
    queryKey: historyKey,
    queryFn: ({ pageParam }) => api<RunListResponse>(`/retirement/runs${query({ limit: 50, cursor: pageParam })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some(isActiveRun)) ? LIST_POLL_MS : false),
  });
}

/** Route 16, read again every second while the run is queued or running. */
export function useRun(id: string | undefined): UseQueryResult<SimRunDetail> {
  return useQuery({
    queryKey: runKey(id ?? ""),
    queryFn: () => api<SimRunDetail>(`/retirement/runs/${id}`),
    enabled: id !== undefined,
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (isActiveRun(q.state.data) ? RUN_POLL_MS : false),
  });
}

/** Route 17: frozen with the run, so it never goes stale. */
export function useRunInput(id: string): UseQueryResult<SimInput> {
  return useQuery({ queryKey: runInputKey(id), queryFn: () => api<SimInput>(`/retirement/runs/${id}/input`), staleTime: Infinity });
}

/** Route 18. The last path stays on the page while another percentile is simulated. */
export function useRunPath(id: string, percentile: number): UseQueryResult<RunPathResponse> {
  return useQuery({
    queryKey: runPathKey(id, percentile),
    queryFn: () => api<RunPathResponse>(`/retirement/runs/${id}/paths/${percentile}`),
    staleTime: Infinity,
    placeholderData: (previous, previousQuery) => ((previousQuery?.queryKey[2] as { id?: string } | undefined)?.id === id ? previous : undefined),
  });
}

// ---- Studies (optimizers.md §8) ----

/** An active study is read again this often (§12). */
const STUDY_POLL_MS = 2000;
/** One page holds every study retention keeps of a scenario: 5 finished and 2 others of each of the 6 kinds. */
const SCENARIO_STUDIES = 50;

export const scenarioStudiesKey = (scenarioId: string) => retirementKey("studies", { scenarioId });
export const newestStudyKey = retirementKey("studies", { limit: 1 });
export const studyKey = (id: string) => retirementKey("study", { id });

/** Route 26 for one scenario: every study it still has, newest first. */
export function useScenarioStudies(scenarioId: string | undefined): UseQueryResult<StudyListResponse> {
  return useQuery({
    queryKey: scenarioStudiesKey(scenarioId ?? ""),
    queryFn: () => api<StudyListResponse>(`/retirement/studies${query({ scenarioId, limit: SCENARIO_STUDIES })}`),
    enabled: scenarioId !== undefined,
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (q.state.data?.items.some(isActiveStudy) ? STUDY_POLL_MS : false),
  });
}

/** The household's newest study: the only one that can be active, since a new one waits for the one before. */
export function useNewestStudy(): UseQueryResult<StudyListResponse> {
  return useQuery({
    queryKey: newestStudyKey,
    queryFn: () => api<StudyListResponse>(`/retirement/studies${query({ limit: 1 })}`),
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (q.state.data?.items.some(isActiveStudy) ? STUDY_POLL_MS : false),
  });
}

/** Route 27. */
export function useStudy(id: string): UseQueryResult<StudyDetail> {
  return useQuery({
    queryKey: studyKey(id),
    queryFn: () => api<StudyDetail>(`/retirement/studies/${id}`),
    staleTime: RETIREMENT_STALE_MS,
    refetchInterval: (q) => (isActiveStudy(q.state.data) ? STUDY_POLL_MS : false),
  });
}

/** After a study was deleted: every view but the study's own, which would only answer 404; coming back to it asks again. */
export function forgetStudy(qc: QueryClient, id: string): void {
  const [area, view, params] = studyKey(id);
  const own = (key: readonly unknown[]) => key[0] === area && key[1] === view && (key[2] as { id?: string } | undefined)?.id === (params as { id: string }).id;
  void qc.invalidateQueries({ queryKey: studyKey(id), refetchType: "none" });
  void qc.invalidateQueries({ queryKey: ["retirement"], predicate: (q) => !own(q.queryKey) });
}

/** Route 25. */
export function useRequestStudy(scenarioId: string, today: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (question: StudyQuestion) => api<StudyRequestResponse>(`/retirement/scenarios/${scenarioId}/studies`, { method: "POST", body: { ...question, today } }),
    onSettled: () => invalidateRetirement(qc),
  });
}
