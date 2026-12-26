# Phase 5 build plan: Retirement planner v2

Source of truth: the design spec linked from `CLAUDE.md`. Scope (spec, "Build phases", item 5): Roth conversion and claiming-age optimizers, IRMAA, ACA, Colorado tax, safe-spending and earliest-retirement solvers, scenario comparison; from the planner chapter also the withdrawal-order comparison and sensitivity. Gate: optimizer results reproduce under a fixed seed and beat the naive strategy on the test scenarios, or the result explains why not.

Designs, amended by the lead after a critique against the spec, the code and each other:

- `docs/design/phase-5/charges.md`: IRMAA, marketplace premium and credit, state income tax, the cliff search in the gross-up, data files, version 2 of the documents, reference scenario R5.
- `docs/design/phase-5/optimizers.md`: withdrawal orders, conversion rules, after-tax wealth, the study driver and the six studies, `plan_study`, routes 25 to 32, comparison, pages, gate.

Precedence: the spec, this document, then the two designs. Neither starts before the Phase 4 gate passes. The working rules are in `docs/completion-plan.md`.

## 1. Binding decisions

1. **Decisions C1 to C15 of `charges.md` and P1 to P10 of `optimizers.md` are accepted**, with the points below.
2. **One version 2 of each document, once.** `RetirementProfileDoc`, `RunSettings`, `SimInput`, `SimSummary` and `YearTable` move to 2 in step B1 with the fields of both designs. `RetirementBaseline` and `FanSeries` stay at 1. No other step changes a stored shape; a missing field found later goes back to lane B before anything is released.
3. **One migration**, in B1: the series kinds `lifetime_charges_real_cents` and `ending_deferred_real_cents` in both CHECKs of `sim_run_series`, and the table `plan_study`.
4. **Upgrades.** Frozen v1 inputs upgrade with every charge off. Saved profiles and scenarios upgrade with all charges on, and the first page view after the update says so.
5. **Charges leave v1's numbers alone when off.** The six T41 digests and the expected values of R1 to R4 do not change in this phase. A digest that moves is a bug.
6. **The objective of every money comparison is after-tax ending wealth** (`optimizers.md` §2.1): cash, taxable and Roth in full, pre-tax and HSA less the heirs' rate, default 22%. It already carries every tax and charge the path paid.
7. **`EngineHooks.planWithdrawals` returns a boolean**; both new orders go through `planWithdrawalsWith` with another `buildTiers`.
8. **The hook sees what `assess` uses.** `YearView` gains `qualifiedMedical` and `bracketTop`. Without the first, an HSA would pay healthcare early and the IRMAA surcharge last, though both are qualified.
9. **Conversion candidates are resolved, not patched**, so a household without a Roth account gets the resolver's synthetic one.
10. **`today` is not part of `study_hash`.** The resolver reads it only for the age of the balances.
11. **`shared` holds the statistics' constants** as literals; an engine test asserts they equal `WILSON_Z` and `invNorm(0.995)`.
12. **`ASSESS_MAX_CALLS` stays 24** unless R5 or a gate household reports `grossup_not_converged`; then 32, recorded here. *It became 48 in A4, after a wider sweep, 100 in the fix round, for Colorado's two steps, and 132 in the last check: see §7.*
13. **`ENGINE_VERSION` becomes `2.0.0`** in A3 and `DATA_VERSION` moves in A1. Old runs open; a percentile path that was not stored answers `409 engine_changed`, as now.
14. **Hand cases live where the code is.** `packages/retirement/src/gate.test.ts` imports the engine's and the studies' suites; `apps/api/src/plannerV2Gate.test.ts` drives real studies. (`optimizers.md` §13 item 6 put them all in the second file, which cannot import another package's tests.)
15. **Household G1m** (a marketplace quote) is part of the gate, because no other gate household has a premium credit at stake.

## 2. Contracts between the lanes

| Contract | Written by | Read by |
| --- | --- | --- |
| Version 2 schemas, `upgrade*` functions, `STATE_TAX_MODULES`, `StudyKind`, `StudyInput`, `StudyResult`, `StudyView`, `ComparisonResponse`, `paired.ts`, `compare.ts` (all in `packages/shared/src/retirement/`) | B | A, C |
| `CT`, `CI`, `CH` slots, `Assessment.charges` and `cliffRoom`, `CLIFF_NONE` (`charges.md` §2.3, §3) | A | A |
| `PathScores`, `SimPool.score(input, { from, to }, opts)` (`optimizers.md` §3.6), from `@meridian/retirement/node` | A | B |
| `StudyDeps`, `runStudy` from `@meridian/retirement/studies` (new export path, so `src/index.ts` is not shared) | B | B's worker job |
| `realPlannerEnv()` in `packages/retirement/src/plannerEnv.ts` | A | B (API and worker) |
| Routes 25 to 32 (`optimizers.md` §8) in `packages/shared/src/retirement/api.ts` | B | C |
| The R5 files `r5.input.json`, `r5.expected.csv`; charge columns at the end of the reference CSV | C | A |

A lane that needs a change in another lane's file asks for it by a note in its section of §7 and works on; it does not edit the file.

## 3. Lanes

Three lanes, each in its own worktree. A path belongs to one lane. The only exception is **B1**, below.

### Lane A: engine

Owns `packages/retirement/**` except `package.json`, `src/studies/`, `reference/`, `src/reference.test.ts`, `src/referenceKit.ts` and `src/testing/referenceScenarios.ts`.

| Step | Work | Needs | Proven by |
| --- | --- | --- | --- |
| A1 | `data/tax/irmaa.json`, `aca.json`, `states/CO.json`, manifest, checksum, runbook; `src/tax/charges/` (layout, chargeData, compile, irmaa, aca, state, co, charges) as pure functions. New files only | nothing | I1 to I10, A1 to A11, S1 to S7; data tests; `charges.heap.test.ts` |
| A2 | `returnShift`; `END_DEFERRED_REAL` with its series and `endingAfterTaxReal`; orders `proportional` and `bracket_fill` | B1 | O1, O15 to O18; T41 unchanged |
| A3 | Charges in the loop: `Assessment`, `CARRY` status, `PP.TRAD_PENALTY`, `yearCharges`, `preStartYear`, the `net` change, `qualifiedMedical`; stubs | A1, B1 | cash identity, H1, zero allocation with charges on; T41 and R1 to R4 unchanged |
| A4 | The cliff search and the boolean return | A3 | K1 to K6; the funded-if-fundable property |
| A5 | `src/conversions.ts` (`fillConversions`, level rules), `compileConversions` | A4 | O8 to O14, O19; the properties of `optimizers.md` §10.3 |
| A6 | `pool.score`, `plannerEnv.ts` | A2 (columns of A3 and A5 as they land) | O20; `score` equals `run` bit for bit |
| A7 | `YearTable` and `SimSummary` v2 from `PathDetail`, `lifetime_charges_real_cents`, warnings, `notModelled.ts`, `rulesView.ts`; the engine half of `gate.test.ts` | A3 | `addUp` totals, K8, year identity from the stored table |
| A8 | Speed with all charges and a fill on, 10,000 paths of R5's plan and of the bench workload; record in §7 | A5 | numbers against `optimizers.md` §9; tune only if `assess` grew by more than a quarter |

Order: A6 early, so that lane B gets the real scorer; its charge columns are 0 until A3.

### Lane B: contracts, data, services, studies

Owns `packages/shared/**`, `packages/db/**`, `apps/api/**`, `apps/worker/**`, `packages/retirement/src/studies/`, `packages/retirement/package.json`, `deploy/services.yml` and `.env.example` (one new setting), `docs/phase-5-gate.md`.

| Step | Work | Needs | Proven by |
| --- | --- | --- | --- |
| B1 | **First, alone on its files, pushed within the first session.** Version 2 schemas with the fields of both designs, frozen v1 schemas, upgrades, enum mirrors, the migration, the callers of `charges.md` §10.4. The tree compiles and is green | nothing | upgrade tests from the stored v1 fixtures; a v1 profile with a v1 scenario patch shows no invented edits; `retirementMigration.test.ts` |
| B2 | Resolver: charge fields, warnings, synthetic Roth accounts for rules, `conversions_both`, Medicare enrollment | B1 | one test per warning; hash stable under renames |
| B3 | `paired.ts`, `compare.ts`; `retirementCompare.ts` | B1 | O2 to O4, O7, O26; pairing refused for each listed reason |
| B4 | `src/studies/`: candidates, driver, selection, verdict, the six kinds, on a fake scorer | B1 | O5, O6, O21 to O25; same bytes twice |
| B5 | `retirementStudies.ts`, `retirementStudy.ts` (job), `sweepStaleJobs`, routes 25 to 32, `applyStudy` | B4; A6 for the real pool | lifecycle suites; viewer 403; `apply` round trip by hash for each kind |
| B6 | `plannerV2Gate.test.ts` and `docs/phase-5-gate.md` | A5, A7, C2 | §5 |

**B1's mechanical edits in other lanes' files**, and nothing more there: `packages/retirement/src/testing/simInput.ts`, `src/testing/referenceScenarios.ts`, `src/results/summary.ts`, `src/results/yearTable.ts` (version number only), `reference/fixtures/r1` to `r4.input.json` (upgraded with charges off), and the literals in `apps/web/src/lib/retirementFixtures.ts` and tests that no longer compile. Lanes A and C do not touch these until B1 is on the branch.

Between B1 and A3 the settings can name charges the engine does not compute. That is truthful in the results (`charges` is absent, which means not modelled), and no form offers the new settings before lane C's C4.

**B2, the resolver (2026-12-24).** `resolvePlan` raises the warnings of `charges.md` §9.4 and `conversions_both`, the error `state_rule_set_unknown`, starts Medicare at retirement for `at_retirement`, and adds a Roth account of 0 for each person with a pre-tax account and none of their own when the settings convert by a rule.

- *Narrower than the table of §9.4.* The marketplace warnings look only at people with months between retirement and Medicare, and only while `charges.aca` is not `off`: with it off no premium is charged, so nothing is missing or counted twice, and `healthcare_zero` is raised in spite of a quote. `prior_magi_missing` comes once per missing return.
- *A rule replaces the profile's list unread*: an error in the list (a conversion in the past, two in one year) does not block a plan that does not use it.
- *Every Colorado plan* on the default rule set now carries `state_schedule_disputed`. The fixture plans of `shared` and `db` have three more warnings; no other expected value changed.

**B3, paired statistics and the comparison (2026-12-24).** `paired.ts` (McNemar, the mean difference with its error, `Z95`, `TIE_Z`), `compare.ts` (`compareRuns`, `planChanges`, `settingsChanges`), `ComparisonResponse` in `api.ts`, and `compareScenarios` in `packages/db/src/services/retirementCompare.ts`. Route 31 itself comes with B5.

- *Contract, for C3.* Three figures of a pair can be missing: `afterTax` and `taxesAndCharges` are null when a run has no such series (every run until lane A stores them), and `seCents` is absent without sampling. `pairs` holds each scenario that pairs with the first, even when another one does not; `pairing.reasons` names the scenario and both values. `higherBp` is the share of futures with the higher amount, which for taxes is the worse one.
- *Settings with a `kind`* (return model, spending rule, order, conversions) come as one change with both whole values, not leaf by leaf: `settingLabel` cannot word "fill the 12% bracket until 74" from a bracket alone.
- *Without sampling* any difference in money is distinct, because every case was run; success keeps McNemar's test.
- *`changes` describes the plans as they are now*, the figures describe the newest finished run. `run.current` false means that the two may not belong together, and the page should say so.

### Lane C: independent calculator, then web

Owns `packages/retirement/reference/**`, `src/reference.test.ts`, `src/referenceKit.ts`, `src/testing/referenceScenarios.ts` (after B1), and `apps/web/**`.

| Step | Work | Needs | Proven by |
| --- | --- | --- | --- |
| C1 | `sheets/r5.md`, then `reference/independent/irmaa.ts`, `aca.ts`, `stateCo.ts` and the solver over intervals, `r5` and `r5-off`. **Written from the sheet and the sources, without reading `src/tax/charges/`.** | nothing (new files); the fixture's input after B1 | the five events of `charges.md` §12 occur; the source scan test |
| C2 | R5 through the engine | A5, A7 | every cell within R1's tolerance; `r5-off` equals the v1-style run. A difference is settled by a third hand derivation, never by copying |
| C3 | Year table columns, "not modelled" cells, rules page section, comparison page, `settingLabel` | B1, B3 | unit tests on fixtures |
| C4 | Profile and run-settings fields (quotes, prior MAGI, Medicare, charges, order, conversion rule, heirs' rate) | B2 | the form round-trips a v2 document; issues land on their step |
| C5 | Decisions, Study and Compare pages with all states of `optimizers.md` §12 | B5's contracts (fixtures first, then real) | Chromium at desktop width and 390 px, each state; viewer sees no controls |

C1 and C2 come before the web work reaches its middle: the gate waits for them.

## 4. Build order

```
A1 ─────────┐
B1 ── B2 ── B3 ── B4 ── B5 ───────────── B6 (gate)
      │ A2, A6 ─ A3 ─ A4 ─ A5 ─ A7 ─ A8 ─┘
C1 ───┴ C3 ── C4 ── C5 ─────── C2 ────────┘
```

B1 is the only step that blocks all lanes. A1 and C1 are chosen to fill that time.

## 5. Gate

Met when all of these hold; the figures go into `docs/phase-5-gate.md`.

1. **Reproducible.** Every study of G1, G1m, G2, G3, G4 run twice with `force`, on 0 and on 3 threads: equal `canonicalJson(StudyResult)`.
2. **Better or explained.** On fresh paths, the table of `optimizers.md` §13, with a third seed giving the same verdict for G1 and for G3's claiming. A household that does not beat naive carries at least one reason code whose numbers were checked by hand. No household is tuned until it wins.
3. **No silent harm.** No recommended candidate has distinguishably lower success.
4. **Search check.** G1's winner is not distinguishably worse than the best of 31 level amounts, or within 2% of its gain.
5. **Solvers.** The two inequalities of each solver recomputed with plain `runSimulation`.
6. **Applied means the same.** A winner saved as a scenario and run gives the study's success count and percentiles.
7. **Independent calculator.** R5 agrees; R1 to R4 and the T41 digests unchanged.
8. Hand cases of both designs pass in `gate.test.ts`.
9. Then a review by agents who built none of it, and a fix round.

Gate runs are long: run it alone, not beside other suites.

## 6. Deviations from the spec, unverified figures, owner's questions

**Deviations** (flagged, none blocks)

- *Annual steps only* (spec: "monthly optional"), as in Phase 4.
- *Claiming ages in whole years*, plus the plan's own age.
- *Lifetime after-tax income* counts what was spent plus what is left after tax.
- *Conversion search* is a fixed candidate list with one refinement, one question at a time, not a joint or year-by-year optimum. Gate item 4 measures the loss. Improved after the hand-over: the refinement goes on until nothing gains, and a seventh study searches ages, order and conversions together (`docs/improvements.md`); a year-by-year optimum is still not searched.
- *IRMAA-aware ceilings* use the current year's thresholds; those that will judge the income are two years away.
- *Not modelled*, listed on the rules page: SSA-44 appeals, Medicaid, Colorado's own premium help and credits, TABOR refunds, states other than Colorado (a warning, never a 0), the heirs' Roth clock.

**Figures.** The lead read the originals again on 2026-12-24 and found both designs' figures right: IRMAA 2026 and 2027, both applicable-percentage tables, the 2026 poverty guidelines, DR 1098's schedule, Colorado's subtraction rules and addback. Not verified against a primary source, to be listed in the gate document:

1. How IRMAA thresholds are indexed after 2027 (rounding, base period, top tier) and that the look-back return's status picks the table: secondary.
2. Colorado: the 4.4% rate for 2026 and that brackets are not indexed (secondary); caps and income limits not indexed, the senior deduction not added back, **conversions qualifying for the subtraction** (unverified; it moves the conversion study).
3. The 2027 Colorado schedule comes from a withholding form, not the statute, and a suit is pending (secondary).
4. No extension of the enhanced premium credit for 2027 (secondary). Recheck before A1.
5. The rating-age rule (45 CFR 147.102, secondary); the CMS age curve is dated 2017.
6. Guidelines, percentages and surcharges after 2027 are the model's projection.
7. The heirs' rate of 22% is an assumption. Prototype gains and run times in `optimizers.md` were measured without charges.

**Questions for the owner**, each with the default that is built: Colorado's 2027 rates (graduated); conversions and the Colorado subtraction (they qualify); no IRMAA appeal; charges on in saved scenarios; full premium below the poverty line; heirs' rate 22%; rank by average gain with a positive median; claiming ranked by success; meaning of lifetime income (spent plus left); ±1% on stocks, bonds and bills with inflation unchanged; bank syncs wait while a study runs (at most 15 minutes).

## 7. Build record

One section per lane; each lane writes only in its own.

### Lane A

**A1, data files and the charge functions (2026-12-24).** `data/tax/irmaa.json`, `aca.json`, `states/CO.json`, the runbook, `DATA_VERSION` 2026.12.0, and `src/tax/charges/` with every case I1 to I10, A1 to A11, S1 to S7, the table of DR 1098's base amounts, and the federal, state and premium parts of K5 and K6 on the real federal function. Nothing in the loop calls it yet.

- Every primary figure was read again in the document downloaded that day; the PDFs and the CMS and ASPE pages have the hashes of `charges.md` §15. The applicable percentages and the age curve were copied by script. Secondary figures: a search on the same day agreed on Colorado's 4.4% for 2026, the pending suits, the thresholds' indexing and the rating age. It found no extension of the enhanced credit for 2027, and nothing newer than the design on the brackets not being indexed.
- `ChargeLaw` numbers sit in typed arrays (`LP` slots), and `CLIFF_NONE` is read from there: choosing between a module constant and a computed double boxed the double (44 bytes a call, measured). 100,000 calls and 1,000 table fills now move the heap by about 10 KB.

Different from `charges.md`:

- `fillChargeTables(law, priceFactor, prog, out)` takes the path's period price factors, not `ps.cpi`: it runs before the year loop, when `ps.cpi` is still empty.
- `CI` slots 19 to 22 hold the months on Part B and Part D per person, which `irmaaYearFrom` needs and §3.3 did not list. The IRMAA switch zeroes the surcharges in the table; the thresholds stay filled for the conversion ceilings.
- New `marketplaceYearInto(law, table, off, ci)` writes the year's quotes (`BENCH_*`, `ENROLLED_*`).
- The slots of `PP` and `CARRY` the charges read are repeated in `charges/layout.ts`, because `assess.ts` imports the tax area; a test holds them equal.
- The CO file has `disputed` per rule set. The registry's functions are `STATE_MODULES` and `stateModule(code)`.

**Asked of lane C (or of B1, whoever pushes the files first):** `reference/fixtures/r1` to `r4.input.json` still say `"version": "2026.11.1"`, so `src/reference.test.ts` and `src/gate.test.ts` stop with `data_version_mismatch` until that one line in each reads `2026.12.0`. With the four lines changed locally both suites passed, expected values untouched.

**Asked of lane B:** the literals `2026.11.1` in `packages/shared/src/retirement/testFixtures.ts` can follow at leisure; lane A's suites no longer depend on them (`src/testing/engineData.ts`). `STATE_TAX_MODULES` must equal the data file: CO with `current_law` (disputed) and `flat_4_40`.

**A2, return shift, after-tax wealth and the two other orders (2026-12-24).** `optimizers.md` §3.2, §3.4 and §3.5, with O1 and O15 to O18. The six T41 digests and every figure of R1 to R4 are unchanged; the hashes of nine whole runs (benchmark, fixture with three strategies, R1 to R4) were also compared before and after and are equal.

- `buildTiers(view, tiers)` no longer takes the spending decision: the HSA cap is `view.qualifiedMedical`, which the loop writes from the amount `assess` uses.
- `bracket_fill` stopped its room search after three secant steps, as designed. *Changed in engine 2.0.2 (last section of §7):* the search now ends within a cent of the bracket's top. This entry gave 11.93 dollars on one couple as the size of the miss; it could be over 2,000.
- `SimOutput.endingDeferredRealCents` is optional in the type, because the worker's test builds a `SimOutput` without it; every engine run has it.

**Asked of lane B:** the job hands the whole output to `completeSimRun`, so `ending_deferred_real_cents` is stored from now on. Two of your tests list the stored series and stop until the list has it: `apps/worker/src/jobs/retirementSimulate.engine.test.ts:147` and `apps/api/src/retirementGate.test.ts:105` (one failure there, and four that follow from it). With `ending_deferred_real_cents` added to those two lists (tried locally, not committed: the files are yours) both files pass, 3 and 8 tests.

**A6, `pool.score` and `realPlannerEnv` (2026-12-24).** `src/score.ts`, `SimPool.score(input, { from, to }, opts?)` and the type `PathScores` from `@meridian/retirement/node`; `realPlannerEnv()` from `@meridian/retirement`. O20 passes, and success, ending wealth, federal tax and spending equal a whole run's bit for bit.

- A range outside the run's effective paths, and a part of a historical run, is refused with a `RangeError`; `prepare(input).paths` is the effective count.
- `charges` and `irmaa` were 0 until A3 filled them.
- `taxFromPreTaxYears`: `optimizers.md` §2.4 asks that taxable and cash together cannot pay the conversion tax. The loop counts a converting year in which tax was due, pre-tax money left beyond the RMDs, and no taxable money and no cash above the plan's reserve remained: the last dollar spent, and with it the conversion's tax, then came from pre-tax money. A year with taxable money left counts as able to pay, whatever the order took first.

**For lane B:** `apps/api/src/planner.ts` can drop its own `realPlannerEnv` for this one.

**A3, the charges in the year loop (2026-12-24).** IRMAA, the marketplace premium less its credit and state tax are part of `net`, so the withdrawals pay for them; `src/chargeYear.ts` holds the months on Medicare and with cover, `src/chargesLoop.test.ts` the cases (H1, I8 and I10 in the loop, entered returns, months before the drawdown, a penalized distribution). `ENGINE_VERSION` is 2.0.0. With charges off nothing moved: the nine run hashes, the T41 digests and R1 to R4 are the same. With every charge on, 2,000 benchmark paths after the warm-up run no garbage collection, and the cash identity holds over 2,000 random household-years.

- *The path detail* (for A7) has `chargeIn`, `charges` and `preCharges`, and the year slots `CHARGES_BASELINE` and `IRMAA_MAGI`. The year table does not show the charges yet, so its cells do not add up to the cash of a year with charges until A7; the test of the 2035 fixture row takes them from the detail.
- *Months before the drawdown in the year of retirement* pay their own surcharge, premium and state tax out of pay, as they pay their own federal tax (`preStartCharges`). `charges.md` §2 names only the tax.
- *A plan before retirement* pays charges that exist without a withdrawal out of pay.
- *Falling prices.* A poverty guideline that rounds to 0 (30 years at −50% a year, an input the validator accepts) made the ratio 0 ÷ 0. It is now 0.
- `score.ts`: `charges` and `irmaa` are filled, in today's dollars.

**A4, the limit of the marketplace credit in the gross-up (2026-12-24).** `plan.ts` tries the last amount below the limit before it goes past it or takes everything; the hook returns whether it converged. K1 to K6 are in `src/withdrawals/cliff.test.ts`, with the design's figures. Over 2,000 random household-years with every charge on, no short year could have been paid by any of 200 amounts along the order (30,000 years once by hand, the same). Charges off: the nine run hashes, the T41 digests and R1 to R4 are the same.

- *The solver did change, against §7.2.* The design expected its bracket to close on an upward jump. It did not: false position only creeps toward one (the credit's start at 100% of the guideline, Colorado's 300,000 AGI limit), and 3 of 2,000 random years ran out of calls, with a paid year but a few to a few hundred dollars too much taken. After 10 trials `solve` now halves the bracket. A year without a jump never needed as many, so nothing else moves.
- *`ASSESS_MAX_CALLS` is 48, not 24 or 32* (100 since the fix round). 32 still left 2 of those years; the count is derived beside the constant. R5, the gate household (10,000 paths) and the benchmark report no `grossup_not_converged`; the sweep with charges off still has to stay within 24.
- *A look ahead at C2, not committed:* one run of the engine on `r5.input.json` agrees with `r5.expected.csv` in withdrawals, federal tax, surcharges, premium, credit, state tax and ending balance: 176 cells over 16 years, the largest difference half a cent.

**A5, conversions by a rule (2026-12-24).** `src/conversionRule.ts` compiles the rule (window, order of the two people, ceilings), `src/conversions.ts` applies it: `level`, and `fill` to the lowest of a bracket's top, an IRMAA tier and the credit's limit. O8 to O14 and O19 are in `src/conversions.test.ts`; the properties run over 2,000 random household-years with every charge on (`withdrawals.sweep.test.ts`): no ceiling passed that the year without a conversion kept, no penalty added, no account below 0, the cash identity. 0, 1 and 3 threads give the same output. Charges off and no rule: the nine run hashes and the T41 digests are the same.

- *Cost of a fill.* In that sweep the rule looked for an amount in 965 years, with 3.6 solved years each on average and never more than 8 (6 amounts, the year without, the best again). 36 paths stopped before the tolerance and carry the new warning `conversion_fill_short`, which names the dollars left.
- *The first amount tried* is half the tolerance (50 dollars) under the design's, so that the common year ends on it instead of on or just past the ceiling. A fill ends 0 to 100 dollars below its ceiling, as designed.
- *A year that cannot pay its spending without a conversion converts nothing.* The design does not say; the tax would come out of the same missing money.
- *A survivor without a Roth account of their own* converts into the one they inherited.
- `plan.ts` passed a double to a helper, which allocated once per solved year as soon as the hook had two callers. A fill now runs 2,000 benchmark paths without a garbage collection.

**Answer to lane B (tier alone):** as you asked, a year in which no named ceiling applies converts nothing. With a bracket beside the tier the bracket alone decides such a year.

**A7, results, warnings, rules view and the gate's engine half (2026-12-24).**

- *Year table.* `YearRow.charges` and `preStart.charges` are filled. Parts add up to `total` to the cent (`addUp`), the credit as a negative part. `irmaaTier` is 0 in a year in which nobody is on Medicare. `irmaaMagi` is absent in a plan's first two years unless that return was entered. `aca` is present only in a year with marketplace months, `state` only when a state module ran. **A run that models no charge has no `charges` in its rows at all**, so a reader shows "not modelled", not 0.
- *Summary and series.* `SimSummary.charges` is always present, with its flags; the four medians are taken series by series, so the parts' medians need not add up to the total's. `lifetimeChargesRealCents` is always produced (zeros with charges off) and equals `scorePaths`' `charges` path by path.
- *Warning added:* `aca_below_poverty` (charges.md §5.3), with the simulated years and paths it concerns.
- *Rules view.* `charges` holds the figures of the current year, limited to the published years (2026 and 2027). Every figure of the data files has a label in words; a key without one throws, and a test runs through them all. `sources` now also lists the charge data's documents.
- *Not modelled:* `state_irmaa_aca` is gone; `irmaa_appeal`, `medicaid`, `aca_subsidy_details`, `state_details`, `tabor_refunds`, `other_states` and `roth_heir_clock` are new, each with a pinning test.
- *Gate.* `gate.test.ts` runs the Phase 5 suites and checks, suite by suite, that O1 to O26, I1 to I10, A1 to A11, S1 to S7, K1 to K6 and H1 are run and hold the designs' figures. The studies on G1 to G4 (§5 items 1 to 6) are not in it.
- *Asked of lane B:* a finished run now stores a sixth series. The two lists of series kinds in `apps/worker/src/jobs/retirementSimulate.engine.test.ts` (about line 147) and `apps/api/src/retirementGate.test.ts` (about line 105) need `"lifetime_charges_real_cents"` between `"ending_real_cents"` and `"lifetime_spending_real_cents"`. Done by lane B.

**A8, speed (2026-12-24).** `packages/retirement/bench/charges.ts` (`npx tsx bench/charges.ts`), 10,000 paths, five rounds in turn, other builders at work (load 1.1 to 2.7). The machine ran slower than when Phase 4 recorded 3.2 µs: Phase 4's own engine gave 5.3 to 8.7 µs that hour. So read the ratios, not the times.

| Plan | Setting | One thread, µs per path-year | Three threads, µs wall | `assess` calls per path-year (most for one plan of a year) | `assess` against no charge code |
| --- | --- | --- | --- | --- | --- |
| Bench, 60 years | charges off | 7.3 | 3.2 | 1.7 (10) | 1.12× |
| | charges on | 8.6 (1.06 to 1.17×) | 3.2 (1.0×) | 1.8 (11) | 1.32× |
| | fill, charges off | 13.3 (1.6 to 1.8×) | 5.3 (1.6×) | 6.0 (11) | 1.18× |
| | fill, charges on | 13.7 (1.9×) | 5.6 (1.7×) | 5.1 (11) | 1.32× |
| R5's plan, 16 years | charges off | 9.5 | 3.5 | 4.6 (10) | 1.12× |
| | charges on | 8.2 (0.9 to 1.0×) | 4.4 (1.15 to 1.23×) | 5.8 (14) | 1.28× |
| | fill, charges off | 24.6 (2.6 to 2.9×) | 11.3 (3.2×) | 22.8 (12) | 1.13× |
| | fill, charges on | 37.1 (3.8 to 3.9×) | 11.7 (3.3×) | 23.5 (14) | 1.29× |

No garbage collection over 2,000 paths in any row. The times are the best round, the ratios those of the best rounds and the median of the rounds'. R5's plan runs on the parametric model, because its own has one path, and with an empty Roth account for the first person, because a fill needs one.

- *`assess` had grown by half, and "charges off" hid it.* The charge functions ran in full with the charges off, so off against on showed no difference. Against Phase 4's engine, each in its own process, `assess` took about 370 ns then and 560 ns after A3, on or off. That is past the quarter `charges.md` §13 allows, so it was tuned: a year without marketplace cover and a plan without a state module now stop at once, the brackets end at the income, and the ages under 55 skip Colorado's subtractions. Now about 425 ns with the charges off (1.15×) and 500 ns with all on (1.35×). Results are bit for bit the same: the nine run hashes, and four charged workloads and R5 before and after.
- *Still over the quarter with all charges on.* About 60 ns are Colorado's formula and 20 ns the marketplace's. §13's remedy, the Social Security shares once a year, would save one division and was not built. `assess` is a small part of a year: a whole run costs 0 to 23% more with the charges on.
- *Charges off against Phase 4's engine*, six runs each in turn: median 8.0 against 7.9 µs (parametric) and 7.0 against 6.9 (bootstrap) on one thread; a second run on a started pool 2.5 against 2.2 s and 2.5 against 2.5 s.
- *T47 with `PERF=1`* (before the tuning): 5 of 9 rows passed. The four timing rows failed at 5.4 and 5.6 µs (budget 5) and 2.4 and 3.1 s (budget 2). The calls and garbage-collection rows held. The machine has not been quiet enough to judge the budget; run it alone at the gate.
- *Against `optimizers.md` §9.* The factor 3 for a fill holds on three threads (1.7 to 3.4). The worst Roth study there, 140,000 paths of 29 years, comes to at most 47 s at R5's 11.7 µs, were every candidate a fill: within the table's 27 to 73 s and far from the 3 minutes at which `n1` would be lowered. This is an estimate; lane B's record has measured studies.

### Lane B

**B1, contracts and data model (2026-12-24).** Version 2 of `RetirementProfileDoc`, `RunSettings`, `SimInput`, `SimSummary` and `YearTable`; `RetirementBaseline` and `FanSeries` stay at 1. The version 1 schemas are frozen in `packages/shared/src/retirement/v1.ts` (not exported from the package), with real version 1 documents, written by the code before the change, in `retirement/fixtures/v1/`. New: `charges.ts`, `studies.ts`, `upgradeSimInput`, `upgradeSimSummary`, `upgradeYearTable`. Migration `0015_phase5_studies` holds the table `plan_study`, the job type `retirement.study` and the two series kinds, `lifetime_charges_real_cents` and `ending_deferred_real_cents`.

- *What a saved plan does.* Profiles and settings upgrade with every charge on; a frozen input upgrades with every charge off. All reads of stored runs go through the upgrades, the worker's included, and write nothing back. A scenario saved unchanged after the update writes no history entry.
- *The upgraded r1 to r4 inputs* equal the scenario builders and the upgraded version 1 files. No expected figure of R1 to R4 and no golden digest changed. The four files also carry lane A's data version, 2026.12.0; the fixtures of `packages/shared` still say 2026.11.1.
- *Resolver.* It writes the version 2 fields: the returns of the two years before the plan, other household members, Part D, and quotes with the enrolled premium filled in. The new warnings, `enrollment: "at_retirement"`, the synthetic Roth account for conversion rules and the check that a schedule and a rule are not both present belong to B2 and are not there yet.
- *Different from the design documents.* `STATE_TAX_MODULES` maps a state to its name, its rule sets and which of them are disputed, not to a bare list. A study candidate nests its figures under `score`. `ProfileResponse` has a new field, `storedSchemaVersion`: below 2, the saved profile has not been saved since the update, and the web can show the notice of decision 4 (C4).
- *Three repairs in the web beyond the listed literals*, because version 2 would have lost data or words there: `parseRunSettingsForm` keeps the saved withdrawal order instead of writing `default`, the scenario history reads settings stored in version 1, and `retirementChanges.ts` has words for the new profile fields (its test walks the schema).
- *Until the later steps.* The worker did not know `retirement.study` before B5. A run stores the two new series only when the engine's result has them (lane A, then the worker). Settings that the engine does not implement yet, charges included, are accepted and ignored.

**B4, studies (2026-12-24).** `runStudy(frozen, deps)` from the new export `@meridian/retirement/studies`: `candidates.ts`, `track.ts` (scores and pairs), `selection.ts` (eligibility, tie set, verdict, reasons), `driver.ts` (stages) and one file per solver. `studyChanges.ts` in shared says what each choice changes (`candidateChange`, `retirementPatch`, `spendingPatch`) and resolves it (`createStudyResolver`), for the study and for `applyStudy` alike. Tests: O1, O2, O5 to O7 and O21 to O25 by hand on made-up scorers; on the real engine, a study gives the same bytes twice. An engine test holds `Z95`, `TIE_Z`, `STATE_TAX_MODULES` and `STATES_WITH_OWN_AGE_CURVE` equal to the engine's.

- *Not run in B4:* a study on the thread pool (done in B5), and a Roth study whose rules do anything (the engine applies them since A5). The engine tests cover orders, sensitivity and safe spending only.
- *Added to the result:* reasons `naive_leads` (the closest choice and by how much it trails) and `median_not_ahead` (for `mixed`); the lists `STUDY_NOTES` and `NOT_APPLICABLE_REASONS`; `StudyDeps.paths`, the engine's own path count (`prepare(input).paths`).
- *Different from `optimizers.md`.* All candidates, orders too, are resolved again from the document, so a study and `applyStudy` freeze the same plan. IRMAA and marketplace candidates are left out when that charge is off, and without years in the conversion window only the naive and the current plan are compared. Refined level amounts are rounded to 1,000 dollars. A changed `lastAge` counts from the later of two people's default ages. Sensitivity moves the retirement month by 12, which is exact for a typed month. Two people retiring together stop at the first to reach their last age. Without sampling a solver has no band and no fresh check.
- *For lane C:* scores of a comparison can rest on different path counts (`score.paths`); compare candidates through `vsNaive`, which is paired on common paths.

**B5, studies through the API and the worker (2026-12-24).** `retirementStudies.ts` (request, lifecycle, list, retention, `applyStudy`), `requestComparisonRuns` in `retirementCompare.ts`, `studyHash.ts`, routes 25 to 32, and the job `retirement.study` in `apps/worker/src/jobs/retirementStudy.ts`. The two planner jobs share their crash guard, heartbeat and meaning of errors in `retirementWork.ts`. New setting `RETIREMENT_STUDY_MAX_MS` (15 minutes by default, at most 30), one limit for the whole study. The stale-job sweep covers studies.

*One study of each kind through the built API and worker* (2 threads, the planner fixture on 2026-12-24 with 75,000 dollars a year typed, 10,000 paths, a machine shared with other builders):

| Study | Seconds | Paths | Answer | Saved scenario's own run |
| --- | --- | --- | --- | --- |
| Withdrawal order | 32.9 | 90,000 | Proportional, beats the default | 8,584 of 10,000 |
| Roth conversion | 44.0 | 94,000 | No conversions | 8,445 |
| Claiming | 96.9 | 380,000 | 69 and 68 | 8,576 |
| Safe spending | 46.3 | 200,000 | 72,200 dollars for 90% | 9,002 |
| Earliest retirement | 19.9 | 80,000 | 62 | 9,242 |
| Sensitivity | 17.4 | 70,000 | Seven rows | nothing to save |

The plan itself funds 8,445. Each saved scenario's run gave exactly the count its study had scored, and paired with the plan. A running study stopped 1.1 seconds after it was cancelled. The table is from the tree with A5 and before A7; with A7 merged, the worker's suite ran one study of each kind on the real engine at 2,000 paths.

- *What the study hash holds, different from `optimizers.md` §6.* The question and the frozen plan; for the kinds that resolve candidates again, also the effective document and the baseline without any date, an account's included. With the dates every study would be out of date the next morning. The effective document stands for the profile and its overrides, because overrides hold nulls, which canonical JSON refuses.
- *`study_stale` also when the profile was edited*, not only the scenario. Balances that moved do not count: every plan moves with them. *(Since the fix round decided by content, not by revision numbers.)*
- *`applyStudy` takes a key*: a scored candidate's, a scored retirement age's, or `SAFE_SPENDING_KEY` (`answer`). Anything else is `409 candidate_not_scored`. The new scenario's notes name the study.
- *Route 32 does not reuse a finished run made on another day's baseline*, although its input is equal: the comparison pairs by the baseline's hash, so the two would never pair. It also names the settings that still prevent pairing.
- *Route 31 accepts `today`*, as lane C asked.
- *A run now stores six series*: with A7 the engine returns `lifetime_charges_real_cents`. The two tests that list the stored series name it, and the gate test compares it and `ending_deferred_real_cents` with the engine path by path.
- *The API and the worker use the engine's `realPlannerEnv`*; the API's own copy is gone.
- *While a study runs, other jobs wait*, a bank sync included, as with a run. The worker does one job at a time. *(Since the improvements round quick jobs run beside a study: `docs/improvements.md`, app lane.)*

**Asked of lane A (A4):** an IRMAA tier alone is no ceiling in a year in which nobody is due Medicare two years later (`optimizers.md` §3.3), and the study tries tiers 0 to 2 alone. Such a year should convert nothing rather than everything; the design does not say.

**B6, the gate (2026-12-24).** `apps/api/src/plannerV2Gate.test.ts`, with `src/test/drainInline.ts` for the runs without threads, and `docs/phase-5-gate.md` with every figure. Items 1 to 8 of §5 are met; item 9, the review, follows. README covers planner v2.

- *Every household beats its naive plan*, so none shows a study that explains why nothing wins. The claiming study is therefore asked again of the plan that has its answer.
- *G4 against the design.* `optimizers.md` §13 expected no fill to be recommended. Whole brackets do lose, half the 10% bracket wins on fresh futures (78 won, 2 lost). Nothing was tuned; the gate document explains it.
- *G3w.* G3 is retired, so the earliest retirement is asked of a working twin, fixed before its result was seen.
- *Pinned answers.* The test holds each study's digest and choice for engine 2.0.0 and data 2026.12.0. A new version of either makes it stop until the new figures were read and written in.
- *How it runs.* `GATE=full` runs all of it (11 minutes). Without it G2 and G4 run, so that `pnpm test:db` stays usable.

*Open items of lanes A and B, closed or decided:*

- One study of each kind ran again through the built API and worker on the tree with A7, A8 and the web's last fields: the same answers as in B5's table.
- `PERF=1` was rerun: the times miss Phase 4's budget by 4 to 41%, on a machine that was not quiet. The figures are in the gate document.
- `assess` at 1.35 times instead of 1.25 is accepted: a whole run costs at most about a quarter more.
- The Roth study's worst time is measured, not estimated: 28 to 35 seconds on three threads and 55 to 79 on none, over two runs of the gate.
- No gate household reports `grossup_not_converged`; the notes on `ASSESS_MAX_CALLS` in decision 12 and in both designs point to 48.
- The `2026.11.1` in the fixtures of `packages/shared` stays: those tests only need a version string, and version 1 documents must keep theirs.
- Left to the owner, listed in the gate document: the figures that are not primary, among them conversions and Colorado's subtraction, and the check of Congress's records for the enhanced credit.

### Lane C

**C1, independent calculator and R5 (2026-12-24).** `reference/sheets/r5.md`; `reference/independent/irmaa.ts`, `aca.ts`, `stateCo.ts`; the solver over intervals in `independent/deterministic.ts`; `fixtures/r5.expected.csv` and `r5-off.expected.csv`. The expected files of R1 to R4 are unchanged.

- *Independence.* Written without reading `packages/retirement/src/tax/charges/` or §2 to §7 of `charges.md`. Sections 1, 8 to 10, 12, 15 and 16 of it were read: decisions, input shapes, data-file conventions, scenario, sources. Figures were transcribed from the CMS, IRS, ASPE and Colorado originals, downloaded again; the CMS, IRS and ASPE files and DR 1098 had the hashes `charges.md` §15 records; the two Colorado web pages did not (they are generated per request).
- *Second derivation.* The tables of `r5.md` come from a scratch script with another solver (a scan upward from 0) and equal the calculator to the cent. The same person wrote both, so this checks arithmetic and solving, not the reading of the law.
- *Built differently from §12.* The calculator cuts at every jump (100%, 133% and 400% of the poverty line, the two Colorado AGI limits), not only at 400%. Benefits start at 67 as §12 says, so nobody aged 55 to 64 has Social Security and the 95,000 limit moves no figure of R5, although 2028 and 2029 lie on both sides of it. Hand cases CO-1 and CO-2 cover it.
- *For lane A and C2, conventions the sources do not settle* (`r5.md` §2.9): surcharges after 2027 grow with prices and the plan's real health growth; joint IRMAA bounds are indexed and rounded by themselves, not as twice the rounded single bound; the rating age is the age on 1 January; the two poverty figures are rounded separately. If the engine does otherwise, settle it by argument in C2, not by copying.
- *Inputs, after B1.* `referenceR5Input()` with `fixtures/r5.input.json` and `r5-off.input.json`; `src/reference.test.ts` compares the first field by field with the calculator's own transcription of the sheet. A one-off run of the engine on `r5-off.input.json` agreed with `r5-off.expected.csv` in all 1,328 cells to the cent. R5 itself has not run through the engine; that, and the committed comparison of both, is C2.

**C2, R5 through the engine (2026-12-24).** `src/reference.test.ts` runs R5 and `r5-off` through the same checks as R1 and R2, with 19 charge columns in `engineCsvRows`. All 1,412 money cells of R5 and all 1,184 of `r5-off` agree to the cent (tolerance: one cent); every other cell is equal. The stored year table is at most one cent from the CSV, `runSimulation` gives the sheet's summary figures, and a year takes at most 11 `assess` calls (7 without charges). No expected CSV and no line of the engine changed.

- *R5 cannot tell every rule apart*, so the two sides' rules are also compared off its path: 40 years of IRMAA tables at four inflation rates, the rating age, the credit in 3,000 random years and Colorado's tax in 5,000 random returns, with incomes on and around every limit.
- *Two differences, both the calculator's mistake*, each settled by a source and by hand (`r5.md` §2.9, items 2 and 3). Joint IRMAA bounds after 2027 are twice the rounded single ones: in the CMS fact sheets of 2022 to 2027 all 24 joint bounds of tiers 1 to 4 are exactly twice. A January birthday is not yet reached on 1 January: CMS rates a policy on the age at issue or renewal. The calculator, the bounds table of `r5.md` §2.5 and three bounds quoted in its §3 were corrected; no figure of `r5.md` §4 moved.
- *Still open:* that tier 5 of a joint return stays at 1.5 times the single bound once it is indexed (from 2028) is the same reading, not a published figure. The statute's own sites are blocked from the build host.

**C3, first part: year table, rules page, settings in words (2026-12-24).** Built on B1 and B2; the rules page section and the charge columns fill in when lane A's engine returns them.

- The year table has a group "State tax and charges". Its headline is the total and comes first, as in the table's other groups; `charges.md` lists the total last.
- A figure the run did not compute reads "not modelled", in the table, the CSV and the year's drawer: a run stored before version 2, a charge switched off, a state without tax rules. The drawer lists the charges as uses of cash and shows how each was found.
- `settingLabel` puts a changed run setting in words. The run settings' summary and the scenario's history use it.

**C4, profile and run settings (2026-12-24).** The form round-trips a version 2 document and version 2 settings, tested on fixtures and on a live stack (typed, saved, reloaded).

- *Profile.* People: other people on the tax return. Spending: a marketplace price per person, asked of whoever retires before Medicare; when Medicare starts and Part D; the income of the two past returns that set the first two years' surcharge, asked only when somebody is on Medicare by then. The income's help text (Form 1040 line 11a, line 11 before 2025, plus line 2a) was read on the IRS forms of 2023 to 2026.
- *Run settings.* The three withdrawal orders, the conversion rule with its limits, each charge's switch, the state's rule set, a cut of its rates, and the heirs' rate. Only the return shift is kept without a field: the studies set it.
- *The notice after the update* shows on the first planner page opened, not on the profile page only, until it is dismissed in that browser or the profile is saved.
- The assumptions list says "modelled" only for what the run's own summary reports, not for what the settings asked. The order and conversion rows repeat the settings.

**C3, the comparison page (2026-12-24).** `/retirement/compare?scenarios=a,b`, linked from the Scenarios page: the choice of up to four scenarios and of the one the others are measured against, the pairing notice, what changed, the figures, and the median portfolios as lines or a table. On a phone each scenario has its own table beside the first one.

- *Against lane B's contract, not yet its routes.* The page reads `ComparisonResponse` and calls routes 31 and 32 at the paths of `optimizers.md` §8, which come with B5; it also sends `today` to route 31, as the other planner reads do. Until then it shows "Not found". It was checked in Chromium with the output of `compareScenarios` for real runs in place of the route. **Asked of lane B:** accept `today` on route 31.
- *Outcome sentences give the average, not the median.* `optimizers.md` §11 words them as "median ending wealth 310,000 higher", but the test of §2.2 is on the mean difference, and the difference of two medians can have the other sign. The split of taxes is given as differences of the medians and says so, because only the total is paired.
- A choice listed whole (order, strategy, return model) whose kind did not change is worded by the field that did.
- "Run all on the same balances" is offered when a new run removes a reason, or a run is older than its plan; for a different seed, return model or number of futures the notice points to the run settings instead.
- Coinciding median lines are named in the legend, since the later one hides the earlier.

**C5, the Decisions and Study pages (2026-12-24).** `/retirement/decisions` with a card per question, `/retirement/decisions/:id` for one study, both with the states of `optimizers.md` §12. Words are in `lib/retirementStudies.ts`, tables and the grid in `lib/retirementStudyViews.ts`, the solver curve and the sensitivity bars in `charts/retirementOptions.ts`.

- *Grid cells and the table's gain* use the paired difference from the plan or the naive choice, since finalists are scored on more paths than the rest. The income of a study that ranked success has no paired difference stored, so its cells are plain averages, and the page says so.
- *Marketplace and state tax are one line* in the taxes: `StudyScore` holds IRMAA and the total only. A charge that is switched off reads 0 there, with a note, because a study's result does not say which charges it counted.
- *When the naive plan wins*, the taxes compare it with the closest other choice, so the reason can be read.
- *The gain at other heirs' rates* comes from the stored free and deferred means and includes the plan's own rate.
- *The solver's curve* joins the amounts tried on the full count; amounts of the rough first look appear only outside them, and all are in the table.
- *Not in the design:* a finished study can be deleted from its page, a card lists the earlier answers still kept, and any scored choice can be saved, not only the winner.
- *Running a question again on an unchanged plan* says the stored answer still stands; the page offers no way to force a second identical search.
- *When the plan's own choice stands,* the reasons, the taxes and the save form name the same other choice. The claiming page then does not call any ages the best funded if all are within chance.

Checked in headless Chromium at 1280 and 390 px as owner and viewer, first with fixtures (every study kind done; queued, running, stalled, failed, cancelled, out of date, not applicable, no study, no profile, a plan with an error, API unreachable; dark colours once), then against the built API and worker with B5 and A7: one study of each kind started from its card (11 to 37 seconds each), a cancel, a repeat, the five answers saved as scenarios, three of them run and compared with "Run all on the same balances", a save from an out-of-date study, and a delete. The comparison's average gain after heirs' tax for the saved Roth choice ($459,887) is the figure its study had stored for those futures. Viewers saw no action, and the API answered their attempts with 403.

**The web lane's open items (2026-12-24).**
- *Two new contract fields, required, in files of lanes A and B.* `StudyScore.stateTaxMean` and `StudyResult.chargesModelled` (`irmaa`, `aca`, `stateTax`) in `packages/shared/src/retirement/studies.ts`; the scorer (`packages/retirement/src/score.ts`) and `src/studies` fill them. The study page now shows IRMAA, the marketplace premium after its credit, and state tax on separate lines; a charge switched off reads "not modelled" instead of $0. A study result stored before this change lacks the fields; Phase 5 has not been released, so nothing converts it: delete such a study and run it again.
- *Route 32's warnings* appear after "Run all" on the Compare page and give way to the finished runs' own notice when that already gives the advice.
- *A tie* now reads "came out the same on average", not "$0 behind".
- *Seen in Chromium at 1280 and 390 px on the built API and worker, no console errors, no sideways scrolling:* a plan funded in 94% of futures and one funded in none; the year table's charge columns, the comparison's tax parts, the rules section, the notice after the update on a version 1 profile (and that dismissing it lasts); "No retirement age up to 75 and 74" and "Even with no base spending"; a study stopped by its time limit; a stalled study (its worker paused for over two minutes) and cancelling it.
- *Still for review:* the comparison's outcome sentences give the average difference, not the median of `optimizers.md` section 11.

### Review and fix round (gate item 9, 2026-12-24)

Two agents who built none of it reviewed the engine and the studies' path from API to page. They found nine things, all of low or medium severity. All nine were real and are fixed. Eight have a test that fails on the code before the fix; F7 was checked in the browser only. The engine is now 2.0.1.

| Finding | What was wrong | Fix |
| --- | --- | --- |
| N1 | The withdrawal went past Colorado's 300,000 step though a smaller one paid the year: up to 2,126 dollars too much tax in a year, and a false failure for balances just above the step | `plan.ts` searches below every income step the amount found lies past (`charges.md` C14, §7.2, K7 to K9). `ASSESS_MAX_CALLS` is 100. The old solver fails K7 and the new sweep of 4,000 household-years |
| N2 | An HSA owner under 65 paid a spouse's Medicare costs untaxed | They count only for an owner of 65, in the order and in the tax (`charges.md` §2.1, H2). What stays rough is `hsa_premiums` in the "not modelled" list |
| F1, F6 | Saving a choice about someone who left the plan, or who claims already, answered 500 or a schema error | `409 choice_not_applicable` with a sentence, whether or not a stale study is accepted |
| F2 | A note, a new name or an undone edit blocked saving a study that was still current | Stale is decided by content: the same document and settings, or the same study hash on the study's own balances |
| F3 | After an undone edit the card stayed on the stale answer | The card shows the newest answer that still holds, else the newest |
| F4, F5 | The question about retiring could be stuck on a person who left, and offered the profile's people for every scenario | The choice, and what it starts from, come from the scenario's own people |
| F7 | Deleting a study asked for it again and logged a 404 | Its own key is left out of the refresh |

- *What moved.* R1 to R5 keep their figures; R5 needs up to 13 `assess` calls in a year (11 before). Every gate study's digest changed except G4's, most figures by less than 0.1%. Every verdict is the same. One choice changed: G1m's, among fills that are within chance of each other (`docs/phase-5-gate.md`, notes to the table). Charges cost about 5% more run time in one unquiet measurement, and no memory.
- *Speed.* `PERF=1` still misses: 6 of 9 checks pass; 5.49 µs per path-year against 5, and 2.7 and 2.9 s against 2.
- *Checked live* on the built API, worker and web, in Chromium at 1280 and 390 px as owner and viewer: each finding's own case, all six studies, choices saved, two of them run with the study's own count, and every planner page. No console error, no failed request except the refused saves, no sideways scrolling, no action offered to a viewer.

*Open items that were judged and stay:*

- The comparison's outcome sentences give the average difference, not the median: the test behind them is on the average.
- A study stored by a development build before `d0ace28` lacks two fields and cannot be opened. Nothing released stored one; delete and run it again.
- A couple's top IRMAA tier after 2027 is a reading, not a published figure. It is in the owner's list, with the Colorado points.
- `assess` at 1.35 times instead of 1.25, and the speed targets above.
- One household of the reviewer's 200 differed by 1.22 dollars of AGI in one year. The likely cause was found later: the bracket search's stopping rule (last section of §7). That household was not kept, so the case itself could not be run again.

*Run on the merged branch, on commit 3e5f58f:* typecheck, lint and build clean. Suites: shared 1,134 passed; retirement 2,805 passed, 13 skipped (8 speed checks run on request; 5 memory checks that skip only inside `gate.test.ts` and run in their own files); db 588 passed; api 460 passed, 11 skipped (the long gate, run separately); worker 181 passed; web 891 passed. The Phase 4 gate (`apps/api/src/retirementGate.test.ts`): 8 of 8. The Phase 5 gate with `GATE=full`: 13 of 13, in 11 minutes 33 seconds. Before it, one full run with the pinned answers held aside gave the new figures; this one gave the same digests.

**The Phase 5 gate passes**, on synthetic households. Not claimed: real accounts, an outside calculator, or the figures the gate document marks as not primary.

### Last check before the handover (2026-12-24), engine 2.0.2

A reviewer wrote a separate year calculation and compared it with the engine over thousands of random households. Four findings, all real, all fixed with tests that fail without the fix.

| # | Defect | Fix |
| --- | --- | --- |
| R1 | "Fill a tax bracket first" could take pre-tax money past the bracket's top: the search for the room stopped after three steps, wherever it was. In a test of 1,500 couples with benefits, 303 ended more than a cent off, the worst by over 1,000 dollars; the reviewer's worst was 2,085 | False position between an amount under the top and one past it, to within a cent. It takes at most 7 evaluations in 5,253 searches. Hand case: a couple of 70 with 40,000 of benefits withdraws 114,300 |
| R2 | A deleted scenario could not be brought back, though its history was kept | `docs/phase-4-plan.md`, last entry of the build record |
| R3 | Guardrails read the rounding residue of an emptied portfolio (1e-11 dollars) as money, and cut planned spending by 10% for the rest of the path. 24 of 655 failed paths of one run had it | A portfolio of at most half a cent is empty, for guardrails, for the rate that floor and ceiling starts from and for the withdrawal rate in the year table. No success rate moves: such a path has already failed |
| R4 | The withdrawal search did not know the poverty line, below which the marketplace credit is lost: 1 year in 16,880 withdrew 21,000 dollars more than needed | The line is an income step too (`charges.md` §7.2, K10 and K11) |

- *Against the reviewer's calculation*, with an exact bracket fill on its side: on the seeds 0 to 499, 3000 to 3499 and 3500 to 3999 (1,339 valid households, 32,257 years) the largest difference in AGI is 0.21 dollars, and the four years the reviewer had left open (seeds 3349, 3756, 3783 and 4282) no longer differ. On the seeds 1500 to 1999 one household (1589) differs by more. In the first year that differs the engine pays the year with 96,129 dollars and keeps the marketplace credit, while the reviewer's search goes past the credit's limit and takes 18,242 more, all of it for charges; the later years follow from the lower balance.
- *Cost.* 3.35 evaluations a year with `bracket_fill` instead of 3.21, and 2.41 to 2.47 with the other orders instead of 2.35 to 2.40, on 53,754 years of households most of which have every charge on.
- *What moved.* R1 to R5 keep their figures. Three gate digests changed: both withdrawal-order studies and G1m's conversions. Every choice and verdict is the same (`docs/phase-5-gate.md`, notes to the table).
- *Run:* the retirement suite, 2,830 passed and 13 skipped; the Phase 5 gate with `GATE=full`, 13 of 13.
