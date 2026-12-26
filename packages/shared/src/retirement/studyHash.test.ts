import { describe, expect, it } from "vitest";
import { sha256Hex } from "../crypto.js";
import { canonicalJson, hashableInput } from "./freeze.js";
import { studyHash } from "./studyHash.js";
import type { StudyInput, StudyQuestion } from "./studies.js";
import { fixtureResolveArgs, fixtureResolveContext, fixtureSimInput } from "./testFixtures.js";

function study(question: StudyQuestion, change?: (i: StudyInput) => void): StudyInput {
  const { doc, overrides, settings, baseline } = fixtureResolveArgs();
  const { today, meta } = fixtureResolveContext();
  const input = structuredClone({ ...question, schemaVersion: 1, base: fixtureSimInput(), source: { doc, overrides, settings, baseline, today, meta } }) as unknown as StudyInput;
  change?.(input);
  return input;
}
const CLAIMING: StudyQuestion = { kind: "claiming", params: { objective: "success" } };
const ORDER: StudyQuestion = { kind: "withdrawal_order", params: {} };

describe("studyHash (optimizers.md §6)", () => {
  it("an order study is the hash of its kind, options, frozen plan and search alone", async () => {
    const input = study(ORDER);
    expect(await studyHash(input)).toBe(await sha256Hex(canonicalJson({ kind: "withdrawal_order", params: {}, base: hashableInput(input.base), search: 2 })));
    // Its candidates change the settings only, so the document behind the frozen plan is not read again.
    expect(await studyHash(study(ORDER, (i) => void (i.source.doc.people.p1.retirementAge = 40)))).toBe(await studyHash(input));
  });

  it("a Roth answer of an earlier search is not the answer to the same question now", async () => {
    const input = study({ kind: "roth_conversion", params: { objective: "after_tax_wealth" } });
    const { doc, baseline } = input.source;
    const { asOf: _asOf, today: _today, computedAt: _computedAt, accounts, ...rest } = baseline;
    const source = { doc, baseline: { ...rest, accounts: accounts.map(({ valuationDate: _date, valuationBasis: _basis, stale: _stale, ...account }) => account) } };
    const parts = { kind: "roth_conversion", params: input.params, base: hashableInput(input.base), source };
    expect(await studyHash(input)).toBe(await sha256Hex(canonicalJson({ ...parts, search: 4 })));
    expect(await studyHash(input)).not.toBe(await sha256Hex(canonicalJson({ ...parts, search: 3 })));
    expect(await studyHash(input)).not.toBe(await sha256Hex(canonicalJson(parts)));
  });

  it("the question counts: its kind and each option", async () => {
    const all: StudyQuestion[] = [ORDER, CLAIMING, { kind: "claiming", params: { objective: "lifetime_income" } }, { kind: "sensitivity", params: {} }, { kind: "safe_spending", params: { targetBp: 9000 } }, { kind: "safe_spending", params: { targetBp: 8500 } }];
    const hashes = await Promise.all(all.map((x) => studyHash(study(x))));
    expect(new Set(hashes).size).toBe(all.length);
  });

  it("the dates of the plan's making do not count: today, the balances' dates, who froze it and when", async () => {
    const later = study(CLAIMING, (i) => {
      i.source.today = "2026-10-20";
      i.source.baseline.asOf = "2026-10-19";
      for (const a of i.source.baseline.accounts) Object.assign(a, { valuationDate: "2026-10-19", valuationBasis: "positions", stale: true });
      i.source.meta.createdAt = "2026-10-20T12:00:00.000Z";
      i.source.meta.baselineHash = "f".repeat(64);
      i.source.meta.scenarioRevision += 5;
    });
    expect(await studyHash(later)).toBe(await studyHash(study(CLAIMING)));
  });

  it("an account's value counts, though only the source shows it here", async () => {
    const richer = study(CLAIMING, (i) => void (i.source.baseline.accounts[0]!.valueCents = "123456789"));
    expect(await studyHash(richer)).not.toBe(await studyHash(study(CLAIMING)));
  });

  it("where candidates are resolved again, the document, the scenario's changes and the settings count", async () => {
    const base = await studyHash(study(CLAIMING));
    // Not visible in the frozen plan, which the test leaves alone: only the source moves.
    expect(await studyHash(study(CLAIMING, (i) => void (i.source.doc.people.p1.retirementAge = 58)))).not.toBe(base);
    expect(await studyHash(study(CLAIMING, (i) => void (i.source.overrides = { people: { p1: { retirementAge: 58 } } })))).not.toBe(base);
  });

  it("a change that removes a field (null) is hashed by its effect, not refused", async () => {
    const typed = study(CLAIMING, (i) => void (i.source.doc.people.p1.retirementMonth = "2034-02"));
    const removed = study(CLAIMING, (i) => {
      i.source.doc.people.p1.retirementMonth = "2034-02";
      i.source.overrides = { people: { p1: { retirementMonth: null } } };
    });
    expect(await studyHash(removed)).not.toBe(await studyHash(typed));
    expect(await studyHash(removed)).toBe(await studyHash(study(CLAIMING)));
  });

  it("changes that no longer fit the document are an error", async () => {
    await expect(async () => studyHash(study(CLAIMING, (i) => void (i.source.overrides = { people: { p1: { retirementAge: "soon" } } })))).rejects.toThrow(/do not apply/);
  });
});
