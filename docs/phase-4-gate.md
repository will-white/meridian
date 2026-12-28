# Phase 4 gate: retirement planner v1

Spec, "Build phases", item 4: "hand-calculated test suite passes; a reference scenario lands within tolerance of an independent calculator." Checked on 2026-12-24 at engine 1.0.1 and data 2026.11.1, and again the same day after the independent reviews and their fixes (`docs/phase-4-plan.md`, "Stage B reviews and their fix round").

**Result.** Both halves are met by automated suites on synthetic households. Three things are not claimed: a comparison with an outside calculator (yours, below), the Social Security figures against SSA's own pages (yours, below), and a plan built on your real accounts.

## How it was met

| Part of the gate | Where | What it shows |
| --- | --- | --- |
| Hand-calculated suite | `packages/retirement/src/gate.test.ts` | Runs every case of `docs/design/phase-4/strategies-outputs-web.md` §7.5 (tax, RMD, Social Security, the engine's worked years, strategies, withdrawal order, outputs, the resolver). It fails when a required case is missing or skipped, or when a hand case no longer holds the figures of §7.5. Three of those figures (HC-T15 and both of HC-S3) are the ones re-derived in `packages/retirement/reference/sheets/hand-cases.md`, not the design's first values |
| R1, R2: two deterministic households | same file | Every money cell of every year against a calculator written separately from the reference sheets (`packages/retirement/reference/`), which imports nothing from the engine. Tolerance 1.00; largest difference 0.02 |
| R3: the 4% rule on 1928 to 2025 | same file | The same 69 start years, the same failures in the same years, and each ending wealth and shortfall within 1.00 of the calculator. Within 5 points of the Trinity study |
| R4: a lognormal market | same file | 70.40% against the calculator's 69.94% (tolerance 1.5 points); median ending wealth within 8%. The two use different random number generators |
| Same answer however it runs | same file | The golden run gives identical output inline and on 1, 2, 3 and 4 threads, with several chunk sizes |
| Owner's data to the screen | `apps/api/src/retirementGate.test.ts` | Below |

The API suite seeds the planner's fixture household in a throwaway database, then works only through the HTTP API and the worker's own queue runner with the real engine:

- The profile and a second scenario are saved, and a run of each is requested. The default plan has 10,000 bootstrap paths, all funded; the second plan has 2,000 parametric paths, some funded and some not.
- The stored series, summary, fan and warnings equal a direct `runSimulation` on the frozen input, path by path. The seven stored year tables, and percentile 37, which is not stored, equal `simulatePath`.
- The input hash is the same on every reading. Asking again returns the finished run; a forced run repeats it exactly; a changed account balance changes the hash and marks the old run out of date.
- The dashboard card shows the run to the owner and to a viewer. A viewer is refused all eleven changes and nothing is written.

The ledger behind the fixture (accounts, holdings, twelve months of transactions) is inserted into the database directly, as §7.10 says, not entered through the API. The Phase 1 to 3 gates cover entering it.

## Run it again

```bash
pnpm install
pnpm --filter @meridian/retirement exec vitest run src/gate.test.ts          # the hand cases and R1 to R4, about a minute
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/meridian_test \
  pnpm --filter @meridian/api exec vitest run src/retirementGate.test.ts     # needs a Postgres that may create databases
pnpm --filter @meridian/retirement reference:check                           # the calculator still writes the committed expected files
```

The first command reports five skipped tests. They check that hot functions allocate no memory, and measure that only in their own files, where `pnpm test` runs them.

## Measurements

Built API and worker (`pnpm build`), `RETIREMENT_THREADS=2` through the bundled `dist/simThread.js`, the fixture household (two people, 8 accounts, 47 plan years), Postgres 16.16, Node 22.24, a 4-processor 2.1 GHz Xeon virtual machine that other work was also using (load average 2.1 to 2.5).

| Run | Simulation | From the request to the finished run |
| --- | --- | --- |
| 10,000 paths, five runs | 2.1 to 2.5 s | 2.5 to 3.0 s |
| 100,000 paths, one run | 18.8 s | 19.4 s |

The second column includes re-simulating the seven stored percentiles, writing the result, the worker's 0.2 s polling in this test (5 s by default, `WORKER_POLL_MS`) and the script's own polling. A stored percentile opened in 15 ms and one that is not stored in 66 ms.

What one run takes in Postgres (`pg_column_size` of the JSON and byte columns, so after compression):

| Part | 10,000 paths | 100,000 paths |
| --- | --- | --- |
| Run row: input, summary, fan | 11,616 bytes | 11,576 bytes |
| Four per-path series | 106,069 bytes (260,000 before compression) | 1,057,746 bytes (2,600,000) |
| Seven year tables | 141,158 bytes (747,776 as text) | 141,241 bytes (747,519) |
| **Total** | **258,843 bytes, about 0.26 MB** | **1,210,563 bytes, about 1.2 MB** |

- 20 kept runs of 10,000 paths are about 5 MB per scenario, before indexes and page overhead.
- Every path of this household was funded, so its depletion-year series compressed to 241 bytes. A plan with failures can take up to 20,000 bytes for it.
- The largest year table was 107,384 bytes as Postgres text, about 5% of the 2 MB limit per table (seams C48).

**The opt-in speed benchmark did not pass on this day; it does since Phase 6** (`docs/phase-6-gate.md`). Then: `PERF=1 pnpm --filter @meridian/retirement exec vitest run src/node/perf.test.ts` times a 60-year workload against a budget of 2 s on three threads and 5 µs per path-year on one. Run four times with other work on the machine (load average 2.5 to 3.7), it failed 3 of 9 checks each time: 2.1 to 2.5 s on three threads, and 5.5, 6.7 and 6.2 µs in one of the two return models in the last three runs (the first run's third failure was not noted). The budget was met in November when the machine was not loaded (1.95 and 1.80 s; `docs/phase-4-plan.md`, "Zero GC"), and was missed then too under load. It is a speed target, not part of the gate, and `pnpm test` does not run it.

The run's `digest` covers the unrounded bits of every path. Seeding the fixture again gives other account ids, the engine adds the accounts up in id order, and the digest changes while the cents do not (checked on one input with its accounts, then its contributions, reversed: the reported median and the first paths were the same, and for the contributions every path was). For one frozen input the digest is always the same.

## Compare with an outside calculator (yours)

This is a second opinion, not a condition of the gate (plan decision 13). Enter the cases below in a public calculator, for example cFIREsim or FIRECalc for R3, and note the date, the calculator and its answer here.

**R3, history.**

| Input | Value |
| --- | --- |
| Starting portfolio | $1,000,000 |
| Spending | $40,000 a year, raised with inflation |
| Length | 30 years |
| Mix | 50% stocks and 50% bonds; then 75% and 25% |
| Rebalancing | every year |
| Fees or expense ratio | 0 (calculators often start with something else) |
| Social Security, pensions, taxes, other income | none |
| Data, if you can choose | start years 1928 to 1996 |

| Our figures | 50% stocks | 75% stocks |
| --- | --- | --- |
| Funded | 64 of 69 (92.8%) | 65 of 69 (94.2%) |
| Start years that fail | 1964, 1965, 1966, 1968, 1969 | 1965, 1966, 1968, 1969 |
| Ending wealth in today's dollars, 10th percentile | $28,267.59 | $278,163.95 |
| Median | $1,069,960.25 | $2,410,396.03 |
| 90th percentile | $3,300,302.14 | $4,719,965.05 |

Differences to expect: we withdraw at the start of the year, which is stricter than a year-end withdrawal; our bonds are 10-year Treasuries; FIRECalc and cFIREsim use older data from 1871, so they have more start years. The Trinity study's figures are 95% and 98%.

**R4, a random market.** Use a Monte Carlo calculator that lets you type the mean and the volatility.

| Input | Value |
| --- | --- |
| Starting portfolio | $1,000,000, all in stocks |
| Spending | $40,000 a year, raised with inflation, at the start of each year |
| Length | 30 years |
| Stock return | mean 6% a year (arithmetic, nominal), standard deviation 12%, lognormal |
| Inflation | mean 2.5%, standard deviation 1%, independent of stocks |
| Fees, taxes, other income | none |

| Our figures | Engine, 10,000 paths | Separate calculator, 4,000,000 paths |
| --- | --- | --- |
| Success | 70.4% (95% interval 69.5% to 71.3%) | 69.9% |
| Median ending wealth, today's dollars | $337,269.91 | $337,269.43 |
| 10th and 25th percentiles | $0 | $0 |
| 75th percentile | $1,016,999.29 | $1,004,439.08 |

The two medians are this close by chance: other seeds of the engine give $325,198 to $349,411. A calculator with 2.5% fixed inflation, or with normal instead of lognormal returns, will differ by a little.

**Your own plan.** Enter one of your scenarios in the same calculator. The design (strategies-outputs-web, plan decision 13) asks that a difference above 10 points is investigated before Phase 5 starts; Phase 5's optimizers rest on this engine.

| Date | Calculator | Case | Its result | Ours |
| --- | --- | --- | --- | --- |
| | | | | |

## Figures you must confirm

`www.ssa.gov` answers automated requests with 403 (tried again on 2026-12-24), so no Social Security rule below was read in SSA's own document. The marks are the data files' own: **primary** means read in an official document, **secondary** means published sources other than that document agree, **unverified** means neither. The Retirement > Rules page shows the same marks, by rule. To correct a figure, follow `packages/retirement/data/README.md`: edit the file, its hash and `dataVersion`.

### Social Security: every figure of `ss/rules.json` (seams §9 items 1 and 2)

Check against: [full retirement age and reductions](https://www.ssa.gov/pubs/EN-05-10035.pdf), [survivors' ages](https://www.ssa.gov/benefits/survivors/survivorchartred.html), [COLA history](https://www.ssa.gov/oact/cola/colaseries.html). Sources are named as in the data file, which has their addresses. Those named "SSA" were read only as quoted in search results.

| Figure | Value used | Mark | Sources |
| --- | --- | --- | --- |
| Full retirement age, born 1937 or earlier | 65 | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1938 | 65 and 2 months | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1939 | 65 and 4 months | unverified | none |
| Full retirement age, born 1940 | 65 and 6 months | unverified | none |
| Full retirement age, born 1941 | 65 and 8 months | unverified | none |
| Full retirement age, born 1942 | 65 and 10 months | unverified | none |
| Full retirement age, born 1943 to 1954 | 66 | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1955 | 66 and 2 months | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1956 | 66 and 4 months | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1957 | 66 and 6 months | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1958 | 66 and 8 months | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1959 | 66 and 10 months | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Full retirement age, born 1960 or later | 67 | secondary | SSA EN-05-10035; Maximize My Social Security FRA chart |
| Survivor full retirement age | the retirement table read two birth years earlier | unverified | none |
| Earliest retirement claim | 62 | secondary | SSA Handbook 724; SSA EN-05-10035 |
| Delayed credits stop at | 70 | secondary | SSA Annual Statistical Supplement 2025; FedWeek delayed credits |
| Early-claim reduction | 5/9 of 1% a month for 36 months, then 5/12 of 1% | secondary | SSA Handbook 724; Maximize My Social Security FRA chart |
| Spousal reduction | 25/36 of 1% a month for 36 months, then 5/12 of 1% | secondary | SSA Handbook 724; Motley Fool spousal rules 2026 |
| Delayed credit | 2/3 of 1% a month | secondary | SSA Annual Statistical Supplement 2025; FedWeek delayed credits |
| Spousal benefit | up to 1/2 of the worker's PIA | secondary | Motley Fool spousal rules 2026; QuantCalc spousal benefits |
| Earliest widow(er)'s benefit | 60 | secondary | SSA Bulletin: Widows and Social Security; Maximize My Social Security survivor benefits |
| Largest widow(er)'s reduction | 28.5% (71.5% of the PIA is paid at 60) | secondary | SSA Bulletin: Widows and Social Security; Maximize My Social Security survivor benefits |
| Widow(er)'s limit | 82.5% of the deceased's PIA | secondary | CRS IF12091; Maximize My Social Security survivor benefits |
| Earnings test | $1 withheld per $2 above the lower amount; per $3 in the year of full retirement age | secondary | Motley Fool earnings test; Kiplinger earnings test guide |
| COLA rounding | to the nearest 0.1% | secondary | SSA latest COLA; CRS 94-803 |
| COLA first paid January 2017 | 0.3% | secondary | APWU COLA table; cpichart COLA history; InvestmentNews 2020 COLA |
| COLA first paid January 2018 | 2.0% | secondary | APWU COLA table; cpichart COLA history |
| COLA first paid January 2019 | 2.8% | secondary | CRS 94-803; InvestmentNews 2020 COLA |
| COLA first paid January 2020 | 1.6% | secondary | InvestmentNews 2020 COLA; WICPA 2020 COLA |
| COLA first paid January 2021 | 1.3% | secondary | CBS News 2021 COLA; AARP 2021 COLA |
| COLA first paid January 2022 | 5.9% | secondary | CRS 94-803; Motley Fool COLA history |
| COLA first paid January 2023 | 8.7% | secondary | CRS 94-803; Motley Fool COLA history |
| COLA first paid January 2024 | 3.2% | secondary | CRS 94-803; Motley Fool COLA history |
| COLA first paid January 2025 | 2.5% | secondary | CRS 94-803; NBC San Diego 2025 COLA; Fox Business 2025 COLA |

### Social Security amounts by year (`tax/federal-2026.json`, `tax/federal-2027.json`)

Check against the SSA fact sheets for [2027](https://www.ssa.gov/news/en/cola/factsheets/2027.html) and 2026.

| Figure | 2026 | 2027 | Mark |
| --- | --- | --- | --- |
| COLA first paid in January | 2.8% | 3.6% | secondary |
| Taxable maximum | $184,500 | $192,300 | 2026 primary (IRS Publication 15); 2027 secondary |
| Earnings test, under full retirement age | $24,480 | $25,560 | secondary |
| Earnings test, year of full retirement age | $65,160 | $67,920 | secondary; 67,920 is the least confirmed |

### Social Security rules coded without a figure (seams §9 item 1): all unverified

| Rule as built | What to check |
| --- | --- |
| Credits earned in the year of the claim are paid from the next January, except for a claim at 70 | POMS RS 00615.690 |
| Deemed filing: the spousal part starts at the later of the two claims. It is half the partner's PIA less the person's own PIA, increased by their own delayed credits | the 2015 Act and SSA's dual-entitlement rule |
| A widow(er)'s benefit is reduced for age first and then capped by the 82.5% limit | the order of the two steps |
| A worker who dies before claiming leaves the delayed credits earned to the January after the death | the date the credits stop |
| Months withheld by the earnings test are credited back at full retirement age, in whole months | the recomputation |
| The PIA is cut to the dime after each COLA, each benefit to the dime, the payment to the dollar | SSA's rounding; one quoted POMS passage read "next higher" for one step |

### Mortality (seams §9 item 6)

The planner draws lifetimes from IRS Table 2010CM (unisex) because SSA's period life table could not be fetched. It stands in for a different table:

- A person's sex has no effect, and a run that uses the table says so (`mortality_fallback_table`).
- To replace it, download [the SSA period life table](https://www.ssa.gov/oact/STATS/table4c6.html) in a browser and follow "Installing the SSA period life table" in `packages/retirement/data/README.md`. Note which year the page shows, and check its life expectancies at 65.
- A person with a typed lifespan does not use a table.

### The benefit-cut what-if and the family maximum (seams §9 item 8)

| Item | Used | Mark |
| --- | --- | --- |
| Social Security pays less from 2033 (rule set "Social Security at 78% from 2033") | reserves run out in late 2032; 78% payable | secondary: the [2026 Trustees Report](https://www.ssa.gov/OACT/TR/2026/II_E_conclu.html) as quoted, CRS IF13256, Fox Business |
| The family maximum | not modelled | unverified: the range of cases in which leaving it out does not matter |

### Your statement, Medicare and the claiming ages (seams §9 item 17): unverified

- The planner reads the benefit you type as being in the dollars of the statement's year. It assumes, as the statement does, that you keep working until you claim. Retiring earlier can lower the real benefit; the planner does not lower it. Check this on your statement.
- Medicare starts in the month a person turns 65.
- Claims are possible from 62 to 70. Social Security has a rule about the first full month at 62; the planner uses whole months from the birthday's month.

### Other figures not checked against a primary source

| Item (seams §9) | What is used | Mark |
| --- | --- | --- |
| RMD start ages (4) | 73 for people born 1951 to 1959, 75 from 1960 | 73 primary (IRS); 73 for 1959 and 75 secondary, from proposed regulations of 2024 |
| How thresholds are rounded after 2027 (5) | the steps in `tax/rules.json` | unverified against the Code; the IRS tables of 2023 to 2027 fit them |
| Yields of taxable accounts (7) | dividends: US stock 1.3%, international 2.8%, real estate 3.5%; qualified share 95%, 75%, 0%; bond interest 1 point above bills; first-year bill rate 4.21% | assumptions |
| Rev. Proc. 2026-35 (9) | the 2027 tax tables | primary; the PDF as fetched still had a "[Release Date, 2026]" placeholder, so compare it once with the final file |
| Slower indexing by chained CPI (10) | about 0.25 points a year; not applied | unverified |
| "Conservative future" returns (11) | stocks 5.5%, bonds 4.5%, bills 3.2%, inflation 2.5% | assumptions |
| Average block of history (11) | 10 years | a design choice |
| The 2025 stock return (12) | 17.72%, the workbook's | the same author's web page says 17.78% |
| Floor and ceiling (13) | 15% below, 20% above the plan | unverified; the paper was not read |
| Guardrails (14) | the freeze test's withdrawal, the raise in the last 15 years, no freeze when prices fall | unverified details |
| VPW (15) | 5.0% and 1.9% real growth, 10% cap | reproduces nine published table values; the source was not read |
| Trinity study (16) | 95% and 98% | secondary; the paper was not read |
| Processors when the container's CPU is limited (18) | `RETIREMENT_THREADS=auto` counts what Node reports, and since Phase 6 no more than the container's CPU limit, rounded up | run in containers with a limit under cgroup v1, and under v2 by the recovery rehearsal on GitHub. A typed number still wins |

One reading of a reference case is also open. R2's second person, born in 1961, claims at her full retirement age in January 2028, because seams C50 says "both at full retirement age" and she reaches it only then. Read so, R2 runs out of money in 2056. The other reading, already paid in 2027 after an earlier claim, does not. The engine and the separate calculator were compared on the first reading only. It changes the household being tested, not a rule.

## Known limits

- State tax, Medicare surcharges, ACA subsidies and the optimizers are Phase 5. What the federal tax leaves out is listed on Retirement > Rules.
- Deviations from the spec are in `docs/phase-4-plan.md`, "Deviations from the spec".
