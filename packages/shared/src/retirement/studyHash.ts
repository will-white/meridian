import { sha256Hex } from "../crypto.js";
import { canonicalJson, hashableInput } from "./freeze.js";
import { effectiveProfileDoc } from "./mergePatch.js";
import type { StudyInput, StudyKind, StudySource } from "./studies.js";

/** Studies whose candidates are resolved from the documents again, so more than the frozen plan decides their answer. */
const RESOLVES_AGAIN: Readonly<Record<StudyKind, boolean>> = {
  // Another order changes the settings only, and other spending two figures of the frozen plan.
  withdrawal_order: false,
  safe_spending: false,
  roth_conversion: true,
  claiming: true,
  earliest_retirement: true,
  sensitivity: true,
  combined: true,
};

/**
 * The version of a kind's search, where it has changed since the first: a stored answer of an
 * earlier search is no longer the one the same question gets, while the engine, and with it every
 * run, is the same. Version 2 of the Roth search follows good rules further, version 3 of it
 * and 2 of the combined one go on when their best fail on the full count. The next of each
 * checks reserve choices when the first does not hold on fresh paths, and the last, which the
 * few orders do not need, looks at more of them when the first few fail on the full count (docs/improvements.md).
 */
const SEARCH_VERSION: Partial<Readonly<Record<StudyKind, number>>> = { withdrawal_order: 2, roth_conversion: 5, claiming: 3, combined: 4 };

/**
 * What the resolver reads besides the settings: the scenario's effective document (its overrides
 * may hold nulls, which canonical JSON refuses) and the baseline without its dates, its own and each
 * account's (with what they were read from). They decide the plan's start, which the frozen plan
 * holds, and the warnings about old balances: with them every study would be out of date the next
 * morning.
 */
function hashableSource({ doc, overrides, baseline }: StudySource): unknown {
  const effective = effectiveProfileDoc(doc, overrides);
  if (!effective.ok) throw new RangeError(`studyHash: the overrides do not apply at ${effective.path}: ${effective.message}`);
  const { asOf: _asOf, today: _today, computedAt: _computedAt, accounts, ...rest } = baseline;
  const undated = accounts.map(({ valuationDate: _date, valuationBasis: _basis, stale: _stale, ...account }) => account);
  return { doc: effective.doc, baseline: { ...rest, accounts: undated } };
}

/** `plan_study.study_hash`: SHA-256 of the question and everything its answer rests on, lower-case hex. */
export function studyHash(input: StudyInput): Promise<string> {
  const { kind, params, base, source } = input;
  const search = SEARCH_VERSION[kind];
  return sha256Hex(canonicalJson({ kind, params, base: hashableInput(base), ...(search === undefined ? {} : { search }), ...(RESOLVES_AGAIN[kind] ? { source: hashableSource(source) } : {}) }));
}
