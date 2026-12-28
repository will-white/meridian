# Phase 5 gate: retirement planner v2

Spec, "Build phases", item 5: "optimizer results are reproducible under a fixed seed and beat the naive strategy on the test scenarios (or explain why not)." Checked on 2026-12-24 at engine 2.0.2 and data 2026.12.0, after the review, the last check before the handover, and the fixes of both.

**Result.** Met on the four synthetic households of the plan. Every study gave the same document twice, and on every household the study's choice beat the naive one, also on 10,000 futures the search had not used. Because nothing lost, the "explain why not" half was run separately, on a plan that already has the best claiming ages.

One result contradicts the design. For the household with modest savings (G4) it expected no rule that fills a bracket with Roth conversions to be recommended. One is: half the room under the 10% bracket. See [G4](#g4-against-the-designs-expectation).

Not claimed: a plan built on your real accounts, a comparison with an outside calculator, or that the choices are the best possible. A study compares a list of choices, and its answers rest on the figures [you must confirm](#figures-you-must-confirm).

## How it was met

The conditions are those of `docs/phase-5-plan.md` §5. The studies run in `apps/api/src/plannerV2Gate.test.ts`: the households are saved through the HTTP API, and the worker's own queue runner answers with the real engine. The statistics that decide a verdict are written out again in that file, from plain scored paths, and do not call the studies' code.

| # | Condition | What was checked |
| --- | --- | --- |
| 1 | Reproducible | Each study run twice, on 3 threads and with none, each time as a forced new study: equal documents, byte for byte. The digest and the choice of each are also written into the test, so a later day or another machine must give them too |
| 2 | Better or explained | The verdict, the paired difference, its error, the futures won and lost and the break-even rate were computed again for the search and the fresh paths. A third seed gave the same verdict for G1 and for the claiming ages of G3 |
| 3 | No silent harm | No recommended choice has distinguishably fewer funded futures |
| 4 | The search finds the top | G1's choice gains more than the best of 31 level amounts |
| 5 | Solvers | The safe spending and the retirement ages meet the target, and one step further does not, by plain runs of the engine |
| 6 | Applied means the same | Each choice was saved as a scenario and run: the same number of funded futures and the same percentiles as in the study |
| 7 | Independent calculator | R5, with IRMAA, the marketplace credit and Colorado's tax, agrees with a calculator written separately, within a cent in every cell (`packages/retirement/src/reference.test.ts`). R1 to R4 and the engine's stored digests did not change |
| 8 | Hand cases | `packages/retirement/src/gate.test.ts` runs O1 to O26, I1 to I10, A1 to A11, S1 to S7, K1 to K6 and H1 (and K7 to K9 and H2 of the fix round, K10 and K11 of the last check) and holds them to the designs' figures |
| 9 | Review and fixes | Two reviews by agents who built none of it: nine findings, all fixed, then every suite and this gate again (`docs/phase-5-plan.md` §7, last section) |

## The deeper Roth search

*After the hand-over, 2026-12-26.* The Roth study searches further than when the tables below were made (`docs/improvements.md`, "Combined retirement study"). Its answers moved on every household, each to a larger gain; no other study's answer or digest changed, and the engine is the same. The search reached one bracket higher after the review (`docs/improvements.md`, "Fix round"), which moved G1 again, and G5, a couple at work, was added. The current answers, held by the same suite:

| Study | Study's choice now | Gain on fresh futures | Before | Funded, naive and choice, fresh |
| --- | --- | --- | --- | --- |
| G1 | 50% of the room under the 32% bracket, below the second IRMAA tier, to age 83 | $1,330,014 ± 11,165; median 1,039,640 | $1,316,198 | 10,000 and 10,000 |
| G1, seed 12345 | the same, to age 82 | $1,320,928 ± 11,109; median 1,026,172 | $1,307,338 | 9,999 and 9,999 |
| G1m | all the room below the first IRMAA tier and within the marketplace credit's limit, to age 79 | $1,040,521 ± 9,014; median 812,693 | $955,851 | 10,000 and 10,000 |
| G3 | 60% of the room under the 12% bracket, to age 69 | $185,174 ± 3,540; median 90,352 | $154,474 | 8,568 and 8,581 (48 won, 35 lost: chance) |
| G4 | 85% of the room under the 10% bracket, to age 66 | $48,798 ± 679; median 24,876 | $43,463 | 6,973 and 7,064 (93 won, 2 lost) |
| G5 | 75% of the room under the 12% bracket, to age 89 | $1,253,405 ± 11,690; median 972,316 | not asked | 9,732 and 9,727 (3 won, 8 lost: chance) |
| G6 | 75% of the room under the 12% bracket, to age 77 | $566,532 ± 5,163; median 439,040 | not confirmed | 9,780 and 9,783 (6 won, 3 lost: chance) |

**Reserve choices, 2026-12-26.** When a study's first choice fails its check on fresh futures, up to two others are now checked, each on fresh futures of its own (`docs/improvements.md`, "Combined retirement study", 3). G6 was added for it: its first choice, the whole 12% bracket to 80, wins no future there and loses 10. On every household that was here before, the first choice holds, so no pinned answer or digest moved, and there is nothing to compare on further seeds. The version of the search was raised all the same for the four studies that choose among a list (orders, conversions, claiming, combined): their answer to another plan can differ, so stored ones are marked out of date. The suite simulates each failed check again as well. The whole gate passed on the final code, 15 of 15 in 24 minutes 48 seconds beside other work. The search for a reserve now goes on when the first eight looked at all fail; the household for that, G7, is in the combined study's suite, and the version of the Roth, claiming and combined searches went up again. The gate with it: 15 of 15 in 30 minutes 10 seconds beside other work, no pinned answer moved; and once more at the final verification, 15 of 15 in 21 minutes 25 seconds.

The rows and notes on Roth conversions below are those of 2026-12-24.

The study that searches claiming ages, order and conversions together has a suite of its own, `apps/api/src/combinedGate.test.ts`; its figures are in `docs/improvements.md`.

## The households

`docs/design/phase-5/optimizers.md` §13. All live in Colorado, start in January 2027 with a 60/40 portfolio, pay every charge, and run on 10,000 futures of resampled history with seed 1. Heirs pay 22% on pre-tax money, except in G4 (12%).

| Name | Household |
| --- | --- |
| G1 | Couple born 1965, living to 92 and 94. IRAs of $1.6 million and $400,000, Roth $50,000 and $10,000, taxable $700,000, cash $50,000. Spends $100,000 |
| G1m | G1 with marketplace cover until Medicare, $1,000 a month each |
| G2 | Single, born 1965, living to 92. IRA $1.2 million, Roth $600,000, taxable $100,000, cash $20,000. Spends $80,000 |
| G3 | Couple born 1965 and 1967, random lifetimes. IRA $700,000, Roth $100,000 and $10,000, taxable $300,000, cash $30,000. Spends $80,000, claims Social Security at 62 and 62 |
| G3w | G3 still at work, see [deviations](#where-the-gate-differs-from-the-design) |
| G4 | Single, born 1965, living to 92. IRA $250,000, Roth $10,000, taxable $150,000, cash $20,000. Spends $45,000 |
| G5 | Added after the review, 2026-12-26: a couple born 1985 and 1987 who retire at 58 and 60 and live to 92; IRA $800,000, Roth $60,000, brokerage $200,000, savings $30,000; salary $140,000; benefits $3,000 and $1,500 at 67; spending $80,000, $50,000 of it essential |
| G6 | Added after the final check, 2026-12-26: single, born 1982, retires at 60, lives to 95; IRA $400,000, Roth $50,000, brokerage $150,000, savings $30,000; salary $110,000; benefit $2,800 at 67; spending $50,000, $35,000 of it essential |
| G7 | Added after the review of the last two fixes, 2026-12-26, for the combined study only, with seed 778: a couple born 1985 and 1988 who retire at 61 and 62 and live to 92; IRA $505,000, Roth $31,000, brokerage $169,000, savings $39,000; salary $118,000; benefits $2,900 and $1,500 at 67; spending $63,000, $44,000 of it essential |

No household, threshold or number of futures was changed after a result was seen.

## What the studies answered

"Left after tax" is what remains at the end in today's dollars, after the heirs' tax. The gain is the average over the fresh futures, with its standard error; the median is of the same differences.

| Study | Naive choice | Study's choice | Verdict | Gain on fresh futures | Funded, naive and choice, fresh |
| --- | --- | --- | --- | --- | --- |
| G1 Roth conversions | none | 75% of the room under the 24% bracket, below the first IRMAA tier | beats naive | $1,316,198 ± 11,388; median 1,016,090; better in 99.9% | 10,000 and 10,000 |
| G1, seed 12345 | none | the same | beats naive | $1,307,338 ± 11,363; median 1,003,360 | 9,999 and 9,999 |
| G1m Roth conversions | none | all the room below the first IRMAA tier | beats naive | $955,851 ± 9,149; median 712,296; better in 96.3% | 10,000 and 10,000 |
| G2 withdrawal order | taxable first | fill the 12% bracket from the IRA first | beats naive | $30,929 ± 337; median 22,319; better in 88.7% | 9,948 and 9,960 (12 won, 0 lost) |
| G3 claiming ages | 62 and 62 | 69 and 62 | beats naive | 425 more futures funded (452 won, 27 lost) | 8,568 and 8,993 |
| G3, seed 12345 | 62 and 62 | 70 and 62 | beats naive | 432 more futures funded (474 won, 42 lost) | 8,550 and 8,982 |
| G3 Roth conversions | none | $34,000 a year | beats naive | $154,474 ± 2,998; median 71,008 | 8,568 and 8,561 (31 won, 38 lost: chance) |
| G4 Roth conversions | none | half the room under the 10% bracket | beats naive | $43,463 ± 582; median 23,349; better in 69.7% | 6,973 and 7,049 (78 won, 2 lost) |

Notes to the table:

- **G1.** The choice wins at any rate the heirs might pay. Nothing else in its list is level with it. Of the 31 level amounts, $120,000 a year is best and gains $1,260,317 on 2,000 futures. The study's choice gains $1,347,495 there, $87,177 more (± 2,080).
- **G1m.** The marketplace credit changes both the choice and the gain. The same fill to age 77, and filling the 12% bracket within the credit's limit, are within chance of the winner; of equals the study takes the first in its list. The charges do not eat the gain here, so that reason does not appear.
- **G1m's choice moved with engine 2.0.1.** Before, it was the 12% bracket within the credit's limit, to age 77. The study refines the two best rules of a first look at 2,000 futures; the second place there was within chance and changed hands, so that variant was not tried this time. Under the old engine it had gained $970,097 on the search's 10,000 futures; the present choice gains $961,108. The refinement can miss about 1% of the gain in this way.
- **What engine 2.0.2 moved.** Three digests: both withdrawal-order studies, whose bracket orders now end at the bracket's top, and G1m, where the poverty line is a step of the withdrawal search. Every choice and verdict is the same. Of the figures in this document only G2's gain (from $30,599) with its median, the rate up to which it holds (from 42.4%) and G1m's gain on the search futures (from $961,113) changed.
- **G2.** The gain holds while heirs pay less than 42.3%.
- **G3 claiming.** The gain is in futures funded. On average this household leaves $29,460 *less* after tax by waiting, because it draws on savings until the benefits start. Ages from 69 and 62 to 70 and 66 are within chance of each other, so the two seeds do not disagree.
- **G3 Roth conversions.** Filling the 12% bracket or more, and every fill up to an IRMAA tier, leaves distinguishably more futures without enough, so the study refuses them. What it recommends does not. Filling the 10% bracket gains almost as much ($155,426 against $157,982 on the search futures) and funds 65 more futures there; the study ranks by money, and says how both counts stand.
- **G1 withdrawal order,** beside the design's table: taking from all accounts in proportion beats taxable first by $14,041 ± 1,010 on fresh futures, while each of the four bracket orders trails it.

| Solver, target 90% | Answer | Checked by plain runs |
| --- | --- | --- |
| G3 safe spending | $77,100 a year, band $76,700 to $77,500 | 9,008 of 10,000 funded at $77,100, 8,995 at $77,200. Fresh futures: 8,957 (89.0% to 90.2%). The plan's own $80,000: 8,568 |
| G3 safe spending, seed 12345 | $77,100, band $76,600 to $77,700 | 9,000 and 8,988 |
| G3w earliest retirement, together | 63 and 61 | 9,115 at 63 and 61; 8,623 at 62 and 60. Fresh futures: 9,073. Each age's input equals that of a profile edited by hand |

On fresh futures the safe spending of G3 is funded in 89.6%, just under its target, with the target inside the interval. That is what choosing the largest amount that passes on one sample does, and the study says so.

### When nothing beats the plan

The claiming study of G3 was asked again of the scenario that already has its answer (69 and 62). It says that nothing beats the plan (`naive_best`), with two reasons: the plan already has the best choice, and the closest other one, 70 and 62, funds 31 futures more and 20 fewer, which is chance. Both counts were recomputed. The other reasons (`naive_leads`, `median_not_ahead`, `success_falls`, `heir_rate_below_break_even`, `charges_eat_it`) are proved on made-up scores worked out by hand, in `packages/retirement/src/studies/studies.test.ts`.

### G4, against the design's expectation

The design's prototype tried filling whole brackets, without charges, and lost. In the gate the 12%, 22% and 24% brackets, the IRMAA tiers and the level amounts lose too: the study refuses them because distinguishably more futures run out. Filling the whole 10% bracket is refused for the same reason (28 won, 60 lost). Half of it was not in the prototype's list, and wins in both money and futures.

The likely reason, not proved separately: until the benefits begin, this person's other income is small, so much of a small conversion falls under the standard deduction and is taxed little or not at all, and later withdrawals are then smaller. Average federal tax over the plan falls from $42,984 to $21,908. The study also reports that in two thirds of the converting years the tax had to come out of pre-tax money.

## Run it again

```bash
pnpm install
# all households, G5 and G6 included; run it alone
GATE=full TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/meridian_test \
  pnpm --filter @meridian/api exec vitest run src/plannerV2Gate.test.ts
# the study that combines three questions, an hour to an hour and a half: the first command with src/combinedGate.test.ts
pnpm --filter @meridian/retirement exec vitest run src/gate.test.ts src/reference.test.ts   # hand cases, R1 to R5
```

Without `GATE=full`, as in `pnpm test:db`, only G2 and G4 run and the others are reported as skipped. `GATE_OUT=file` writes every figure as JSON.

## Measurements

A 4-processor virtual machine that other work was also using (load average about 2), Node 22, Postgres 16. Time is recorded, never asserted. The whole gate took 11 minutes 33 seconds, all 13 tests passed. (At engine 2.0.1; at 2.0.2, on a busier machine, it took 13 minutes 26 seconds, 13 of 13 passed. After the speed work of Phase 6 it took 7 minutes 8 seconds, 13 of 13, with the same digests. The table is from before that work.)

| Study | Seconds, 3 threads | Seconds, none | Futures scored in the search |
| --- | --- | --- | --- |
| G1 Roth conversions | 23.2 (seed 12345: 22.0) | 56.1 | 84,000 |
| G1 withdrawal order | 9.0 | 18.6 | 60,000 |
| G1m Roth conversions | 23.4 | 48.1 | 88,000 |
| G2 withdrawal order | 8.4 | 17.2 | 60,000 |
| G3 claiming ages | 33.2 (seed 12345: 36.1; asked again: 34.5) | 72.2 | 360,000 |
| G3 Roth conversions | 18.4 | 43.6 | 84,000 |
| G3 safe spending | 20.0 (seed 12345: 19.7) | 42.1 | |
| G3w earliest retirement | 6.2 | 13.3 | |
| G4 Roth conversions | 15.7 | 31.9 | 76,000 |

**One study of each kind on the built API and worker** (before the fix round, engine 2.0.0; `pnpm build`, two threads, the planner's fixture household with $75,000 a year of spending; the plan itself is funded in 8,445 of 10,000 futures):

| Study | Seconds | Answer | The saved scenario's own run |
| --- | --- | --- | --- |
| Withdrawal order | 23.2 | all accounts in proportion | 8,584 |
| Roth conversions | 32.0 | none; the plan is already best | 8,445 |
| Claiming ages | 97.7 | 69 and 68 | 8,576 |
| Safe spending | 45.7 | $72,200 | 9,002 |
| Earliest retirement | 19.6 | 62 | 9,242 |
| Sensitivity | 17.1 | seven rows, 6,325 to 9,680 | nothing to save |

Each saved scenario's run gave the count its study had, asking again returned the finished study, and a running study stopped 1.1 seconds after it was cancelled.

**The opt-in speed benchmark did not pass at the time; it does since Phase 6** (`docs/phase-6-gate.md`). Then: `PERF=1 pnpm --filter @meridian/retirement exec vitest run src/node/perf.test.ts`, run twice with other work on the machine (load 1.7 to 2.9): 5 of 9 checks passed each time. The four that failed are the times: 5.2 to 5.7 µs per path-year on one thread against a budget of 5, and 2.3 to 2.8 s on three threads against 2. The checks on calls and memory held. Phase 4's engine, run in turn with this one, took the same time (`docs/phase-5-plan.md` §7, A8), so the misses follow the machine more than the new code. With engine 2.0.1 one run passed 6 of 9: 5.49 µs, and 2.7 and 2.9 s. The budget is a target from Phase 4's design, not part of the gate.

## Where the gate differs from the design

- *G3w.* G3 is already retired, so the question of the earliest retirement does not apply to it. Its working twin has salaries of $90,000 and $50,000, saves $8,000 a year each, and plans to retire at 65 and 63. It was fixed before any result was seen.
- *G4's fills*, as above. The design allows for a small choice to win and asks that the explanation then be proved elsewhere; the design named level amounts as the likely ones.
- *The run without threads* is made in a process of its own, because the test runner's module loader makes the engine about 15 times slower.
- *Two studies more than the design's table:* the withdrawal order of G1, and the claiming ages asked again.

## Figures you must confirm

The marks are the data files' own: **primary** means read in an official document, **secondary** means published sources other than that document agree, **unverified** means neither. Primary figures (IRMAA 2026 and 2027, both applicable-percentage tables, the poverty guidelines, Colorado's 2027 rates and its retirement subtraction) are not repeated here; Retirement > Rules shows them with their sources. `docs/phase-4-gate.md` still holds for Social Security, mortality and the federal tax.

| Figure or rule | Used | Mark | Moves |
| --- | --- | --- | --- |
| **Roth conversions count toward Colorado's subtraction** for retirement income | yes | unverified; commercial guides disagree | the conversion study. Ask a tax adviser or the Department of Revenue |
| Colorado's rate for 2026 | 4.4% | secondary (Kiplinger, AARP) | state tax in 2026 |
| Colorado's 2027 rates | the graduated schedule of DR 1098, a withholding form, not the statute | primary for the form; suits against it are pending (secondary) | state tax from 2027. The rule set "Flat 4.4%" shows the other outcome |
| One schedule for every filing status; brackets not raised with prices | as stated | secondary | state tax of couples, and in later years |
| Colorado's caps and income limits are not raised with prices; the senior deduction is not added back | as stated | unverified | state tax |
| IRMAA thresholds after 2027: raised with prices, to the nearest $1,000 for one person and twice that for a couple; the top tier frozen through 2027 | as stated | secondary; the exact base period was not found | surcharges from 2028 |
| The couple's top IRMAA tier is 150% of the single one after 2027 | as stated | unverified | surcharges on very high incomes |
| The filing status of the return two years earlier picks the IRMAA table | as stated | secondary | surcharges after a death |
| No extension of the enhanced premium credit for 2027 | none enacted | secondary, searched on 2026-12-24; Congress's own records could not be reached | premiums before 65 |
| The marketplace rates a person by the age on 1 January | as stated | secondary (45 CFR 147.102) | premiums in the year of a birthday |
| The marketplace's age curve | CMS table | primary, dated 2017; no later one was found | premiums of later years |
| Surcharges, guidelines and percentages after 2027 | the model's own projection | not a sourced figure | every charge in later years |
| Heirs' tax rate | 22%, changeable in the run settings | an assumption | every comparison of what is left after tax. Each study shows the rate at which its answer turns |

## Questions for you

Each has a default that is built; tell us if you want another.

| Question | Default |
| --- | --- |
| Which Colorado rates while the suit is open? | the graduated schedule; a scenario can choose the flat rate |
| Do conversions count toward Colorado's subtraction? | yes |
| Appeal the surcharge after retiring or a death (form SSA-44)? | no appeal, so up to two years may be overstated |
| Count the charges in scenarios saved before the update? | yes, and the planner says so once |
| Income below the poverty line before 65? | the full premium is charged, with a warning; Medicaid is not modelled |
| Heirs' tax rate | 22% |
| How are conversions and withdrawal orders ranked? | by the average left after tax, and only a choice whose median gain is positive too "beats" the plan |
| How are claiming ages ranked? | by funded futures |
| What is lifetime income after tax? | what was spent plus what is left after tax |
| What does ±1% of return move? | stocks, bonds and cash; inflation stays |
| May a study hold up a bank sync? | it no longer does (`docs/improvements.md`) |

## Known limits

- A study compares a list of choices and those near the best of them. Each of the first six answers one question at a time; the seventh searches conversions, order and claiming ages together, with one conversion rule for the whole window, not one per year. The highest fill either search tries is the top of the 32% bracket. For G1 the check above bounds what the conversion list misses against level amounts; the other households have no such check.
- Claiming ages are whole years, plus the plan's own.
- After a first choice that fails its check, two more are tried at most, so a study can still end "not confirmed" where a better plan exists. No check on 10,000 futures sees a loss of a few of them reliably.
- A fill that respects IRMAA uses this year's thresholds; those that will judge the income are published two years later.
- `assess`, the innermost tax function, takes about 1.35 times its time without charges. The design allowed 1.25. A whole run takes at most about a quarter longer, so this was accepted.
- Not modelled: Medicaid, Colorado's own premium help and credits, TABOR refunds, the tax of other states (a warning is shown, not a zero), and the ten-year rule for inherited Roth accounts. Retirement > Rules has the whole list.
