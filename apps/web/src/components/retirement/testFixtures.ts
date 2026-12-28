import { QueryClient } from "@tanstack/react-query";
import { defaultRunSettings, PLANNER_DISCLAIMER, ProfileResponse, RetirementMeta, RetirementProfileDoc } from "@meridian/shared";
import { fixtureBaseline, fixtureProfileDoc, IDS } from "@meridian/shared/src/retirement/testFixtures.js";
import { AUTH_KEY } from "../../lib/auth.js";
import { inlineIssues } from "../../lib/retirementForms.js";
import { RETURN_MODELS_META } from "../../lib/retirementFixtures.js";

/** Shared fixtures of the retirement pages' tests: the inputs design's household on 2026-10-14. */

export const TODAY = "2026-10-14";

export const META: RetirementMeta = RetirementMeta.parse({
  engineVersion: "1.0.1",
  dataVersion: "2026.11.1",
  minStartYear: 2026,
  ruleSets: [{ id: "current_law", label: "Current law" }],
  limits: { minPaths: 100, maxPaths: 25000, defaultPaths: 10000 },
  defaultSettings: defaultRunSettings(),
  returnModels: RETURN_MODELS_META,
  storedPercentiles: [10, 25, 50, 75, 90],
  medicareAge: 65,
  // SSA's retirement-age schedule as the engine serves it; only these two rows are used here.
  fullRetirementAge: [
    { fromBirthYear: 1957, toBirthYear: 1957, years: 66, months: 6 },
    { fromBirthYear: 1960, toBirthYear: null, years: 67, months: 0 },
  ],
  disclaimer: PLANNER_DISCLAIMER,
});

/** The fixture couple's saved profile, with the issues the server would resolve. */
export function savedProfile(patch: Partial<ProfileResponse> = {}): ProfileResponse {
  const doc = patch.doc ?? RetirementProfileDoc.parse(fixtureProfileDoc());
  const baseline = patch.baseline ?? fixtureBaseline();
  const resolved = inlineIssues({ doc, baseline, settings: META.defaultSettings }, META, TODAY);
  return ProfileResponse.parse({
    exists: true,
    revision: 3,
    doc,
    storedSchemaVersion: 2,
    updatedAt: "2026-10-14T12:00:00.000Z",
    baseline,
    baselineStored: true,
    baselineHash: "0".repeat(64),
    baselineAgeDays: 1,
    baselineStale: false,
    effective: resolved.effective ?? null,
    issues: resolved.issues,
    scenarioIssues: [],
    defaultScenarioId: IDS.scenario,
    ...patch,
  });
}

/** `GET /profile` before anything is saved. */
export function noProfile(patch: Partial<ProfileResponse> = {}): ProfileResponse {
  return ProfileResponse.parse({ ...savedProfile(), exists: false, revision: 0, doc: null, updatedAt: null, baselineStored: false, effective: null, issues: [], defaultScenarioId: null, ...patch });
}

export function signedIn(role: "owner" | "viewer" = "owner"): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(AUTH_KEY, { setupRequired: false, authenticated: true, totpRequired: false, totpEnrolled: true, username: "robin", role });
  return qc;
}

/** The visible words of a rendered page. */
export function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}
