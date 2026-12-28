/**
 * The planner environment the resolver takes (inputs-and-data §6.1, seams C13): the engine's facts
 * and functions, in the shape of the shared package, which never imports the engine (C47). The API
 * and the worker resolve plans with this one, so both freeze the same input.
 */

import type { PlannerEnv } from "@meridian/shared";
import { validateInput } from "./prepare.js";
import { TAX_DATA_FIRST_YEAR, contributionLimit, listTaxRuleSets } from "./tax/index.js";
import { DATA_VERSION, ENGINE_VERSION } from "./version.js";

export function realPlannerEnv(): PlannerEnv {
  return {
    engineVersion: ENGINE_VERSION,
    dataVersion: DATA_VERSION,
    ruleSets: listTaxRuleSets().map((r) => r.id),
    minStartYear: TAX_DATA_FIRST_YEAR,
    contributionLimit: (year, age, kind) => contributionLimit(year, age, kind),
    validateInput,
  };
}
