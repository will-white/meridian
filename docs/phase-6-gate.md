# Phase 6 gate: polish

The spec sets no gate for this phase. The seven conditions are our proposal (`docs/phase-6-plan.md` §4). Checked on 2026-12-24 on synthetic data.

**Result: passed on the build machine.** All seven conditions hold. Condition 6, the simulation's speed, was the last one open: a run of 10,000 paths over 60 years on three threads took 2.07 to 2.96 s against a budget of 2 s. The engine was then made faster without changing a result, and the same run now takes 1.1 to 1.5 s. The budget, the workload and the checks are the same as before.

Not claimed: an import of a real bank's file, an install on a real phone, or a real Tailscale certificate. See [What only you can check](#what-only-you-can-check).

## How it was met

Conditions 1 to 5 run in `apps/api/src/polishGate.test.ts`, through the HTTP API.

| # | Condition | Result | What was checked |
| --- | --- | --- | --- |
| 1 | Reports equal the plan page, each CSV equals its page | Met | Ten years, 120 months: every category and month of the spending report, every bucket of the income report and every category of the cash flow, against the plan page's own cells. Every cell of the five reports' CSV files (spending by category and by payee), over ten years and twelve months, unfiltered, by account and by tag |
| 2 | The Sankey balances | Met | To the cent, for the whole range, each year and each month, and under an account and a tag filter for the range and each year. What enters each node leaves it, and what is left over is the ledger's own difference |
| 3 | OFX after CSV adds nothing, undo restores | Met, after a fix | A bank and a brokerage account. After an undo the ledger, trades, lots, positions, prices and balance are what they were. See [below](#what-the-gate-found) |
| 4 | Scheduled restore check | Met | The nightly loop made an encrypted backup of the ten years, restored it and passed; Settings' data shows it. A wrong passphrase shows as failed; 40 days without a passed check as overdue. The clock is simulated |
| 5 | Installs in Chromium, no financial data cached | Met | Chromium lists no install error for the built app. After every page was opened, the service worker's cache, IndexedDB, local and session storage and the browser's profile on disk held no API response, account name or payee |
| 6 | Speed | Met, after the engine was made faster | [Measurements](#measurements) |
| 7 | Review and fixes | Met | Two reviews by agents who built none of it, 13 findings, all fixed: `docs/phase-6-plan.md` §7. Afterwards every suite of every package and the gate suites of all phases passed on the merged branch, the long Phase 5 gate included |

The ledger is 65,049 generated transactions over ten years, plus 4,000 rows of the odd kinds: split lines without a category, hidden categories, goals with a linked account, reversals, rows without a payee.

Also done by hand, not part of the suite:

- **An install.** Chromium 159 installed the built app through its developer protocol and opened it at the dashboard, in a window of its own once that was chosen for it. The browser fired its install prompt event and the app showed its button. The browser's own dialog was not clicked.
- **The containers.** The app, worker and backup images were built from this code on local base images, and the whole stack ran with a new database: sign-up with a second factor over HTTPS, an OFX import, a report. With one CPU allowed, the worker chose one simulation thread.
- **A real night.** In that stack the backup service, on its own schedule and the real clock, wrote the encrypted backup at 15:00 UTC, promoted it to monthly, restored it into a throwaway database, passed and dropped the copy. The app showed both, and the container stayed healthy.
- **The containers again, at the last check.** Rebuilt from the final application code with a new database: sign-up, a viewer, CSV and OFX imports, the plan, investments, simulations in 1.3 to 1.8 s, a study, a backup and a restore check. Every page was opened as the owner and as the viewer, at 1280 and 390 px: no console error, failed request or sideways scroll.

## What the gate found

- **A purchase dated differently by the bank's two files came in twice.** The design says an OFX row is recognised within 5 days. Against the rows of a CSV file the code asked for the same day. Now a row of the same amount and a similar text up to 5 days away is listed as "probably there" and left out, unless you ask for it. The review extended this to the feed's rows and to a CSV imported after a statement. Before the statement's first day it applies only where one row can be meant, so look at the preview there.
- **The backup container could fail its first start** and work on the second: Docker makes the status folder as root for the web container, sometimes after the backup had taken over its folder. It now makes that folder itself.

## Measurements

A 4-processor virtual machine with no other builder at work, Node 22, Postgres 16; load average 0.7 to 1.1 before the database runs and 0.7 to 3.3 before the simulation runs, which follow each other. The speed of the host varies by up to about 2×. The database figures were taken again after the fix round, at a load of 1.2 to 1.6, and are below the table. The simulation figures are from the final code.

| What | Budget | Measured | |
| --- | --- | --- | --- |
| Plan page, 6 and 24 months | 400 ms | 236 and 208 ms | met |
| Dashboard | 500 ms | 380 ms | met |
| Any report, 12 months | 250 ms | 3 to 71 ms | met |
| Any report, 120 months | 500 ms | 12 to 394 ms | met |
| One cell's list | 50 ms | 5 ms | met |
| Import of 5,000 rows | 10 s | 5.0 s | met |
| Grid, first paint after the data | 500 ms | at most 146 ms | met |
| Grid, longest task while scrolling | 50 ms | 45 ms | met, narrowly |
| Grid, edit to new totals | 600 ms | at most 334 ms | met |
| Simulation, one thread, per path-year | 5 µs | 2.58 to 4.49 µs | met |
| Simulation, three threads | 2 s | 1.07 to 1.63 s | met |

**The simulation.** The two rows give the range over every run whose figures are below. The first table is the last eight of 24 `PERF=1` runs in a row on the code of that day (commit `55c3763`, load average 0.8 to 3.3). Every check passed in all 24. The figures of the first 16 were not kept, only that they passed: the test runner hides the output of passing tests.

| Run | Parametric, µs | Parametric, 3 threads | Bootstrap, µs | Bootstrap, 3 threads | Load average before |
| --- | --- | --- | --- | --- | --- |
| 1 | 3.47 | 1,404 ms | 2.58 | 1,266 ms | 2.62 |
| 2 | 4.44 | 1,365 ms | 4.49 | 1,109 ms | 3.14 |
| 3 | 2.98 | 1,217 ms | 2.79 | 1,121 ms | 2.55 |
| 4 | 2.94 | 1,211 ms | 2.83 | 1,129 ms | 2.83 |
| 5 | 3.20 | 1,494 ms | 3.33 | 1,209 ms | 2.93 |
| 6 | 3.30 | 1,337 ms | 2.98 | 1,222 ms | 3.23 |
| 7 | 3.34 | 1,336 ms | 2.72 | 1,324 ms | 2.95 |
| 8 | 4.05 | 1,388 ms | 2.75 | 1,311 ms | 2.60 |

The last check before hand-over ran it four times more on the merged code, with nothing else going (load average 0.5 to 1.9). 9 of 9 passed each time:

| Run | Parametric, µs | Parametric, 3 threads | Bootstrap, µs | Bootstrap, 3 threads |
| --- | --- | --- | --- | --- |
| 1 | 2.93 | 1,295 ms | 3.39 | 1,318 ms |
| 2 | 3.14 | 1,289 ms | 3.48 | 1,219 ms |
| 3 | 3.39 | 1,296 ms | 3.22 | 1,105 ms |
| 4 | 3.34 | 1,482 ms | 3.24 | 1,182 ms |

After the improvements that followed the hand-over it ran eight times more (2026-12-26, nothing else going, load average 0.2 to 3.1, most of it the run before). 9 of 9 passed each time. The figures of the first four were hidden by the test runner; the others:

| Run | Parametric, µs | Parametric, 3 threads | Bootstrap, µs | Bootstrap, 3 threads |
| --- | --- | --- | --- | --- |
| 5 | 3.23 | 1,201 ms | 2.94 | 1,101 ms |
| 6 | 3.14 | 1,179 ms | 2.90 | 1,139 ms |
| 7 | 3.14 | 1,185 ms | 2.88 | 1,121 ms |
| 8 | 3.18 | 1,188 ms | 2.90 | 1,068 ms |

After the two last fixes (2026-12-26, nothing else going, load average 0.9 to 1.8) it ran four times more, 9 of 9 each time; the figures of the first two were hidden:

| Run | Parametric, µs | Parametric, 3 threads | Bootstrap, µs | Bootstrap, 3 threads |
| --- | --- | --- | --- | --- |
| 3 | 3.50 | 1,625 ms | 3.09 | 1,580 ms |
| 4 | 3.43 | 1,513 ms | 4.11 | 1,504 ms |

The fixes do not touch the engine; the host's speed varies by as much.

The time on three threads has room to spare. The time on one thread has less: this host slows down to about half its speed for seconds at a time, which a fixed calculation beside the engine shows too. A run that fell wholly into such a spell would take an estimated 5 to 6 µs and miss. None of the 40 did.

Before this work the same checks gave 4.05 to 6.63 µs and 2.07 to 2.96 s, and four of nine failed in the last run. What changed is in `docs/phase-6-plan.md`, "Condition 6".

**The database.** After the fix round every budget was met again: plan page 257 and 253 ms, dashboard 428 ms, reports at most 69 ms over 12 months and 393 ms over 120, one cell 5 ms, import of 5,000 rows 6.3 s. And again at the last check: plan page 217 and 213 ms, dashboard 335 ms, reports at most 63 and 364 ms, one cell 4 ms, import 5.5 s.

The grid was measured in headless Chromium at 1280 and 390 px, normal and compact, 100 categories by 24 months, 24 page loads.

## Run it again

```bash
pnpm install && pnpm --filter @meridian/web build
export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/meridian_test
pnpm --filter @meridian/api exec vitest run src/polishGate.test.ts
pnpm --filter @meridian/db bench
pnpm --filter @meridian/retirement bench
PERF=1 pnpm --filter @meridian/retirement exec vitest run src/node/perf.test.ts --reporter=default
```

Condition 5 needs a browser and is skipped without `PLAYWRIGHT=<folder of the playwright package>`. Condition 4 is skipped where `pg_dump`, `psql`, `openssl` or `gzip` is missing.

## What only you can check

- **A real OFX or QFX file from each institution.** All files here are written by hand from the design. The signs of a sale's units and a buy's total rest on few sources (`docs/phase-6-plan.md` §5). Look at the preview before the first import.
- **The install on your phone,** where the certificate must be trusted, and the Tailscale certificate in Caddy.
- **The simulation's speed** on your server. The budget is met here; a slower processor can still miss it.

## Known limits

- An undo now restores what was there, also securities, split lines and picked lots (`docs/improvements.md`, import lane). For an import made before that release it still does not: such imports did not keep these. A positions CSV imported before Phase 6 cannot be undone at all.
- A bank that uses a transaction id again for the same amount and text within 5 days is read as correcting the date. The preview marks such a row "will be changed".
- The restore check restores into a throwaway database on the same server. It proves that the file decrypts and restores, not that a new server can be built from it. The recovery rehearsal shows that with invented data (`docs/improvements.md`, operations lane); your own server's recovery is yours to try.
- The tag filter does not apply to net worth.
