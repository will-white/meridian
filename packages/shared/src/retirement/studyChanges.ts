import type { PersonId } from "../enums.js";
import type { MonthKey } from "../months.js";
import { ageMonth } from "./clock.js";
import { diffPatch, effectiveProfileDoc, mergePatch } from "./mergePatch.js";
import type { Person, RetirementProfileDoc } from "./profile.js";
import { resolvePlan, type PlannerEnv, type ResolveResult } from "./resolve.js";
import type { RunSettings } from "./settings.js";
import type { CandidateLabel, RetirementAgeOption, StudyResult, StudySource } from "./studies.js";

/**
 * What a study's choice changes in a plan (Phase 5 optimizers.md §5, §7): a merge patch over the
 * scenario's effective document and the run settings. The study scores a choice through these
 * functions and `applyStudy` saves it through them, so a saved winner is the plan that was scored.
 */
export interface StudyChange {
  /** RFC 7396, over the effective document: a null removes the key, a month typed in the profile included. */
  readonly patch: Record<string, unknown>;
  readonly settings: RunSettings;
}

export function candidateChange(label: CandidateLabel, settings: RunSettings): StudyChange {
  switch (label.type) {
    case "order":
      return { patch: {}, settings: { ...settings, withdrawalOrder: label.order } };
    case "no_conversions":
      return { patch: { rothConversions: null }, settings: { ...settings, conversions: { kind: "schedule" } } };
    case "schedule":
      return { patch: {}, settings: { ...settings, conversions: { kind: "schedule" } } };
    case "conversions":
      return { patch: {}, settings: { ...settings, conversions: label.rule } };
    case "claiming":
      return { patch: { socialSecurity: Object.fromEntries(label.ages.map(({ personId, years, months }) => [personId, { claimAge: { years, months } }])) }, settings };
    case "combined": {
      // The three touch different places: the ages the document's benefits, the others the settings and the listed conversions.
      const converting = candidateChange(label.conversions, { ...settings, withdrawalOrder: label.order });
      return { patch: { ...converting.patch, ...candidateChange({ type: "claiming", ages: label.ages }, settings).patch }, settings: converting.settings };
    }
  }
}

/** Retiring at an option's ages, in the month each is reached; an age reached before the plan starts means the plan's first month. */
export function retirementPatch(
  option: Pick<RetirementAgeOption, "now" | "ages">,
  people: { readonly [id in PersonId]?: Pick<Person, "birthYear" | "birthMonth"> | undefined },
  startMonth: MonthKey,
): Record<string, unknown> {
  const change = ({ personId, age }: { personId: PersonId; age: number }) => {
    const person = people[personId];
    if (person === undefined) throw new RangeError(`retirementPatch: no ${personId} in this household`);
    const past = option.now || ageMonth(person.birthYear, person.birthMonth, age) <= startMonth;
    return [personId, past ? { retirementMonth: startMonth } : { retirementAge: age, retirementMonth: null }] as const;
  };
  return { people: Object.fromEntries(option.ages.map(change)) };
}

/** A typed base spending with its essential part (both a year, in cents). */
export function spendingPatch(annualCents: string, essentialAnnualCents: string): Record<string, unknown> {
  return { spending: { base: { mode: "manual", annualCents }, essential: { mode: "manual", annualCents: essentialAnnualCents } } };
}

/** The key of a safe-spending study's answer (route 30): that study has no list of candidates. */
export const SAFE_SPENDING_KEY = "answer";

/**
 * What the choice `key` of a finished study changes in a plan: a scored candidate, a scored
 * retirement age, or the safe amount. Undefined when the study has no such choice.
 */
export function chosenChange(result: StudyResult, key: string, plan: { doc: RetirementProfileDoc; settings: RunSettings; startMonth: MonthKey }): StudyChange | undefined {
  const { doc, settings, startMonth } = plan;
  const { answer } = result;
  if (answer?.kind === "safe_spending") {
    if (key !== SAFE_SPENDING_KEY || answer.annualCents === undefined || answer.essentialAnnualCents === undefined) return undefined;
    return { patch: spendingPatch(answer.annualCents, answer.essentialAnnualCents), settings };
  }
  if (answer?.kind === "earliest_retirement") {
    const option = answer.options.find((o) => o.key === key && o.status === "scored");
    return option === undefined ? undefined : { patch: retirementPatch(option, doc.people, startMonth), settings };
  }
  const candidate = result.candidates.find((c) => c.key === key && c.status === "scored");
  return candidate === undefined ? undefined : candidateChange(candidate.label, settings);
}

/** A person a choice speaks of whom it no longer fits: gone from the plan, or without a claiming age to choose. */
export interface ChoiceConflict {
  readonly personId: PersonId;
  readonly reason: "no_person" | "no_claim_age";
}

/** The first person the choice `key` cannot be applied to in the plan's effective document `doc`; undefined when it fits. Ask it before `chosenChange`. */
export function choiceConflict(result: StudyResult, key: string, doc: Pick<RetirementProfileDoc, "people" | "socialSecurity">): ChoiceConflict | undefined {
  const label = result.candidates.find((c) => c.key === key)?.label;
  const claims = label?.type === "claiming" || label?.type === "combined" ? label.ages : [];
  const retires = result.answer?.kind === "earliest_retirement" ? (result.answer.options.find((o) => o.key === key)?.ages ?? []) : [];
  for (const { personId } of [...claims, ...retires]) if (doc.people[personId] === undefined) return { personId, reason: "no_person" };
  for (const { personId } of claims) if (doc.socialSecurity[personId]?.mode !== "estimate") return { personId, reason: "no_claim_age" };
  return undefined;
}

/**
 * Resolves the study's scenario again with a change on top (F7). The change goes over the
 * scenario's effective document, and what comes out is stated as overrides of the profile: the same
 * minimal patch a scenario saved with that change would store, so both freeze the same input.
 */
export function createStudyResolver(source: StudySource, env: Omit<PlannerEnv, "engineVersion">): (patch: Record<string, unknown>, settings?: RunSettings) => ResolveResult {
  const { doc, baseline, today, meta } = source;
  const effective = effectiveProfileDoc(doc, source.overrides);
  return (patch, settings = source.settings) => {
    // Overrides that no longer apply are the resolver's to report.
    const overrides = effective.ok ? diffPatch(doc, mergePatch(effective.doc, patch)) : source.overrides;
    return resolvePlan({ doc, baseline, overrides, settings }, { ...env, today, meta });
  };
}
