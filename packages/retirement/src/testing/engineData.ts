/**
 * A frozen input of another package (`fixtureSimInput` of @meridian/shared) as this engine accepts
 * it: with the data version the engine carries. `prepare` refuses any other version, and a data
 * edit must not wait for a literal in another package. Tests and the bench only.
 */

import type { SimInput } from "@meridian/shared";
import { DATA_VERSION } from "../version.js";

export function withEngineData(input: SimInput): SimInput {
  return { ...input, data: { version: DATA_VERSION } };
}
