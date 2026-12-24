import { keepPreviousData, useQuery, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { BaselinePreviewResponse, ProfileResponse, RetirementMeta, RetirementRulesView } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { retirementKey } from "../../lib/retirementStates.js";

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
