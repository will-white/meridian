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
};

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
  return sha256Hex(canonicalJson({ kind, params, base: hashableInput(base), ...(RESOLVES_AGAIN[kind] ? { source: hashableSource(source) } : {}) }));
}
